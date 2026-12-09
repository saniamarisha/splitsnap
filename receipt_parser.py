"""Receipt extraction: optional Multimodal Vision API + resilient Indian receipt OCR parser."""

from __future__ import annotations

import base64
import json
import os
import re
from typing import Any

from pydantic import BaseModel, Field
import requests

from split_engine import expand_multi_qty_items, to_decimal


class ReceiptItem(BaseModel):
    raw_name: str = Field(
        description="Exact verbatim item text as printed on the receipt before expansion or correction."
    )
    clean_name: str = Field(
        description=(
            "Properly spelled, human-readable dish or beverage name in Title Case. "
            "Expand POS abbreviations (e.g. PNR->Paneer, MSLA->Masala, CHKN->Chicken, BRYN->Biryani, "
            "BTR->Butter, TND->Tandoori) and fix thermal-print typos/dropped vowels using menu context, "
            "with no serial numbers, quantities, or prices."
        )
    )
    quantity: int = Field(description="Ordered item quantity as an integer >= 1.")
    unit_price: float = Field(description="Price per single unit in INR.")
    total_price: float = Field(description="Total line price for this item in INR.")


class ParsedReceipt(BaseModel):
    items: list[ReceiptItem]
    subtotal: float = Field(description="Items subtotal before taxes/discounts, or 0 if not printed.")
    discount: float = Field(description="Total discount amount in INR, or 0 if none.")
    cgst: float = Field(description="CGST tax amount in INR, or 0 if none.")
    sgst: float = Field(description="SGST tax amount in INR, or 0 if none.")
    service_charge: float = Field(description="Service charge amount in INR, or 0 if none.")
    grand_total: float = Field(description="Final payable bill total in INR.")

IGNORE_LINE_PATTERNS = [
    r"\bgstin\b",
    r"\bgst\s*no\b",
    r"\btax\s*invoice\b",
    r"\btaxable\s*(?:val|amt|amount)\b",
    r"\bfssai\b",
    r"\bcin\s*:",
    r"\bpan\s*:",
    r"\bphone\b",
    r"\bph\s*[:.]",
    r"\btel\b",
    r"\bmob(?:ile)?\b",
    r"\binvoice\b",
    r"\bbill\s*(?:no|num|#|:)",
    r"\breceipt\s*(?:no|#|:)",
    r"\border\s*(?:no|#|id|type)",
    r"\bkot\s*(?:no|#|:)?\b",
    r"\btoken\s*(?:no|#|:)?\b",
    r"\btable\s*(?:no|#|:)?\b",
    r"\bcovers\b",
    r"\bpax\b",
    r"\bcashier\b",
    r"\bsteward\b",
    r"\bcaptain\b",
    r"\bserver\b",
    r"\bthank\s*you\b",
    r"\bvisit\s*again\b",
    r"\bhave\s*a\s*(?:nice|great|good)\b",
    r"\bwww\.",
    r"\bhttp",
    r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b",
    r"\bdate\s*[:\-]",
    r"\btime\s*[:\-]",
    r"\bitem\b.*\bqty\b",
    r"\bqty\b.*\brate\b",
    r"\bparticulars\b",
    r"\bdescription\b.*\b(?:amt|amount|rate|price)\b",
    r"\bround\s*off\b",
    r"\brounding\b",
    r"\bcash\s*(?:tender|paid|received)\b",
    r"\bchange\s*(?:due)?\b",
    r"\bupi\s*(?:ref|id|txn|paid)\b",
    r"\bcard\s*(?:no|paid|ending)\b",
    r"\bsac\s*(?:code)?\b",
    r"\bhsn\s*(?:code)?\b",
    r"\bpin\s*code\b",
    r"\bpowered\s*by\b",
]

IGNORE_REGEX = re.compile("|".join(IGNORE_LINE_PATTERNS), re.IGNORECASE)

TAX_KEYWORDS = {
    "cgst": re.compile(r"\bc\s*\.?\s*gst\b|\bcgst\b|\bcest\s*@", re.IGNORECASE),
    "sgst": re.compile(r"\bs\s*\.?\s*gst\b|\bsgst\b|\butgst\b", re.IGNORECASE),
    "igst": re.compile(r"\bi\s*\.?\s*gst\b|\bigst\b", re.IGNORECASE),
    "gst": re.compile(r"\bgst\b|\bvat\b|\btax\b", re.IGNORECASE),
    "service_charge": re.compile(
        r"\bserv(?:ice)?\s*ch[a-z]{0,6}\b|\bs\.?\s*ch(?:g|arge)\b|\bsvc\b|\bstaff\s*welfare",
        re.IGNORECASE,
    ),
    "other_tax": re.compile(
        r"\bpacking\s*ch|\bpackaging\s*ch|\bdelivery\s*ch|\bcontainer\s*ch|\bparcel\s*ch|\bcess\b",
        re.IGNORECASE,
    ),
    "discount": re.compile(
        r"\bdiscount\b|\bdisc\b|\bpromo\b|\bcoupon\b|\boffer\b", re.IGNORECASE
    ),
}

