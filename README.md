# SplitSnap — Collaborative Bill Splitting & Instant UPI Settlement Web App

**Emerging Technologies (ETP) Mini Project**  
**Theme:** Intelligent Solutions for Everyday Problems

SplitSnap is a mobile-first, zero-install, zero-login collaborative web application that removes the friction of splitting group restaurant and cafe bills in India. One person (the **Host**) pays the full bill upfront, snaps or uploads a photo of the receipt, and shares a live 4-digit room code or scannable Room QR code. Friends (**Guests**) join directly in their mobile browser, tick the dishes they ordered (or split shared single-quantity dishes among *N* people), see their exact share of CGST, SGST, service charges, and discounts in real time, and settle immediately through a dynamically generated **NPCI UPI QR code / deep link** or cash confirmation.

---

## Team Member Details

| Sl. No. | Student Name | USN |
| :---: | :--- | :--- |
| 1 | Sania Dsouza | `4SO24CB045` |
| 2 | Sarah Ferrao | `4SO24CB046` |
| 3 | Senona Jenisha Pereira | `4SO24CB047` |
| 4 | Shama Hanif | `4SO24CB048` |

---

## Project Details

### 1. Problem Statement & Significance
- **Genuine Everyday Friction:** When friends, students, or colleagues dine together, one individual covers the entire bill upfront and later spends 5–10 minutes manually reading out 10–25 line items, calculating multi-tier GST (CGST + SGST), service charges, and shared starters—often leading to arithmetic errors or delayed repayments.
- **Limitations of Existing Tools:** Conventional expense-splitting apps require tedious manual entry of every item and app downloads/sign-ups for every guest, while basic text scanners fail on crumpled thermal paper, cryptic POS abbreviations (e.g., `PNR BTR MSL`, `LHRI MRGH TND`), wrapped dish lines, and multi-person splits on single-quantity dishes.
- **Tangible Relief Provided:** SplitSnap eliminates manual entry and mental tax calculations with a zero-install mobile web flow—scan the room QR or enter a 4-digit code, tick items (or apply `÷ N` splits), and pay via a pre-filled UPI QR carrying the exact rupee amount.

### 2. Core Features & Workflow
1. **Two-Mode Mobile-First Home Screen:** Clear entry for **Split Bill** (Host) and **Pay Bill** (Guest), plus direct deep-linking via `/room/<code>`.
2. **Host UPI Setup & In-Browser Camera / Upload:** Prompts for the host's UPI ID (validated and saved in `localStorage`) and offers both **Click Picture** (in-browser `getUserMedia` rear-camera viewfinder with flip camera & mobile native capture fallback) and **Upload Bill** (gallery/file picker), plus built-in sample bills for demos.
3. **Multi-Tier Receipt Extraction Pipeline:**
   - **Primary — Multimodal Vision AI (`POST /api/parse-receipt`):** Uses Google `google-genai` SDK (`gemini-4-hydrogen` with automatic fallback to `gemini-2.5-flash`), high media resolution (`MEDIA_RESOLUTION_HIGH`), thinking mode (`ThinkingLevel.HIGH`), Pillow EXIF/sharpening preprocessing, optional RapidOCR text hint cross-check, and strict Pydantic `response_schema=ParsedReceipt` validation (`ReceiptItem`: `raw_name`, `clean_name`, `quantity`, `unit_price`, `total_price`).
   - **Secondary — Server Local OCR (`POST /api/ocr/parse-image`):** Uses **RapidOCR (PaddleOCR ONNX)** with skew-corrected bounding-box row grouping (`local_ocr.py`) or **Windows WinRT OCR** (`win_ocr.ps1`) locally.
   - **Tertiary — Client-Side Browser OCR (`Tesseract.js v5` + `POST /api/ocr/parse-text`):** Runs adaptive box-mean contrast preprocessing in `<canvas>`, executes Tesseract LSTM (`eng`, PSM 4), and parses lines via deterministic Python heuristics (`receipt_parser.py`).
4. **Host Review & Live Room Creation:** Host edits/adds/removes items, adjusts CGST/SGST/service charge/discount, picks tax split mode (**Equal by headcount** or **Proportional to item share**), and generates a unique **4-digit room code** (`1000`–`9999`), shareable URL, and scannable **Room Join QR Code**.
5. **Collaborative Claiming, `÷ N` Splitting & Live Sync:** Guests join with the 4-digit code and their name (updating live headcount). Tapping an item claims/unclaims it (auto-splitting equally among claimers), while the **`÷ Split`** drawer lets anyone split even a `qty = 1` dish among `÷ 2`..`÷ 6` or custom `÷ N` people. Updates sync via **Server-Sent Events** locally and **versioned polling** (`?v=`) on Vercel.
6. **Deterministic Paise-Accurate Split Engine (`split_engine.py`):** Uses Python `decimal.Decimal` integer-paise arithmetic (`1 INR = 100 paise`, `ROUND_HALF_UP`) and largest-remainder allocation so all member shares + unclaimed balances reconcile to the exact `grand_total`.
7. **Dynamic NPCI UPI QR & Live Settlement Tracker:** Encodes `upi://pay?pa=<host_upi>&pn=<host_name>&am=<exact_amount>&cu=INR&tn=<note>` into an offline-capable SVG QR code (`static/js/qr.js`) and tappable **Open UPI App** link, paired with **I Paid via UPI** / **Paid by Cash** confirmations visible live on the host's tracker.

