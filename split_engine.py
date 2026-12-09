"""Deterministic paise-accurate bill splitting engine using Python Decimal."""

from __future__ import annotations

from decimal import Decimal, ROUND_HALF_UP
from typing import Any
from urllib.parse import quote

CENT = Decimal("0.01")


def to_decimal(value: Any) -> Decimal:
    """Convert a numeric or string value safely to a 2-decimal Decimal."""
    if value is None or value == "":
        return Decimal("0.00")
    try:
        d = Decimal(str(value).strip())
    except Exception:
        return Decimal("0.00")
    return d.quantize(CENT, rounding=ROUND_HALF_UP)


def to_paise(value: Any) -> int:
    """Convert rupee amount to integer paise."""
    return int((to_decimal(value) * 100).to_integral_value(rounding=ROUND_HALF_UP))


def paise_to_str(paise: int) -> str:
    """Format integer paise as '0.00' rupee string."""
    d = (Decimal(paise) / Decimal(100)).quantize(CENT, rounding=ROUND_HALF_UP)
    return f"{d:.2f}"


def paise_to_float(paise: int) -> float:
    """Convert integer paise to float rounded to 2 decimals for JSON display."""
    return float((Decimal(paise) / Decimal(100)).quantize(CENT, rounding=ROUND_HALF_UP))


def allocate_by_weights(total_paise: int, weights: list[tuple[str, int]]) -> dict[str, int]:
    """
    Distribute `total_paise` (can be negative for net discount) proportionally across
    `(key, weight)` pairs using largest-remainder so the sum matches `total_paise` exactly.
    """
    if not weights:
        return {}
    total_weight = sum(w for _, w in weights)
    if total_weight <= 0:
        return {k: 0 for k, _ in weights}

    sign = -1 if total_paise < 0 else 1
    abs_total = abs(total_paise)

    exact_shares: list[tuple[str, int, Decimal]] = []
    allocated = 0
    for key, weight in weights:
        if weight <= 0:
            exact_shares.append((key, 0, Decimal(0)))
            continue
        exact = (Decimal(abs_total) * Decimal(weight)) / Decimal(total_weight)
        floor_val = int(exact)
        remainder = exact - Decimal(floor_val)
        exact_shares.append((key, floor_val, remainder))
        allocated += floor_val

    leftover = abs_total - allocated
    # Deterministic tie-breaking: largest remainder, then original order
    ranked = sorted(
        range(len(exact_shares)),
        key=lambda idx: (-exact_shares[idx][2], idx),
    )
    result = {key: floor_val for key, floor_val, _ in exact_shares}
    for i in range(leftover):
        key = exact_shares[ranked[i]][0]
        result[key] += 1

    if sign < 0:
        return {k: -v for k, v in result.items()}
    return result


def build_upi_link(
    upi_id: str,
    payee_name: str,
    amount_paise: int,
    room_code: str,
    merchant_name: str = "",
) -> str:
    """Build an NPCI-compliant UPI deep link with exact amount."""
    clean_upi = (upi_id or "").strip()
    if not clean_upi or amount_paise <= 0:
        return ""
    raw_name = "".join(ch for ch in (payee_name or "Host") if ch.isalnum() or ch == " ").strip()
    name = (raw_name or "Host")[:35]
    raw_merchant = "".join(ch for ch in (merchant_name or "") if ch.isalnum() or ch == " ").strip()
    note_base = f"SplitSnap {raw_merchant}".strip() if raw_merchant else "SplitSnap"
    note = f"{note_base} Room {room_code}"[:45]
    amount = paise_to_str(amount_paise)
    return (
        f"upi://pay?pa={quote(clean_upi, safe='@._-')}"
        f"&pn={quote(name)}"
        f"&am={amount}"
        f"&cu=INR"
        f"&tn={quote(note)}"
    )