SUMMARY_LINE_REGEX = re.compile(
    r"\b(sub\s*-?\s*total|subtotal|item\s*total|net\s*amount|net\s*payable|total\s*amount|grand\s*total|payable|bill\s*total|total\s*qty|total\s*items|^total\b)\b",
    re.IGNORECASE,
)

CURRENCY_CLEAN_RE = re.compile(
    r"[₹$€£]|\b(?:Rs\.?|INR|Re\.)\s*|\b(?:Rs|Re)(?=\s*\d)|(?:(?<=\s)|^)[FRzZ?€£$₹](?=\d{2,}(?:\.\d{1,2})?\b)",
    re.IGNORECASE,
)
DATE_LIKE_RE = re.compile(r"\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b")
TIME_LIKE_RE = re.compile(r"\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)?\b", re.IGNORECASE)
PHONE_LIKE_RE = re.compile(r"\b(?:\+91[\s-]?)?[6-9]\d{9}\b")
PERCENT_RE = re.compile(r"@?\s*\d+(?:\.\d+)?\s*%")
TRAIL_PRICE_NOISE_RE = re.compile(r"(?:/-|\s*[|\]\)*#T]+)+\s*$")


def _repair_ocr_number_token(tok: str) -> str:
    """Fix common OCR letter-for-digit mistakes inside mostly-numeric tokens."""
    t = tok.strip(",|]*=+-~:")
    if t in ("I", "l"):
        return "1"
    if not re.search(r"\d", t) or len(t) > 14:
        return t
    if re.fullmatch(r"[\d.,OlISBeEcC]+", t) and (
        "." in t or not re.search(r"[eEcC]", t)
    ):
        t = (
            t.replace("O", "0")
            .replace("o", "0")
            .replace("e", "0")
            .replace("E", "0")
            .replace("c", "0")
            .replace("C", "0")
            .replace("l", "1")
            .replace("I", "1")
            .replace("S", "5")
            .replace("B", "8")
        )
    return t


def _normalize_ocr_line(line: str) -> str:
    """Fix common OCR formatting quirks in thermal receipt lines."""
    s = line.strip()
    s = re.sub(r"[|¦\[\]{}~`]+", " ", s)
    # Fix OCR '§' misread for '5' before digits/decimals ("§0.00" -> "50.00") or standalone separator
    s = re.sub(r"§(?=\d*(?:[.,]\d{2})?\b)", "5", s)
    s = re.sub(r"(?<=\s)§(?=\s|$)", " ", s)
    # Fix OCR '¥' misread for 'x' in "2 ¥ 300.00"
    s = re.sub(r"\b(\d{1,2})\s*¥\s*(?=\d)", r" \1 ", s)
    # Separate leader dots/dashes/underscores/colons glued to numbers: "Dosa....120.00" -> "Dosa 120.00"
    s = re.sub(r"([A-Za-z])[\.\-_:=]{2,}(\d)", r"\1 \2", s)
    s = re.sub(r"[\.\-_]{2,}", " ", s)
    s = re.sub(r":(\d)", r": \1", s)
    # Fix OCR O/o/e/C inside decimal tails like "180.OO", "75.ee", "460.0C" -> "180.00", "75.00", "460.00"
    s = re.sub(r"(\d)\s*[.,:\-]\s*([0OoeEcC]{2})\b", r"\1.00", s)
    s = re.sub(r"\b(\d[\d.,eEcC]*\.[0-9eEcC]{1,2})\b", lambda m: m.group(1).replace("e", "0").replace("E", "0").replace("c", "0").replace("C", "0"), s)
    # Replace comma/colon/hyphen decimal like "180,00" or "180:00" or "180-00" -> "180.00"
    s = re.sub(r"(\d)[,:\-](\d{2})\b", r"\1.\2", s)
    # Fix accidental spaces around decimal dot: "180. 00" or "180 .00" -> "180.00"
    s = re.sub(r"(\d)\s*\.\s*(\d{2,3})\b", r"\1.\2", s)
    # Fix dropped dot before trailing '00' at end of price line (e.g. "Dosa 180 00" -> "Dosa 180.00")
    s = re.sub(r"(\d{2,4})\s+(00)\s*(?:[|*T#.]|/-)?\s*$", r"\1.00", s)
    # Strip trailing period after decimal price ("00.00." -> "00.00")
    s = re.sub(r"(\d+\.\d{2})\.\s*$", r"\1", s)
    # Separate quantity unit suffixes like "2Nos", "2x", "1X", "x2", "(2)" before prices
    s = re.sub(r"\b(\d{1,2})\s*(?:nos?|pcs?|plates?|btl|cups?|qty)\b", r" \1 ", s, flags=re.IGNORECASE)
    s = re.sub(r"\b(\d{1,2})\s*[xX\*]\s*(?=\d)", r" \1 ", s)
    s = re.sub(r"\((\d{1,2})\)\s*(?=\d)", r" \1 ", s)
    # Remove trailing /- and common POS flags (*, |, T) after numbers
    s = re.sub(r"(\d)\s*/-\b", r"\1", s)
    s = re.sub(r"(\d)\s*[|*\]\)]+\s*$", r"\1", s)
    s = re.sub(r"(\d+\.\d{2})\s+[A-Za-z]\s*$", r"\1", s)
    s = CURRENCY_CLEAN_RE.sub(" ", s)
    s = re.sub(r"\s{2,}", " ", s).strip()
    return s