### 3. Project Workflow Stages
| Stage | Workflow Phase | System Process & User Interaction |
| :---: | :--- | :--- |
| **1** | **Bill Capture & Host Setup** | Host enters UPI ID & name, opens live camera or uploads bill photo. |
| **2** | **Intelligent Receipt Extraction** | Gemini Vision (`ParsedReceipt` schema) or RapidOCR/Tesseract.js extracts items, taxes, service charges, and discounts into an editable review list. |
| **3** | **Room Creation & QR Sharing** | Backend initializes a live room with a 4-digit code, `/room/<code>` link, and scannable Room Join QR code. |
| **4** | **Collaborative Item Claiming** | Guests join via QR or 4-digit code, tick items, apply `÷ N` splits on shared dishes, and see live headcount & unclaimed alerts. |
| **5** | **Tax Split & Instant Settlement** | Engine computes exact payable shares (with equal or proportional GST); guests scan the pre-filled UPI QR or mark **Paid by Cash**. |

### 4. Technology Stack
| Layer | Technology |
| :--- | :--- |
| **Frontend** | HTML5, Custom Mobile-First CSS (`460px` card shell), Vanilla JavaScript, Pure-JS ISO 18004 SVG QR Encoder |
| **Primary Vision AI** | Google `google-genai` SDK (`gemini-4-hydrogen` → `gemini-2.5-flash` fallback) with Pydantic `ParsedReceipt` |
| **Fallback OCR** | `RapidOCR` (PaddleOCR ONNX) / `Windows.Media.Ocr` (local) + `Tesseract.js` v5 (browser) + `receipt_parser.py` |
| **Backend & Split Engine** | Python 3, Flask, `decimal.Decimal` integer-paise arithmetic, Pydantic, `python-dotenv`, `Pillow` |
| **Storage & Real-Time Sync** | SQLite + SSE (`EventSource`) locally; Upstash Redis / Vercel KV + versioned polling (`?v=`) on Vercel |

### 5. API Endpoints
| Endpoint | Method | Purpose |
| :--- | :---: | :--- |
| `/api/health` | `GET` | Health status, `vision_ai`, `server_ocr`, `storage_mode`, `realtime_mode` |
| `/api/sample-bills` | `GET` | Built-in demo restaurant/cafe bills |
| `/api/parse-receipt` | `POST` | Primary Gemini Vision parser returning validated `ParsedReceipt` JSON (HTTP `503` on failure) |
| `/api/ocr/parse-image` | `POST` | Secondary server OCR (`Vision AI` / `RapidOCR` / `WinRT OCR`, supports `skip_vision`) |
| `/api/ocr/parse-text` | `POST` | Deterministic regex/heuristic parser (`parse_receipt_text`) for Tesseract.js text |
| `/api/rooms` | `POST` | Create live room and return 4-digit code + `host_member_id` |
| `/api/rooms/<code>` | `GET`, `PATCH` | Fetch room summary (`?v=` diff check) / update tax split mode or items |
| `/api/rooms/<code>/join` | `POST` | Join room as guest and increment live headcount |
| `/api/rooms/<code>/claim` | `POST` | Toggle item claim, update units, or set `split_among` (`÷ N`) |
| `/api/rooms/<code>/pay` | `POST` | Update member payment status (`pending` / `paid_upi` / `paid_cash`) |
| `/api/rooms/<code>/events` | `GET` | Server-Sent Events (SSE) live room updates stream |

---

## Architecture Diagram

```mermaid
flowchart TD
    Host["Host Mobile Browser (Split Bill)"] -->|"1. Enter UPI ID + Capture / Upload Receipt"| Upload["OCR Controller (static/js/ocr.js)"]
    Upload -->|"2. POST /api/parse-receipt"| Backend["Flask Backend (app.py / api/index.py)"]

    Backend -->|"3a. Primary: Image + Optional RapidOCR Hint"| Gemini["Gemini Vision (gemini-4-hydrogen -> gemini-2.5-flash + ParsedReceipt)"]
    Gemini -->|"Success: Structured JSON"| Review["Host Confirm Screen"]
    Gemini -->|"HTTP 503 / Failure: Fallback"| ServerOCR["POST /api/ocr/parse-image (RapidOCR / WinRT OCR)"]
    ServerOCR -->|"If Unavailable: Client Fallback"| Tesseract["Browser Tesseract.js + POST /api/ocr/parse-text (receipt_parser.py)"]
    ServerOCR --> Review
    Tesseract --> Review

    Review -->|"4. POST /api/rooms -> 4-Digit Code + Room QR"| Store["Room Store (storage.py, 24h TTL)"]
    Store <-->|"Local Dev"| SQLite[("SQLite + SSE Stream")]
    Store <-->|"Vercel Serverless"| Redis[("Upstash Redis / Vercel KV + Versioned Poll")]

    Guest["Guest Mobile Browsers (Pay Bill)"] -->|"5. Scan Room QR or Enter 4-Digit Code"| RoomUI["Live Room UI (static/js/app.js)"]
    RoomUI <-->|"6. Claim Items / Split ÷ N / Live Headcount"| Backend
    Backend -->|"Exact Paise Calculation"| Engine["Deterministic Split Engine (split_engine.py)"]
    Engine -->|"7. Pre-filled Amount + Host UPI ID"| UPIQR["Dynamic NPCI UPI QR (upi://pay?...) & Cash Tracker"]
```

