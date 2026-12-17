# Product Requirements Document (PRD): SplitSnap

**Document Status:** Baseline v1.0 (Aligned with current `main` implementation)  
**Project:** SplitSnap — AI-Powered Collaborative Bill Splitting & Instant Settlement Web App  
**Repository:** `https://github.com/saniamarisha/splitsnap.git`

---

## 1. Executive Summary

**SplitSnap** is a mobile-first, zero-signup collaborative web application designed to eliminate the friction of splitting restaurant and cafe bills in India. One person (the **Host**) pays the full bill upfront, snaps or uploads a photo of the receipt, and shares a 4-digit room code or scannable QR code. Friends (**Guests**) open the room directly in their mobile browser, claim the dishes they ate (including multi-person `÷ N` splits on shared items), see their exact share of taxes/charges/discounts in real time, and pay the host immediately via a dynamically generated **NPCI UPI deep-link / QR code** or cash confirmation.

---

## 2. Problem Statement & Opportunity

### Current Friction
- **Manual Tallying Delays:** After a group meal (typically 10–25 line items), the payer spends 5–10 minutes reading out items, reconciling shared starters, and computing CGST, SGST, service charges, and discounts.
- **High App Friction:** Traditional expense-splitting apps require every friend to download an app, create an account, and wait for manual line-item entry.
- **Thermal Receipt Challenges:** Indian restaurant/cafe bills use thermal dot-matrix printing, cryptic POS abbreviations (e.g., `PNR TKA`, `MSLA DOSA`, `LHRI MRGH TND`), multi-column layouts, and wrapped dish names that standard OCR engines frequently misread.

### Solution Value
- **Zero-install, zero-login guest flow** via 4-digit room code or QR URL (`/room/<code>`).
- **Multimodal Vision AI extraction** (`gemini-4-hydrogen` with structured Pydantic schema + RapidOCR cross-check) backed by multi-tier offline/local fallbacks.
- **Deterministic paise-accurate math** (`Decimal` + largest-remainder allocation) so split shares always sum exactly to the bill total without rounding drift.
- **One-tap UPI settlement** encoding the payee UPI ID, exact rupee amount, and room reference.

---

## 3. Target Users & Personas

| Persona | Goal | Pain Points | Key Needs |
| :--- | :--- | :--- | :--- |
| **Host (Bill Payer)** | Recover exact amounts from friends quickly without chasing people or doing math. | Typing 20 items manually; tracking who paid vs. who is pending; handling unclaimed leftovers. | Fast photo-to-items extraction, editable review screen, live payment tracker, easy room sharing. |
| **Guest (Group Member)** | Check my dishes, verify taxes/discount fairly, and pay my exact share in seconds. | Installing another app; calculating GST/service charge percentages; typing UPI amounts manually. | Frictionless join via QR/code, simple tap-to-claim & `÷ N` sharing, pre-filled UPI QR/deep link. |

---

## 4. Core User Flows & Functional Requirements

### 4.1 Home & Entry (`home`)
- Present two primary actions:
  1. **I Paid the Bill** (Host setup flow)
  2. **Join a Room** (Guest 4-digit code flow)
- Support direct deep-linking via `/room/<code>` so scanning the room QR skips manual code entry.

### 4.2 Host Setup & Bill Capture (`split-upi`, `split-capture`)
- **Host Details:** Collect Host UPI ID (validated for `@` format), Host Name (persisted in `localStorage`), and whether the host is participating in splitting items (`participating`, default `true`).
- **Bill Capture Options:**
  - Live in-browser camera viewfinder (`getUserMedia`, rear camera preferred, flip-camera support)
  - File/gallery upload
  - Built-in sample bills (`/api/sample-bills`) for instant demos/testing.

### 4.3 Multi-Tier Receipt Extraction Pipeline
When a bill photo is uploaded, extraction executes in an ordered fallback chain:

1. **Primary — Multimodal Vision AI (`POST /api/parse-receipt`):**
   - Server normalizes EXIF orientation and gently upscales/enhances narrow images (`_prepare_receipt_image` when Pillow is installed).
   - When local OCR is available, runs `run_local_ocr()` (RapidOCR) to pass skew-corrected text lines as a secondary reference hint (`ocr_hint`).
   - Calls Google `google-genai` SDK with `response_schema=ParsedReceipt` (`response_mime_type="application/json"`, `temperature=0.1`, `MEDIA_RESOLUTION_HIGH`, and `ThinkingLevel.HIGH` for Gemini 3/4 models):
     - **Primary model:** `gemini-4-hydrogen` (overridable via `GEMINI_VISION_MODEL`)
     - **Automatic model fallback:** `gemini-2.5-flash` (overridable via `GEMINI_FALLBACK_MODEL`) on transient/API errors (e.g., `503 UNAVAILABLE`).
   - Extracts `raw_name`, `clean_name` (Title Case, expanded POS abbreviations, repaired thermal-print typos), `quantity`, `unit_price`, `total_price`, `subtotal`, `discount`, `cgst`, `sgst`, and `service_charge`.