def _extract_last_amount(text: str) -> float | None:
    """Extract the rightmost plausible currency amount from a receipt line."""
    cleaned = _normalize_ocr_line(text)
    cleaned = PERCENT_RE.sub(" ", cleaned)
    matches = re.findall(r"(-?\d{1,6}(?:,\d{3})*(?:\.\d{1,2})?)", cleaned)
    if not matches:
        return None
    raw = matches[-1].replace(",", "")
    try:
        val = abs(float(raw))
    except ValueError:
        return None
    if val <= 0 or val > 100000:
        return None
    return round(val, 2)


def _clean_item_name(name: str) -> str:
    name = CURRENCY_CLEAN_RE.sub(" ", name)
    name = re.sub(r"^[\d]+[.)\-:]\s+", "", name)
    name = re.sub(r"^[\-*#|•·]+\s*", "", name)
    # Strip stray leading 1-char OCR artifacts like "v Assorted..." or "o Papad"
    name = re.sub(r"^[vVxXoO§]\s+(?=[A-Za-z]{3,})", "", name)
    # Strip dangling trailing qty/column markers like "x2", "2x", "(2)", "Qty", "2%", "4 §", "FoO1"
    name = re.sub(
        r"\s+(?:[xX\*]\s*\d{1,2}|\d{1,2}\s*[xX\*%@§]|qty|[A-Za-z]{1,3}0\d|\(\d{1,2}\))\s*$",
        "",
        name,
        flags=re.IGNORECASE,
    )
    name = re.sub(r"\s{2,}", " ", name).strip(" -:|.,*[]()§")
    return name


def _parse_trailing_numbers(line: str) -> tuple[str, list[tuple[float, bool]]]:
    """
    Split a normalized line into (left_text, [(value, has_decimal), ...]) by popping
    up to 4 numeric tokens from the right-hand side of the line (handles Qty, Rate, Tax%, Amt).
    """
    tokens = line.split()
    nums: list[tuple[float, bool]] = []
    while tokens and len(nums) < 4:
        raw_tok = tokens[-1]
        # Skip inline percentage / misread qty-'x' token like "2%", "3%", "%" between item and price
        if nums and (raw_tok == "%" or re.fullmatch(r"\d{1,2}%", raw_tok)):
            if re.fullmatch(r"\d{1,2}%", raw_tok):
                q_pct = int(raw_tok[:-1])
                if 1 <= q_pct <= 20:
                    nums.insert(0, (float(q_pct), False))
            tokens.pop()
            continue
        tok = _repair_ocr_number_token(raw_tok)
        if re.fullmatch(r"\d{1,6}(?:,\d{3})*(?:\.\d{1,3})?", tok):
            try:
                val = float(tok.replace(",", ""))
                has_dec = "." in tok
                if nums and not has_dec and val > 20:
                    last_val = nums[-1][0]
                    if last_val <= val or abs(round(last_val / val) * val - last_val) > 2.0:
                        break
                nums.insert(0, (val, has_dec))
                tokens.pop()
                continue
            except ValueError:
                break
        break
    return " ".join(tokens).strip(), nums