---

## Screenshots

| 1. Home Screen | 2. Capture or Upload Bill | 3. Confirm Extracted Items |
| :---: | :---: | :---: |
| <img src="docs/screenshots/01-home.png" width="240" alt="SplitSnap Home Screen" /> | <img src="docs/screenshots/02-scan-upload.png" width="240" alt="Camera Capture and Upload Bill Screen" /> | <img src="docs/screenshots/03-confirm-items.png" width="240" alt="Confirm Extracted Bill Items Screen" /> |
| Choose **Split Bill** or **Pay Bill** | Click picture in browser or upload bill photo | Review parsed items, GST, and service charge |

| 4. Share 4-Digit Code & QR | 5. Live Room & `÷ N` Splitting | 6. Dynamic UPI Payment QR |
| :---: | :---: | :---: |
| <img src="docs/screenshots/04-room-share-qr.png" width="240" alt="Shareable 4-Digit Code and Room QR Modal" /> | <img src="docs/screenshots/05-live-room.png" width="240" alt="Live Splitting Room with Split Options" /> | <img src="docs/screenshots/06-upi-payment-qr.png" width="240" alt="Guest Bill Summary and UPI QR Payment Modal" /> |
| Share scannable Room QR, 4-digit code, or link | Claim items, split shared dishes `÷ N`, track headcount | Pay exact share via UPI QR/app or confirm cash |

---

## Project Structure

```text
etp/
├── api/
│   └── index.py               # Vercel serverless WSGI entrypoint
├── docs/
│   └── screenshots/           # Mobile UI screenshots
├── static/
│   ├── css/app.css            # Mobile-first minimal paper-and-ink styles
│   └── js/
│       ├── app.js             # SPA state, optimistic claims, live sync & settlement flows
│       ├── ocr.js             # Camera capture, Gemini-first call & RapidOCR/Tesseract fallbacks
│       └── qr.js              # Self-contained ISO 18004 SVG QR code generator
├── templates/
│   └── index.html             # Single-page app shell
├── tests/
│   └── test_app.py            # 19 unit & integration tests (split math, parser, API, Vercel)
├── app.py                     # Flask routes, /api/parse-receipt, SSE & room APIs
├── local_ocr.py               # RapidOCR (PaddleOCR ONNX) skew-corrected local OCR + WinRT fallback
├── receipt_parser.py          # Pydantic schemas, Gemini Vision parser & regex fallback
├── split_engine.py            # Exact Decimal/paise split engine & NPCI UPI link builder
├── storage.py                 # SQLite (local / /tmp) & Upstash Redis / Vercel KV backends
├── win_ocr.ps1                # Windows WinRT OCR helper script
├── PRD.md                     # Product Requirements Document (v1.0)
├── requirements.txt           # Python dependencies
├── vercel.json                # Vercel routing configuration
└── .env.example               # Environment variable template
```

---

## Run Locally

1. **Install dependencies:**
   ```bash
   pip install -r requirements.txt
   ```

2. **Configure Gemini Vision (recommended):**
   Create a `.env` file (see [`.env.example`](.env.example)):
   ```env
   GEMINI_API_KEY=your_gemini_api_key_here
   ```
   *(If `GEMINI_API_KEY` is omitted, `/api/parse-receipt` returns `503` and the frontend automatically falls back to local OCR / in-browser Tesseract.js.)*

3. **Start the development server:**
   ```bash
   python app.py
   ```
   Open **http://localhost:5000** on your computer or your LAN IP (`http://<your-ip>:5000`) on mobile devices connected to the same Wi-Fi.

---

## Deploy on Vercel

This repository is preconfigured for **Vercel** via [`vercel.json`](vercel.json), [`api/index.py`](api/index.py), and [`requirements.txt`](requirements.txt).

1. **Deploy:** Import the repository in Vercel (or run `vercel` CLI from this folder).
2. **Enable Shared Live Rooms across Phones (Recommended):**  
   Attach a free **Upstash Redis** (or **Vercel KV**) store in your Vercel project (**Storage → Marketplace → Upstash Redis**) so `KV_REST_API_URL` & `KV_REST_API_TOKEN` (or `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN`) are injected automatically across serverless instances.
3. **Add `GEMINI_API_KEY`:** Set `GEMINI_API_KEY` in Vercel Project Settings → Environment Variables to enable Gemini Vision receipt scanning over HTTPS.

---

## Run Tests

```bash
python -m unittest discover -s tests -v
```
