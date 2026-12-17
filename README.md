# SplitSnap — Collaborative Bill Splitting & Instant UPI Settlement Web App

**Emerging Technologies (ETP) Mini Project**  
**Theme:** Intelligent Solutions for Everyday Problems

SplitSnap is a mobile-first, zero-install web application that eliminates the friction of splitting group restaurant and cafe bills. One person pays the full bill upfront, snaps or uploads the receipt photo, and shares a live 4-digit room code or scannable QR code. Friends join in their mobile browser, tick their ordered dishes (or split shared single-quantity dishes among *N* people), and settle their exact share—including CGST, SGST, and service charges—through a dynamically generated NPCI UPI QR code or cash confirmation.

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

### Problem Statement
When groups dine out, one person typically pays the entire bill at the counter and later spends time manually tallying 10–25 line items, multi-tier GST components (CGST, SGST), service charges, and shared dishes—often leading to calculation mistakes or delayed repayments. Existing expense apps require manual entry or app installs, while basic OCR tools fail on crumpled thermal receipts, abbreviated dish names, and multi-person splits on single-quantity dishes.

### Key Features
- **Two-Mode Mobile-First Flow:** Clean landing screen with **Split Bill** (Host) and **Pay Bill** (Guest) workflows designed for 412px mobile viewports and touch targets.
- **In-Browser Camera & Photo Upload:** Capture receipts directly inside the browser (`getUserMedia` rear-camera viewfinder with native mobile camera fallback) or upload a bill photo from the device gallery.
- **Hybrid Receipt Parsing (Gemini 2.5 Flash + Tesseract.js Fallback):**
  - Primary extraction via **Gemini 2.5 Flash** (`google-genai` SDK) with strict Pydantic `response_schema` validation (`ReceiptItem` & `ParsedReceipt`).
  - Automatic fallback to client-side **Tesseract.js OCR** with adaptive background normalization and deterministic Python regex parsing (`receipt_parser.py`) when the API is unavailable.
- **Live Splitting Room & 4-Digit Room Code:** Generates a unique 4-digit room code, shareable `/room/<code>` link, and scannable Room Join QR code (`static/js/qr.js`).
- **Collaborative Item Claiming & Custom `÷ N` Splitting:** Guests tap dishes to claim them (auto-splitting equally when multiple members tick the same item) or use the **`÷ Split`** selector (`÷ 2`, `÷ 3`, `÷ 4`, `÷ 5`, `÷ 6`, or custom `÷ N`) on any item—even when quantity is `1`.
- **Deterministic Paise-Accurate Split Engine:** Uses Python `decimal.Decimal` integer-paise arithmetic and largest-remainder allocation (`split_engine.py`) with toggleable **Equal by headcount** or **Proportional by item share** GST/service-charge distribution and unclaimed-item alerts.
- **Dynamic NPCI UPI Payment QR & Cash Tracking:** Generates exact-amount `upi://pay?...` QR codes and deep links for each member alongside **I Paid via UPI** / **Paid by Cash** confirmations reflected live on the host's settlement tracker.

### Tech Stack
| Layer | Technology |
| :--- | :--- |
| **Frontend** | HTML5, Custom Mobile-First CSS, Vanilla JavaScript, Pure-JS ISO 18004 SVG QR Encoder |
| **Primary Vision Extraction** | Google `google-genai` SDK (`gemini-2.5-flash`) with Pydantic `ParsedReceipt` schema |
| **Fallback OCR** | Client-side `Tesseract.js` v5 + Canvas contrast normalization + deterministic Python parser |
| **Backend & Split Engine** | Python 3, Flask, `decimal.Decimal` exact arithmetic, Pydantic, `python-dotenv` |
| **Storage & Live Sync** | SQLite + Server-Sent Events (local dev); Upstash Redis / Vercel KV + versioned polling (Vercel) |

---

## Architecture Diagram

```mermaid
flowchart TD
    Host["Host Mobile Browser (Split Bill)"] -->|"1. Enter UPI ID + Capture / Upload Receipt"| Upload["OCR Controller (static/js/ocr.js)"]
    Upload -->|"2. POST /api/parse-receipt"| Backend["Flask Backend (app.py / api/index.py)"]

    Backend -->|"3a. Primary Vision Extraction"| Gemini["Gemini 2.5 Flash (google-genai + ParsedReceipt Schema)"]
    Gemini -->|"Success: Structured JSON"| Review["Host Confirm Screen"]
    Gemini -->|"HTTP 503 / Offline Fallback"| Tesseract["Client Tesseract.js + POST /api/ocr/parse-text (receipt_parser.py)"]
    Tesseract --> Review

    Review -->|"4. POST /api/rooms -> 4-Digit Code + Room QR"| Store["Room Store (storage.py)"]
    Store <-->|"Local Dev"| SQLite[("SQLite + SSE Stream")]
    Store <-->|"Vercel Serverless"| Redis[("Upstash Redis / Vercel KV + Polling")]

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
│       ├── app.js             # SPA state, live sync, room & settlement flows
│       ├── ocr.js             # Camera capture, Gemini-first call, Tesseract.js fallback
│       └── qr.js              # Self-contained ISO 18004 SVG QR code generator
├── templates/
│   └── index.html             # Single-page app shell
├── tests/
│   └── test_app.py            # Unit & integration tests (split math, parser, API, Vercel)
├── app.py                     # Flask routes, /api/parse-receipt, SSE & room APIs
├── receipt_parser.py          # Pydantic schemas, Gemini 2.5 Flash parser & regex fallback
├── split_engine.py            # Exact Decimal/paise split engine & NPCI UPI link builder
├── storage.py                 # SQLite (local / /tmp) & Upstash Redis / Vercel KV backends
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

2. **Configure Gemini Vision (optional, recommended):**
   Create a `.env` file (see [`.env.example`](.env.example)):
   ```env
   GEMINI_API_KEY=your_gemini_api_key_here
   ```
   *(If `GEMINI_API_KEY` is omitted, `/api/parse-receipt` returns `503` and the frontend automatically falls back to in-browser Tesseract.js OCR.)*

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
3. **Add `GEMINI_API_KEY`:** Set `GEMINI_API_KEY` in Vercel Project Settings → Environment Variables to enable Gemini 2.5 Flash receipt scanning over HTTPS.

---

## Run Tests

```bash
python -m unittest discover -s tests -v
```