def _detect_serial_prefix(lines: list[str]) -> bool:
    """Detect whether item lines use ascending serial numbers like '1 ...', '2 ...', '3 ...'."""
    leading_ints: list[int] = []
    for line in lines:
        m = re.match(r"^(\d{1,2})[.)]?\s+[A-Za-z]", line)
        if m:
            leading_ints.append(int(m.group(1)))
    if len(leading_ints) < 2:
        return False
    ascending = sum(1 for a, b in zip(leading_ints, leading_ints[1:]) if b == a + 1)
    return ascending >= 1 and leading_ints[0] in (1, 0)


def _parse_item_from_line(line: str, strip_leading_serial: bool) -> dict[str, Any] | None:
    """Attempt to extract {name, qty, price} from a normalized receipt item line."""
    work = TRAIL_PRICE_NOISE_RE.sub("", line).strip()
    if not work:
        return None

    if re.match(r"^\d{1,2}[.)\-]\s+[A-Za-z]", work):
        work = re.sub(r"^\d{1,2}[.)\-]\s+", "", work)
    elif strip_leading_serial and re.match(r"^\d{1,2}\s+[A-Za-z]", work):
        work = re.sub(r"^\d{1,2}\s+", "", work)

    left, num_pairs = _parse_trailing_numbers(work)
    if not num_pairs or not left:
        return None
    nums = [v for v, _ in num_pairs]

    alpha_count = sum(c.isalpha() for c in left)
    if alpha_count < 2:
        return None

    qty = 1
    price = nums[-1]

    lead_qty_match = re.match(r"^(\d{1,2})\s*[xX\*]\s*(.+)$", left)
    if lead_qty_match:
        q_cand = int(lead_qty_match.group(1))
        name_cand = _clean_item_name(lead_qty_match.group(2))
        if 1 <= q_cand <= 25 and name_cand:
            qty = q_cand
            left = name_cand
            if len(nums) >= 2 and abs(qty * nums[-2] - nums[-1]) <= max(2.0, 0.05 * nums[-1]):
                price = nums[-1]
            elif len(nums) == 1 and price <= 0:
                return None
    elif len(nums) == 4:
        # e.g. [HSN/Code, Qty, Rate, Amount] or [Qty, Rate, Discount, Amount]
        n_qty, n_rate, n_amt = nums[1], nums[2], nums[3]
        if 1 <= n_qty <= 25 and abs(n_qty - round(n_qty)) < 0.01 and n_amt > 0:
            qty = int(round(n_qty))
            price = n_amt
        elif 1 <= nums[0] <= 25 and abs(nums[0] - round(nums[0])) < 0.01 and n_amt > 0:
            qty = int(round(nums[0]))
            price = n_amt
    elif len(nums) == 3:
        n1, n2, n3 = nums
        # Layout A: Qty | Rate | Amount (e.g. 2, 120.00, 240.00)
        if 1 <= n1 <= 25 and abs(n1 - round(n1)) < 0.01 and n3 > 0 and (abs(n1 * n2 - n3) <= max(3.0, 0.08 * n3) or n2 <= n3):
            qty = int(round(n1))
            price = n3
        # Layout B: Rate | Qty | Amount (e.g. 120.00, 2, 240.00)
        elif 1 <= n2 <= 25 and abs(n2 - round(n2)) < 0.01 and n3 > 0 and abs(n1 * n2 - n3) <= max(3.0, 0.08 * n3):
            qty = int(round(n2))
            price = n3
    elif len(nums) == 2:
        n1, n2 = nums
        if n2 <= 0:
            return None
        if abs(n1 - n2) < 0.01:
            qty = 1
            price = n2
        elif 1 <= n1 <= 20 and abs(n1 - round(n1)) < 0.01 and n1 < n2:
            if n1 <= 15 and (n2 / n1) >= 8:
                qty = int(round(n1))
                price = n2
            elif n1 > 0 and abs(round(n2 / n1) * n1 - n2) <= 2.0 and 2 <= round(n2 / n1) <= 15:
                qty = int(round(n2 / n1))
                price = n2
            else:
                qty = 1
                price = n2
        elif n1 > 0 and n2 > n1 and abs(round(n2 / n1) * n1 - n2) <= 2.0 and 2 <= round(n2 / n1) <= 15:
            qty = int(round(n2 / n1))
            price = n2
        else:
            qty = 1
            price = n2
    else:
        lead_plain = re.match(r"^(\d{1,2})\s+([A-Za-z].+)$", left)
        if lead_plain and not strip_leading_serial:
            q_cand = int(lead_plain.group(1))
            if 1 <= q_cand <= 15:
                qty = q_cand
                left = lead_plain.group(2)

    inline_x = re.search(r"\s+(?:[xX\*]\s*(\d{1,2})|(\d{1,2})\s*[xX\*])$", left)
    if inline_x and qty == 1:
        q_cand = int(inline_x.group(1) or inline_x.group(2))
        if 1 <= q_cand <= 20:
            qty = q_cand
            left = left[: inline_x.start()].strip()

    name = _clean_item_name(left)
    # Strip trailing OCR qty/marker debris like "FoO1" or lone "1"/"2" left at end of dish name
    name = re.sub(r"\s+(?:[A-Za-z]{0,3}0?\d{1,2})\s*$", lambda m: "" if re.search(r"0\d$", m.group(0)) else m.group(0), name).strip()
    if not name or len(name) < 2 or price < 1 or price > 50000:
        return None
    return {"name": name, "qty": qty, "price": round(price, 2)}