def expand_multi_qty_items(raw_items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Normalize parsed receipt line items without repeating items by quantity,
    listing each menu row once with its total price.
    """
    normalized: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_items):
        name = str(item.get("name", "")).strip() or f"Item {idx + 1}"
        qty_raw = item.get("qty", 1)
        try:
            qty = max(1, int(round(float(qty_raw))))
        except Exception:
            qty = 1
        if qty > 30:
            qty = 1

        line_total_p = to_paise(item.get("price", 0))
        if line_total_p <= 0 and item.get("unit_price"):
            line_total_p = to_paise(item.get("unit_price")) * qty

        normalized.append(
            {
                "id": item.get("id") or f"item_{len(normalized) + 1}",
                "name": name,
                "qty": 1,
                "price": paise_to_float(line_total_p),
                "split_among": item.get("split_among"),
                "claims": item.get("claims") or {},
            }
        )
    return normalized


def compute_room_summary(room: dict[str, Any]) -> dict[str, Any]:
    """
    Compute full live split summary for a room:
    - per-item shares & unclaimed balance
    - per-member subtotal, tax/charges share, net payable, and UPI deep link
    - room totals, claimed vs unclaimed totals, paid vs pending counts
    """
    items: list[dict[str, Any]] = room.get("items", [])
    members: list[dict[str, Any]] = room.get("members", [])
    member_ids = [m["id"] for m in members]
    member_map = {m["id"]: m for m in members}

    tax_split_mode = room.get("tax_split_mode", "equal")
    if tax_split_mode not in ("equal", "proportional"):
        tax_split_mode = "equal"

    cgst_p = to_paise(room.get("cgst", 0))
    sgst_p = to_paise(room.get("sgst", 0))
    service_charge_p = to_paise(room.get("service_charge", 0))
    other_tax_p = to_paise(room.get("other_tax", 0))
    discount_p = to_paise(room.get("discount", 0))

    total_taxes_p = cgst_p + sgst_p + service_charge_p + other_tax_p
    net_extras_p = total_taxes_p - discount_p

    member_items_paise: dict[str, int] = {mid: 0 for mid in member_ids}
    member_item_details: dict[str, list[dict[str, Any]]] = {mid: [] for mid in member_ids}

    items_total_paise = 0
    unclaimed_items_paise = 0
    computed_items: list[dict[str, Any]] = []

    for item in items:
        item_p = to_paise(item.get("price", 0))
        items_total_paise += item_p

        raw_claims: dict[str, Any] = item.get("claims") or {}
        valid_claims: list[tuple[str, int]] = []
        for mid in member_ids:
            units = raw_claims.get(mid, 0)
            try:
                units_int = int(units)
            except Exception:
                units_int = 0
            if units_int > 0:
                valid_claims.append((mid, units_int))

        split_among = item.get("split_among")
        try:
            split_among_int = int(split_among) if split_among is not None else None
        except Exception:
            split_among_int = None
        if split_among_int is not None and split_among_int < 2:
            split_among_int = None

        try:
            item_qty = max(1, int(item.get("qty", 1) or 1))
        except Exception:
            item_qty = 1

        claimed_units = sum(u for _, u in valid_claims)
        if split_among_int is not None:
            total_slots = max(split_among_int, claimed_units)
            weights = list(valid_claims)
            unclaimed_slots = total_slots - claimed_units
            if unclaimed_slots > 0:
                weights.append(("__unclaimed__", unclaimed_slots))
            alloc = allocate_by_weights(item_p, weights)
            item_unclaimed_p = alloc.get("__unclaimed__", 0)
        elif item_qty > 1:
            total_slots = max(item_qty, claimed_units)
            weights = list(valid_claims)
            unclaimed_slots = total_slots - claimed_units
            if unclaimed_slots > 0:
                weights.append(("__unclaimed__", unclaimed_slots))
            alloc = allocate_by_weights(item_p, weights)
            item_unclaimed_p = alloc.get("__unclaimed__", 0)
        else:
            total_slots = claimed_units
            if claimed_units == 0:
                alloc = {}
                item_unclaimed_p = item_p
            else:
                alloc = allocate_by_weights(item_p, valid_claims)
                item_unclaimed_p = 0

        unclaimed_items_paise += item_unclaimed_p

        claimers_summary: list[dict[str, Any]] = []
        for mid, units in valid_claims:
            share_p = alloc.get(mid, 0)
            member_items_paise[mid] += share_p
            member_item_details[mid].append(
                {
                    "item_id": item["id"],
                    "name": item["name"],
                    "item_price": paise_to_float(item_p),
                    "your_share": paise_to_float(share_p),
                    "units": units,
                    "total_slots": total_slots,
                }
            )
            claimers_summary.append(
                {
                    "member_id": mid,
                    "name": member_map[mid]["name"],
                    "units": units,
                    "share": paise_to_float(share_p),
                }
            )

        unit_price_p = item_p // item_qty if item_qty > 1 else item_p
        computed_items.append(
            {
                "id": item["id"],
                "name": item["name"],
                "qty": item_qty,
                "unit_price": paise_to_float(unit_price_p),
                "price": paise_to_float(item_p),
                "split_among": split_among_int,
                "total_slots": total_slots,
                "claimed_slots": claimed_units,
                "unclaimed_slots": max(0, total_slots - claimed_units) if (split_among_int or item_qty > 1) else (0 if claimed_units > 0 else 1),
                "unclaimed_amount": paise_to_float(item_unclaimed_p),
                "is_fully_claimed": item_unclaimed_p == 0 and claimed_units > 0,
                "claims": {mid: units for mid, units in valid_claims},
                "claimers": claimers_summary,
            }
        )

    # Distribute taxes, charges, and discount
    member_extras_paise: dict[str, int] = {mid: 0 for mid in member_ids}
    unclaimed_extras_paise = 0

    if not member_ids:
        unclaimed_extras_paise = net_extras_p
    elif tax_split_mode == "equal":
        alloc = allocate_by_weights(net_extras_p, [(mid, 1) for mid in member_ids])
        member_extras_paise = alloc
        unclaimed_extras_paise = 0
    else:
        if items_total_paise > 0:
            weights = [(mid, member_items_paise[mid]) for mid in member_ids]
            if unclaimed_items_paise > 0:
                weights.append(("__unclaimed__", unclaimed_items_paise))
            alloc = allocate_by_weights(net_extras_p, weights)
            member_extras_paise = {mid: alloc.get(mid, 0) for mid in member_ids}
            unclaimed_extras_paise = alloc.get("__unclaimed__", 0)
        else:
            alloc = allocate_by_weights(net_extras_p, [(mid, 1) for mid in member_ids])
            member_extras_paise = alloc
            unclaimed_extras_paise = 0

    grand_total_paise = max(0, items_total_paise + net_extras_p)
    host_upi = room.get("host_upi", "")
    host_name = room.get("host_name", "Host")
    merchant_name = room.get("merchant_name", "")
    room_code = room.get("code", "")

    computed_members: list[dict[str, Any]] = []
    total_claimed_paise = 0
    total_paid_paise = 0
    paid_count = 0

    for m in members:
        mid = m["id"]
        sub_p = member_items_paise[mid]
        ext_p = member_extras_paise[mid]
        payable_p = max(0, sub_p + ext_p)
        total_claimed_paise += payable_p

        status = m.get("payment_status", "pending")
        if status in ("paid_upi", "paid_cash"):
            total_paid_paise += payable_p
            paid_count += 1

        upi_link = ""
        if not m.get("is_host") and payable_p > 0:
            upi_link = build_upi_link(
                upi_id=host_upi,
                payee_name=host_name,
                amount_paise=payable_p,
                room_code=room_code,
                merchant_name=merchant_name,
            )

        computed_members.append(
            {
                "id": mid,
                "name": m["name"],
                "is_host": bool(m.get("is_host", False)),
                "payment_status": status,
                "paid_at": m.get("paid_at"),
                "items_subtotal": paise_to_float(sub_p),
                "tax_share": paise_to_float(ext_p),
                "total_payable": paise_to_float(payable_p),
                "items_count": len(member_item_details[mid]),
                "claimed_items": member_item_details[mid],
                "upi_link": upi_link,
            }
        )

    unclaimed_total_paise = max(0, unclaimed_items_paise + unclaimed_extras_paise)
    unclaimed_item_count = sum(1 for it in computed_items if not it["is_fully_claimed"])

    return {
        "code": room_code,
        "version": room.get("version", 1),
        "created_at": room.get("created_at"),
        "merchant_name": merchant_name,
        "host_name": host_name,
        "host_upi": host_upi,
        "tax_split_mode": tax_split_mode,
        "items": computed_items,
        "members": computed_members,
        "summary": {
            "headcount": len(computed_members),
            "paid_count": paid_count,
            "items_total": paise_to_float(items_total_paise),
            "cgst": paise_to_float(cgst_p),
            "sgst": paise_to_float(sgst_p),
            "service_charge": paise_to_float(service_charge_p),
            "other_tax": paise_to_float(other_tax_p),
            "total_taxes": paise_to_float(total_taxes_p),
            "discount": paise_to_float(discount_p),
            "net_extras": paise_to_float(net_extras_p),
            "grand_total": paise_to_float(grand_total_paise),
            "total_claimed": paise_to_float(total_claimed_paise),
            "total_paid": paise_to_float(total_paid_paise),
            "unclaimed_items_amount": paise_to_float(unclaimed_items_paise),
            "unclaimed_total": paise_to_float(unclaimed_total_paise),
            "unclaimed_item_count": unclaimed_item_count,
        },
    }
