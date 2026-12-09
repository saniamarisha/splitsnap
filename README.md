# SplitSnap — Collaborative Group Bill Splitter

Mobile-first web application where one person pays the restaurant bill, scans or uploads the receipt, shares a 4-digit room code / QR code, and friends tick their items (including custom `÷ N` splits on single-quantity dishes) to pay their exact share via UPI or cash.

## Run Locally

```bash
python app.py
```

Open **http://localhost:5000** in your browser.

## Deploy on Vercel

This repository is preconfigured for **Vercel** via [`vercel.json`](vercel.json), [`api/index.py`](api/index.py), and [`requirements.txt`](requirements.txt).

1. **Deploy**: Push to GitHub and import the repository in Vercel (or run `vercel` CLI from this folder).
2. **Enable Shared Live Rooms across Phones (Recommended)**:
   Because Vercel Serverless Functions run in stateless instances, attach a free **Upstash Redis** (or **Vercel KV**) store in your Vercel project (**Storage → Marketplace → Upstash Redis**) so every phone shares the same live room state.
   Vercel will automatically inject `KV_REST_API_URL` & `KV_REST_API_TOKEN` (or `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN`), and `SplitSnap` uses it automatically with zero extra setup.
   *(Without Redis configured, Vercel falls back to `/tmp/splitsnap.db` on the current serverless instance.)*

3. **Optional Vision AI Upgrade**:
   By default, SplitSnap runs zero-config in-browser **Tesseract.js OCR**. To enable Multimodal Vision AI parsing on Vercel, add either environment variable in Vercel Project Settings:
   - `GEMINI_API_KEY`
   - `OPENAI_API_KEY`

## Run Tests

```bash
python -m unittest discover -s tests -v
```