def _is_candidate_dish_name(line: str) -> bool:
    """True when a line looks like a standalone food/drink name without price."""
    if len(line) < 3 or len(line) > 48:
        return False
    if IGNORE_REGEX.search(line) or SUMMARY_LINE_REGEX.search(line):
        return False
    if any(rx.search(line) for rx in TAX_KEYWORDS.values()):
        return False
    if DATE_LIKE_RE.search(line) or TIME_LIKE_RE.search(line) or PHONE_LIKE_RE.search(line):
        return False
    if re.search(r"\d+\.\d{2}\s*$", line):
        return False
    alpha_chars = sum(c.isalpha() for c in line)
    return alpha_chars >= 3 and alpha_chars >= len(line) * 0.45


def parse_receipt_text(raw_text: str) -> dict[str, Any]:
    """
    Parse raw OCR receipt text into structured restaurant bill data:
    - merchant_name
    - items (clean dish name + qty + line price)
    - cgst, sgst, service_charge, other_tax, discount
    """
    raw_lines = [line.strip() for line in (raw_text or "").splitlines() if line.strip()]
    lines = [_normalize_ocr_line(l) for l in raw_lines]
    lines = [l for l in lines if l]

    merchant_name = ""
    for line in lines[:5]:
        if len(line) < 3 or len(line) > 55:
            continue
        if DATE_LIKE_RE.search(line) or PHONE_LIKE_RE.search(line) or IGNORE_REGEX.search(line):
            continue
        alpha_chars = sum(c.isalpha() for c in line)
        if alpha_chars >= 4 and alpha_chars >= len(line) * 0.45:
            merchant_name = re.sub(r"[^A-Za-z0-9\s&'.-]", "", line).strip()
            break

    merged_lines: list[str] = []
    i = 0
    while i < len(lines):
        cur = lines[i]
        if i + 1 < len(lines):
            nxt = lines[i + 1]
            cur_has_num = bool(re.search(r"\d+(?:\.\d{1,2})?\s*$", cur))
            nxt_only_nums = bool(
                re.fullmatch(r"[\d.,\s]+", nxt) and re.search(r"\d", nxt)
            )
            after_is_only_nums = bool(
                i + 2 < len(lines)
                and re.fullmatch(r"[\d.,\s]+", lines[i + 2])
                and re.search(r"\d", lines[i + 2])
            )
            if (
                not cur_has_num
                and nxt_only_nums
                and not after_is_only_nums
                and not IGNORE_REGEX.search(cur)
                and not SUMMARY_LINE_REGEX.search(cur)
                and not any(rx.search(cur) for rx in TAX_KEYWORDS.values())
                and sum(c.isalpha() for c in cur) >= 3
            ):
                merged_lines.append(f"{cur} {nxt}")
                i += 2
                continue
        merged_lines.append(cur)
        i += 1

    has_serials = _detect_serial_prefix(merged_lines)

    raw_items: list[dict[str, Any]] = []
    cgst = 0.0
    sgst = 0.0
    service_charge = 0.0
    other_tax = 0.0
    discount = 0.0
    detected_subtotal = 0.0
    detected_total = 0.0
    past_grand_total = False

    orphan_names: list[str] = []
    orphan_prices: list[float] = []

    for idx, line in enumerate(merged_lines):
        if len(line) < 2 or re.fullmatch(r"[-=_.*~#\s]+", line):
            continue
        if PHONE_LIKE_RE.search(line) and len(line) < 28:
            continue

        if IGNORE_REGEX.search(line):
            continue
        if DATE_LIKE_RE.search(line) or TIME_LIKE_RE.search(line):
            if len(re.findall(r"[A-Za-z]{3,}", line)) < 2:
                continue

        if TAX_KEYWORDS["cgst"].search(line):
            amt = _extract_last_amount(line)
            if amt is not None:
                cgst += amt
            continue
        if TAX_KEYWORDS["sgst"].search(line):
            amt = _extract_last_amount(line)
            if amt is not None:
                sgst += amt
            continue
        if TAX_KEYWORDS["igst"].search(line):
            amt = _extract_last_amount(line)
            if amt is not None:
                cgst += round(amt / 2, 2)
                sgst += round(amt / 2, 2)
            continue
        if TAX_KEYWORDS["service_charge"].search(line):
            amt = _extract_last_amount(line)
            if amt is not None:
                service_charge += amt
            continue
        if TAX_KEYWORDS["other_tax"].search(line):
            amt = _extract_last_amount(line)
            if amt is not None:
                other_tax += amt
            continue
        if TAX_KEYWORDS["discount"].search(line):
            amt = _extract_last_amount(line)
            if amt is not None:
                discount += amt
            continue
        if TAX_KEYWORDS["gst"].search(line):
            amt = _extract_last_amount(line)
            if amt is not None:
                half = round(amt / 2, 2)
                cgst += half
                sgst += round(amt - half, 2)
            continue

        if SUMMARY_LINE_REGEX.search(line):
            amt = _extract_last_amount(line)
            if amt is not None:
                if re.search(r"sub\s*-?\s*total|item\s*total", line, re.IGNORECASE):
                    detected_subtotal = amt
                else:
                    detected_total = amt
                    if re.search(r"grand\s*total|net\s*payable|bill\s*total", line, re.IGNORECASE):
                        past_grand_total = True
            continue

        if past_grand_total:
            continue

        parsed_item = _parse_item_from_line(line, strip_leading_serial=has_serials)
        if parsed_item:
            # Check if previous line was a wrapped dish prefix (e.g. "Kali vada" before "Chaat 230.00 460.00")
            if orphan_names and len(raw_items) >= 1 and len(orphan_names) <= 2:
                prefix = " ".join(orphan_names).strip()
                if len(prefix) <= 36:
                    parsed_item["name"] = f"{prefix} {parsed_item['name']}".strip()
                orphan_names.clear()
            raw_items.append(parsed_item)
        else:
            # Handle trailing wrapped second line right after an item (e.g. "The OG Cold 194.00 582.00" + "Coffee")
            if (
                raw_items
                and idx > 0
                and _parse_item_from_line(merged_lines[idx - 1], strip_leading_serial=has_serials) is not None
                and _is_candidate_dish_name(line)
                and len(line.split()) <= 3
                and len(line) <= 22
            ):
                tail_clean = _clean_item_name(line)
                if tail_clean:
                    raw_items[-1]["name"] = f"{raw_items[-1]['name']} {tail_clean}".strip()
                continue
            if idx >= 1 and _is_candidate_dish_name(line):
                if not re.search(r"\b(road|rd|street|st|nagar|layout|floor|opp|near|bangalore|bengaluru|mumbai|delhi|pune|hyderabad|chennai|haryana|faridabad|india)\b", line, re.IGNORECASE):
                    orphan_names.append(_clean_item_name(line))
            elif re.fullmatch(r"[\d.,\s]+", line):
                amt = _extract_last_amount(line)
                if amt is not None and 5 <= amt <= 25000:
                    orphan_prices.append(amt)

    if len(raw_items) <= 1 and len(orphan_names) >= 2 and len(orphan_prices) >= 2:
        if merchant_name and orphan_names and orphan_names[0].lower() == merchant_name.lower():
            orphan_names = orphan_names[1:]
        pair_count = min(len(orphan_names), len(orphan_prices))
        if pair_count >= 2:
            raw_items = [
                {"name": orphan_names[k], "qty": 1, "price": orphan_prices[k]}
                for k in range(pair_count)
                if orphan_names[k]
            ]

    # Repair missing decimal point on 100x prices (e.g. 24000 -> 240.00) using bill total/subtotal anchor
    anchor_total = detected_subtotal or detected_total
    if anchor_total > 0 and raw_items:
        for it in raw_items:
            p = it["price"]
            if p > anchor_total * 1.25 and abs(p - round(p)) < 0.01 and p >= 1000:
                scaled = round(p / 100.0, 2)
                if 1 <= scaled <= anchor_total:
                    it["price"] = scaled

    expanded_items = expand_multi_qty_items(raw_items)
    return {
        "merchant_name": merchant_name,
        "items": expanded_items,
        "cgst": float(to_decimal(cgst)),
        "sgst": float(to_decimal(sgst)),
        "service_charge": float(to_decimal(service_charge)),
        "other_tax": float(to_decimal(other_tax)),
        "discount": float(to_decimal(discount)),
        "detected_subtotal": detected_subtotal,
        "detected_total": detected_total,
    }