2. **Secondary — Server Local OCR (`POST /api/ocr/parse-image` with `skip_vision: true`):**
   - Uses **RapidOCR (PaddleOCR ONNX)** with skew-corrected row grouping (`local_ocr.py`), or **Windows WinRT OCR** (`win_ocr.ps1`) on Windows, parsed via regex/heuristic `parse_receipt_text()`.
3. **Tertiary — Client-Side Browser OCR (`Tesseract.js v5` + `POST /api/ocr/parse-text`):**
   - Runs adaptive box-mean contrast preprocessing in `<canvas>`, executes Tesseract LSTM (`eng`, PSM 4), and sends extracted text to `/api/ocr/parse-text`.
- **Transparency:** When a non-AI fallback (`server_ocr` or `tesseract`) is used, display a clear alert banner on the review screen prompting the user to double-check item spellings.

### 4.4 Host Bill Review & Room Creation (`split-review`)
- Allow editing/adding/removing:
  - Merchant / restaurant name (optional)
  - Line item names and prices (`₹`)
  - Taxes & adjustments: `CGST`, `SGST`, `Service Charge`, `Other Charges`, `Discount`
  - Tax split mode: **Equal across room** (`equal`) vs. **Proportional to item spend** (`proportional`)
- Submitting creates a live room via `POST /api/rooms`, returning a unique 4-digit numeric room code (`1000`–`9999`) and `host_member_id`.

### 4.5 Guest Join Flow (`join`)
- 4-digit PIN box entry (`pin-group` with `size="1"`, numeric `inputmode`, auto-advance, backspace, and paste support) + Guest Name input.
- Entering 4 digits previews live room metadata (`GET /api/rooms/<code>`: merchant name, host name, headcount).
- Joining (`POST /api/rooms/<code>/join`) registers the member and restores session if the same name rejoins.

### 4.6 Live Collaborative Room (`room`)
- **Room Header & Sharing:**
  - Displays live connection indicator, 4-digit copyable room code badge, and Share modal containing a generated **Room Join QR code** (`qr.js`) and shareable `/room/<code>` URL.
  - Displays member strip with live headcount and payment status (`Pending` vs. `Paid`).
- **Interactive Item Claiming (`POST /api/rooms/<code>/claim`):**
  - Tap an item card to claim/unclaim (`toggle`). Multiple members claiming a `qty = 1` item automatically split its cost equally.
  - **Custom `÷ N` Split Drawer:** Any member can set `split_among` (`2`, `3`, `4`, … up to `30`) on a shared dish to reserve fractional slots; unclaimed slots are highlighted with remaining rupee balance (`unclaimed_amount`).
  - **Multi-unit items (`qty > 1`):** Members can increment/decrement claimed units (`+` / `-`) up to their chosen count.
  - Highlights unclaimed items clearly so nothing is missed before checkout.
- **Host Controls (`PATCH /api/rooms/<code>`):**
  - Host can switch tax split mode (`equal` ↔ `proportional`) live, immediately recalculating every member's payable share.

### 4.7 Real-Time Synchronization
- **Local / Stateful Server:** Server-Sent Events (`GET /api/rooms/<code>/events`) push room summary snapshots immediately upon joins, claims, setting updates, and payment confirmations (with `18s` keepalive).
- **Serverless (Vercel) & SSE Fallback:** Automatically uses versioned polling (`GET /api/rooms/<code>?v=<version>` returning `{"unchanged": true}` when unchanged).

### 4.8 Instant Settlement & Payment Tracking (`POST /api/rooms/<code>/pay`)
- **Sticky Summary Bar:** Shows the current user's live total payable (`item subtotal + tax/charges - discount`) and triggers the Settlement Sheet.
- **Guest Settlement Sheet:**
  - Itemized breakdown (dish shares, tax/charges share, discount share, net payable).
  - **NPCI UPI Deep Link:** `upi://pay?pa=<host_upi>&pn=<host_name>&am=<exact_amount>&cu=INR&tn=<SplitSnap note>` rendered as both a tappable "Pay via UPI App" link and a scannable **UPI Payment QR Code** (`qr.js`).
  - Self-reported status buttons: **"I've Paid via UPI"** (`paid_upi`) and **"Paid by Cash"** (`paid_cash`), plus ability to revert to `pending`.
- **Host Settlement Dashboard:** Shows collected vs. pending totals across all members and lets the host mark/toggle any member's payment status.

---

## 5. Deterministic Split Engine Rules (`split_engine.py`)

All monetary calculations use integer **paise** (`1 INR = 100 paise`) via `Decimal(..., ROUND_HALF_UP)` to prevent floating-point drift:

1. **Item Allocation:**
   - Unclaimed single-slot items count fully toward `unclaimed_items_paise`.
   - Shared items (`split_among >= 2` or multiple claimers or `qty > 1`) allocate `item_paise` across `(claimer_units..., unclaimed_slots)` via `allocate_by_weights()` using **largest-remainder distribution** with deterministic tie-breaking.