def has_vision_api_configured() -> bool:
    """Check whether a multimodal vision API key is available in environment."""
    return bool(os.environ.get("GEMINI_API_KEY") or os.environ.get("OPENAI_API_KEY"))


def _gemini_candidate_models() -> list[str]:
    """Return ordered Gemini vision model IDs: primary (Hydrogen) then fallback."""
    primary = os.environ.get("GEMINI_VISION_MODEL", "gemini-4-hydrogen").strip() or "gemini-4-hydrogen"
    fallback = os.environ.get("GEMINI_FALLBACK_MODEL", "gemini-2.5-flash").strip()
    models = [primary]
    if fallback and fallback not in models:
        models.append(fallback)
    return models


def _build_gemini_schema_config(types: Any, model_name: str, system_instruction: str) -> Any:
    """Build GenerateContentConfig tuned for high-resolution receipt OCR & spelling accuracy."""
    kwargs: dict[str, Any] = {
        "system_instruction": system_instruction,
        "response_mime_type": "application/json",
        "response_schema": ParsedReceipt,
        "temperature": 0.1,
        "media_resolution": types.MediaResolution.MEDIA_RESOLUTION_HIGH,
    }
    lower_name = model_name.lower()
    if "gemini-4" in lower_name or "gemini-3" in lower_name:
        level_name = os.environ.get("GEMINI_THINKING_LEVEL", "HIGH").strip().upper()
        level = getattr(types.ThinkingLevel, level_name, types.ThinkingLevel.HIGH)
        kwargs["thinking_config"] = types.ThinkingConfig(thinking_level=level)
    return types.GenerateContentConfig(**kwargs)