2. **Tax, Charges & Discount Allocation (`net_extras = cgst + sgst + service_charge + other_tax - discount`):**
   - `equal` mode: Distributed evenly across all room members via largest-remainder.
   - `proportional` mode: Distributed in proportion to each member's claimed item subtotal (and `unclaimed_items_paise` when items remain unclaimed).
3. **Invariant:** Sum of all members' shares + unclaimed balance equals `grand_total` to the exact paisa.

---

## 6. System Architecture & Tech Stack

```mermaid
flowchart LR
    Browser["Mobile / Desktop Browser SPA\n(HTML, CSS, Vanilla JS, qr.js, ocr.js)"]
    Flask["Flask Backend (app.py)\nVercel WSGI: api/index.py"]
    Gemini["Google GenAI SDK\ngemini-4-hydrogen -> gemini-2.5-flash"]
    LocalOCR["Local OCR Fallback\nRapidOCR / WinRT OCR"]
    Tesseract["In-Browser Fallback\nTesseract.js v5"]
    Store["Room Store (24h TTL)\nUpstash Redis (Prod) / SQLite (Local)"]

    Browser -- "/api/parse-receipt" --> Flask
    Flask -- "Image + RapidOCR hint" --> Gemini
    Flask <-- "Hint / Fallback" --> LocalOCR
    Browser -- "Fallback if server OCR unavailable" --> Tesseract
    Flask <--> Store
    Flask -- "SSE (/events) or Versioned Poll" --> Browser
```

### API Endpoints
| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/api/health` | `GET` | Health status, `vision_ai`, `server_ocr`, `storage_mode`, `realtime_mode` |
| `/api/sample-bills` | `GET` | Pre-populated demo bills |
| `/api/parse-receipt` | `POST` | Primary Gemini structured receipt parser (`ParsedReceipt`) |
| `/api/ocr/parse-image` | `POST` | Vision AI / RapidOCR / WinRT image parser (`skip_vision` supported) |
| `/api/ocr/parse-text` | `POST` | Regex/heuristic parser (`parse_receipt_text`) for raw OCR lines |
| `/api/rooms` | `POST` | Create splitting room and return 4-digit code + `host_member_id` |
| `/api/rooms/<code>` | `GET`, `PATCH` | Fetch room summary (supports `?v=` diff check) / update tax mode |
| `/api/rooms/<code>/join` | `POST` | Join room as guest |
| `/api/rooms/<code>/claim` | `POST` | Toggle claim, update multi-unit count, or set `split_among` (`÷ N`) |
| `/api/rooms/<code>/pay` | `POST` | Update member payment status (`pending` / `paid_upi` / `paid_cash`) |
| `/api/rooms/<code>/events` | `GET` | SSE live room stream |

---

## 7. Non-Functional Requirements & Constraints

- **Responsive Mobile-First UI:** Centered `460px` card shell on desktop (`@media (min-width: 520px)`) and full-bleed viewport on mobile, with `min-width: 0` / `minmax(0, 1fr)` grid constraints to prevent input overflow.
- **Persistence & Ephemerality:** Rooms expire after `24 hours` (`ROOM_TTL_SECONDS = 86400`). Shared serverless deployments on Vercel require **Upstash Redis / Vercel KV** (`KV_REST_API_URL` & `KV_REST_API_TOKEN` or `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN`); otherwise Vercel falls back to per-instance `/tmp/splitsnap.db`.
- **Stateless Client Identity:** No user accounts or passwords; member identity (`member_id` and `host_member_id`) is stored in browser `localStorage` keyed by room code.
- **Verification:** Covered by `19` automated unit/integration tests in [tests/test_app.py](tests/test_app.py) (split engine, Indian receipt parser heuristics, Redis/SQLite storage, room lifecycle, and mocked Gemini schema/fallback endpoints).

---

## 8. Out of Scope (v1.0) & Future Roadmap

### Explicitly Out of Scope for v1.0
- User accounts, OAuth login, and persistent cross-session expense history.
- Automated bank/UPI webhook verification (payment status is currently honor-system confirmation by guest or host).
- Multi-currency support beyond `INR` (`₹`).

### Potential v2.0 Enhancements
1. **Multi-Page / Very Long Receipt Stitching:** Support capturing 2+ photos for tall banquet bills.
2. **Line-Item Quantity Expansion Option:** Toggle between collapsed line-item rows vs. per-unit individual rows for Gemini-parsed multi-quantity items.
3. **Receipt Image Sharing in Room:** Let guests view the cropped receipt photo inside the live room to verify disputed items.
4. **Automated Settlement Reminders:** Copyable WhatsApp summary message listing unpaid members and their exact UPI links.
5. **Room Access Guardrails:** Optional 2-word passphrase or host approval toggle to prevent random 4-digit code guessing on public deployments.