def _prepare_receipt_image(image_bytes: bytes, mime_type: str) -> tuple[bytes, str]:
    """
    Normalize EXIF orientation and gently sharpen/upscale narrow receipt photos
    when Pillow is available, keeping full fidelity for Gemini Vision.
    """
    try:
        import io
        from PIL import Image, ImageEnhance, ImageOps  # type: ignore

        img = Image.open(io.BytesIO(image_bytes))
        img = ImageOps.exif_transpose(img).convert("RGB")
        if img.width < 1400:
            scale = min(2.0, 1600.0 / max(1, img.width))
            img = img.resize(
                (int(img.width * scale), int(img.height * scale)),
                Image.Resampling.LANCZOS,
            )
        img = ImageEnhance.Contrast(img).enhance(1.12)
        img = ImageEnhance.Sharpness(img).enhance(1.25)
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=94)
        return buf.getvalue(), "image/jpeg"
    except Exception:
        return image_bytes, mime_type or "image/jpeg"


def parse_receipt_with_gemini_schema(
    image_bytes: bytes,
    mime_type: str = "image/jpeg",
    ocr_hint: str = "",
) -> ParsedReceipt:
    """
    Parse a receipt image using Gemini 4 Hydrogen (google-genai SDK) with high media
    resolution, thinking, and strict Pydantic `response_schema=ParsedReceipt`.
    Falls back to GEMINI_FALLBACK_MODEL on transient errors; raises on total failure.
    """
    gemini_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not gemini_key:
        raise RuntimeError("GEMINI_API_KEY is not configured.")

    from google import genai
    from google.genai import types

    system_instruction = (
        "You are an expert restaurant and cafe receipt reader specializing in thermal and "
        "dot-matrix bills (especially Indian and cafe menus). Read every printed character carefully "
        "without inventing items or altering prices. Keep raw_name verbatim, and make clean_name "
        "accurately spelled in Title Case by fixing print smudges/dropped vowels/look-alike glyphs "
        "(0/O, 1/I/l, rn/m, c/e) and expanding POS abbreviations."
    )
    prompt = (
        "Extract every ordered line item, tax, charge, discount, subtotal, and grand total from this receipt.\n"
        "Rules:\n"
        "1. raw_name: exact printed item text from the receipt.\n"
        "2. clean_name: accurately spelled dish/drink name in Title Case; expand POS shorthand "
        "(e.g. PNR->Paneer, MSLA->Masala, CHKN->Chicken, BRYN->Biryani, BTR->Butter, TND->Tandoori) "
        "and repair faded/misprinted letters using menu context, without serial numbers, qty, or prices.\n"
        "3. quantity: integer >= 1; unit_price and total_price in INR.\n"
        "4. Cross-check that item prices + taxes - discount reconcile with subtotal and grand_total.\n"
        "5. Return 0 for any missing discount, cgst, sgst, or service_charge."
    )
    if ocr_hint and ocr_hint.strip():
        prompt += (
            "\n\nReference local OCR text lines (may contain spacing or character errors — "
            "always trust the image over this hint when they disagree):\n"
            f"{ocr_hint.strip()[:3500]}"
        )

    prep_bytes, prep_mime = _prepare_receipt_image(image_bytes, mime_type)
    client = genai.Client(api_key=gemini_key)
    image_part = types.Part.from_bytes(data=prep_bytes, mime_type=prep_mime)
    last_exc: Exception | None = None

    for model_name in _gemini_candidate_models():
        try:
            config = _build_gemini_schema_config(types, model_name, system_instruction)
            response = client.models.generate_content(
                model=model_name,
                contents=[image_part, prompt],
                config=config,
            )
            if getattr(response, "parsed", None) is not None:
                if isinstance(response.parsed, ParsedReceipt):
                    return response.parsed
                return ParsedReceipt.model_validate(response.parsed)

            raw_json = getattr(response, "text", None) or ""
            if not raw_json.strip():
                raise RuntimeError(f"{model_name} returned an empty response.")
            return ParsedReceipt.model_validate_json(raw_json)
        except Exception as exc:
            last_exc = exc
            print(f"[GEMINI] {model_name} failed: {exc}", flush=True)

    assert last_exc is not None
    raise last_exc


def parse_receipt_with_vision_ai(image_base64: str, mime_type: str = "image/jpeg") -> dict[str, Any] | None:
    """
    Optional Multimodal Vision AI extraction when GEMINI_API_KEY or OPENAI_API_KEY
    is set in the server environment. Returns None if not configured or on error so the
    caller cleanly falls back to local/client OCR.
    """
    gemini_key = os.environ.get("GEMINI_API_KEY", "").strip()
    openai_key = os.environ.get("OPENAI_API_KEY", "").strip()

    prompt = (
        "Extract this restaurant/cafe receipt into strict JSON with keys: "
        'merchant_name (string), items (array of {name, qty, price} where price is total line price in INR), '
        "cgst (number), sgst (number), service_charge (number), other_tax (number), discount (number). "
        "Carefully fix faded/dot-matrix spelling mistakes and expand abbreviated POS dish names into "
        "accurately spelled Title Case dish names, keep exact prices, and return ONLY valid JSON."
    )

    if gemini_key:
        for model in _gemini_candidate_models():
            try:
                url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={gemini_key}"
                payload = {
                    "contents": [
                        {
                            "parts": [
                                {"text": prompt},
                                {"inline_data": {"mime_type": mime_type, "data": image_base64}},
                            ]
                        }
                    ],
                    "generationConfig": {"responseMimeType": "application/json", "temperature": 0.1},
                }
                resp = requests.post(url, json=payload, timeout=25)
                resp.raise_for_status()
                text = resp.json()["candidates"][0]["content"]["parts"][0]["text"]
                data = json.loads(text)
                return _normalize_vision_payload(data)
            except Exception as exc:
                print(f"[GEMINI_REST] {model} failed: {exc}", flush=True)

    if openai_key:
        try:
            model = os.environ.get("OPENAI_VISION_MODEL", "gpt-4o-mini")
            resp = requests.post(
                "https://api.openai.com/v1/chat/completions",
                headers={"Authorization": f"Bearer {openai_key}"},
                json={
                    "model": model,
                    "response_format": {"type": "json_object"},
                    "messages": [
                        {
                            "role": "user",
                            "content": [
                                {"type": "text", "text": prompt},
                                {
                                    "type": "image_url",
                                    "image_url": {"url": f"data:{mime_type};base64,{image_base64}"},
                                },
                            ],
                        }
                    ],
                },
                timeout=25,
            )
            resp.raise_for_status()
            text = resp.json()["choices"][0]["message"]["content"]
            data = json.loads(text)
            return _normalize_vision_payload(data)
        except Exception:
            pass

    return None


def _normalize_vision_payload(data: dict[str, Any]) -> dict[str, Any]:
    raw_items = data.get("items") or []
    expanded = expand_multi_qty_items(raw_items)
    return {
        "merchant_name": str(data.get("merchant_name") or "").strip(),
        "items": expanded,
        "cgst": float(to_decimal(data.get("cgst", 0))),
        "sgst": float(to_decimal(data.get("sgst", 0))),
        "service_charge": float(to_decimal(data.get("service_charge", 0))),
        "other_tax": float(to_decimal(data.get("other_tax", 0))),
        "discount": float(to_decimal(data.get("discount", 0))),
    }
