"""SplitSnap web server — mobile-first collaborative bill splitting & UPI settlement."""

from __future__ import annotations

import base64
import json
import os
import queue
import threading
from typing import Any

from dotenv import load_dotenv
from flask import Flask, Response, jsonify, render_template, request, send_from_directory, stream_with_context
from flask_cors import CORS

load_dotenv()

from local_ocr import get_rapid_ocr, has_local_ocr, run_local_ocr
from receipt_parser import (
    has_vision_api_configured,
    parse_receipt_text,
    parse_receipt_with_gemini_schema,
    parse_receipt_with_vision_ai,
)
from split_engine import expand_multi_qty_items
from storage import create_room_store

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
app = Flask(
    __name__,
    static_folder=os.path.join(BASE_DIR, "static"),
    template_folder=os.path.join(BASE_DIR, "templates"),
)
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0
CORS(app)
store = create_room_store()

SAMPLE_BILLS = [
    {
        "id": "cafe_lunch",
        "label": "Third Wave & Bites (4 friends)",
        "merchant_name": "Bistro & Brew",
        "raw_items": [
            {"name": "Paneer Tikka", "qty": 1, "price": 320.0},
            {"name": "Masala Dosa", "qty": 2, "price": 240.0},
            {"name": "Pesto Pasta", "qty": 1, "price": 390.0},
            {"name": "Cold Coffee", "qty": 2, "price": 360.0},
            {"name": "Loaded Fries", "qty": 1, "price": 220.0},
        ],
        "cgst": 38.25,
        "sgst": 38.25,
        "service_charge": 76.50,
        "other_tax": 0.0,
        "discount": 0.0,
    },
    {
        "id": "udupi_dinner",
        "label": "Spice Garden Dinner (Team Outing)",
        "merchant_name": "Spice Garden",
        "raw_items": [
            {"name": "Butter Naan", "qty": 4, "price": 240.0},
            {"name": "Dal Makhani", "qty": 1, "price": 290.0},
            {"name": "Kadai Paneer", "qty": 1, "price": 340.0},
            {"name": "Veg Biryani", "qty": 2, "price": 520.0},
            {"name": "Fresh Lime Soda", "qty": 3, "price": 270.0},
        ],
        "cgst": 41.50,
        "sgst": 41.50,
        "service_charge": 0.0,
        "other_tax": 0.0,
        "discount": 100.0,
    },
]


@app.route("/favicon.ico")
def favicon() -> Response:
    assert app.static_folder is not None
    return send_from_directory(app.static_folder, "favicon.ico", mimetype="image/x-icon")


@app.route("/")
@app.route("/room/<code>")
def index(code: str | None = None) -> str:
    vision_ai = has_vision_api_configured()
    return render_template(
        "index.html",
        initial_room_code=code or "",
        is_vercel=bool(os.environ.get("VERCEL")),
        vision_ai=vision_ai,
        server_ocr=vision_ai or has_local_ocr(),
    )


@app.route("/api/health", methods=["GET"])
def health() -> Response:
    is_vercel = bool(os.environ.get("VERCEL"))
    vision_ai = has_vision_api_configured()
    return jsonify(
        {
            "ok": True,
            "vision_ai": vision_ai,
            "server_ocr": vision_ai or has_local_ocr(),
            "storage_mode": store.storage_mode,
            "realtime_mode": "poll" if is_vercel else "sse",
        }
    )


@app.route("/api/sample-bills", methods=["GET"])
def sample_bills() -> Response:
    formatted = []
    for bill in SAMPLE_BILLS:
        formatted.append(
            {
                "id": bill["id"],
                "label": bill["label"],
                "merchant_name": bill["merchant_name"],
                "items": expand_multi_qty_items(bill["raw_items"]),
                "cgst": bill["cgst"],
                "sgst": bill["sgst"],
                "service_charge": bill["service_charge"],
                "other_tax": bill["other_tax"],
                "discount": bill["discount"],
            }
        )
    return jsonify({"samples": formatted})


@app.route("/api/parse-receipt", methods=["POST"])
def parse_receipt_endpoint() -> tuple[Response, int] | Response:
    """Primary receipt parser endpoint using Gemini 4 Hydrogen with Pydantic response_schema."""
    image_bytes: bytes | None = None
    mime_type = "image/jpeg"

    if "file" in request.files or "image" in request.files:
        uploaded = request.files.get("file") or request.files.get("image")
        if uploaded:
            image_bytes = uploaded.read()
            mime_type = uploaded.mimetype or "image/jpeg"
    else:
        data: dict[str, Any] = request.get_json(silent=True) or {}
        image_data = str(data.get("image") or "")
        if image_data:
            if image_data.startswith("data:") and ";base64," in image_data:
                header, b64_payload = image_data.split(";base64,", 1)
                mime_type = header.replace("data:", "").strip() or "image/jpeg"
            else:
                b64_payload = image_data
            try:
                image_bytes = base64.b64decode(b64_payload)
            except Exception:
                image_bytes = None

    if not image_bytes:
        return jsonify({"error": "No receipt image provided."}), 400

    ocr_hint = ""
    if os.environ.get("GEMINI_API_KEY", "").strip() and has_local_ocr():
        try:
            local_res = run_local_ocr(base64.b64encode(image_bytes).decode(), mime_type=mime_type)
            if local_res:
                _, ocr_hint = local_res
        except Exception:
            ocr_hint = ""

    try:
        if ocr_hint:
            parsed_receipt = parse_receipt_with_gemini_schema(
                image_bytes, mime_type=mime_type, ocr_hint=ocr_hint
            )
        else:
            parsed_receipt = parse_receipt_with_gemini_schema(image_bytes, mime_type=mime_type)
        print(f"[PARSE_RECEIPT] gemini items={len(parsed_receipt.items)} total={parsed_receipt.grand_total}", flush=True)
        return jsonify(parsed_receipt.model_dump()), 200
    except Exception as exc:
        print(f"[PARSE_RECEIPT] failed: {exc}", flush=True)
        return jsonify({"error": f"Gemini receipt parsing failed: {exc}"}), 503


@app.route("/api/ocr/parse-image", methods=["POST"])
def ocr_parse_image() -> tuple[Response, int] | Response:
    data: dict[str, Any] = request.get_json(silent=True) or {}
    image_data = str(data.get("image") or "")
    if not image_data:
        return jsonify({"error": "No image provided."}), 400

    mime_type = "image/jpeg"
    if image_data.startswith("data:") and ";base64," in image_data:
        header, b64_payload = image_data.split(";base64,", 1)
        mime_type = header.replace("data:", "").strip() or "image/jpeg"
    else:
        b64_payload = image_data

    if not data.get("skip_vision") and has_vision_api_configured():
        result = parse_receipt_with_vision_ai(b64_payload, mime_type=mime_type)
        if result and result.get("items"):
            return jsonify({"mode": "vision_ai", "parsed": result})

    local_res = run_local_ocr(b64_payload, mime_type=mime_type)
    if local_res:
        engine_name, ocr_text = local_res
        parsed = parse_receipt_text(ocr_text)
        print(f"[{engine_name.upper()}] lines={len(ocr_text.splitlines())} items_found={len(parsed['items'])}", flush=True)
        for line in ocr_text.splitlines()[:45]:
            if line.strip():
                print(f"[{engine_name.upper()}_RAW] {line}", flush=True)
        if parsed.get("items"):
            return jsonify({"mode": "server_ocr", "engine": engine_name, "parsed": parsed, "rawText": ocr_text})

    return jsonify({"mode": "client_ocr"})


@app.route("/api/ocr/parse-text", methods=["POST"])
def ocr_parse_text() -> tuple[Response, int] | Response:
    data: dict[str, Any] = request.get_json(silent=True) or {}
    raw_text = str(data.get("text") or "")
    if not raw_text.strip():
        return jsonify({"error": "OCR text was empty."}), 400
    parsed = parse_receipt_text(raw_text)
    if not os.environ.get("VERCEL"):
        print(f"[OCR] lines={len(raw_text.splitlines())} items_found={len(parsed['items'])}", flush=True)
        for line in raw_text.splitlines()[:40]:
            if line.strip():
                print(f"[OCR_RAW] {line}", flush=True)
    return jsonify({"parsed": parsed})


@app.route("/api/rooms", methods=["POST"])
def create_room() -> tuple[Response, int]:
    data: dict[str, Any] = request.get_json(silent=True) or {}
    try:
        summary, host_member_id = store.create_room(data)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"room": summary, "host_member_id": host_member_id}), 201


@app.route("/api/rooms/<code>", methods=["GET"])
def get_room(code: str) -> tuple[Response, int] | Response:
    clean_code = (code or "").strip()
    summary = store.get_room(clean_code)
    if not summary:
        return jsonify({"error": "Room not found. Check the 4-digit code."}), 404
    client_v = request.args.get("v")
    if client_v is not None and str(summary.get("version")) == str(client_v):
        return jsonify({"unchanged": True, "version": summary["version"]})
    return jsonify({"room": summary})


@app.route("/api/rooms/<code>", methods=["PATCH"])
def patch_room(code: str) -> tuple[Response, int] | Response:
    clean_code = (code or "").strip()
    data: dict[str, Any] = request.get_json(silent=True) or {}
    try:
        summary = store.update_room_settings(clean_code, data)
    except KeyError as exc:
        return jsonify({"error": str(exc)}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"room": summary})


@app.route("/api/rooms/<code>/join", methods=["POST"])
def join_room(code: str) -> tuple[Response, int] | Response:
    clean_code = (code or "").strip()
    data: dict[str, Any] = request.get_json(silent=True) or {}
    try:
        summary, member = store.join_room(clean_code, str(data.get("name") or ""))
    except KeyError as exc:
        return jsonify({"error": str(exc)}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"room": summary, "member": member}), 201


@app.route("/api/rooms/<code>/claim", methods=["POST"])
def claim_item(code: str) -> tuple[Response, int] | Response:
    clean_code = (code or "").strip()
    data: dict[str, Any] = request.get_json(silent=True) or {}
    item_id = str(data.get("item_id") or "")
    member_id = str(data.get("member_id") or "")
    action = str(data.get("action") or "toggle")
    units = data.get("units")
    split_among = data.get("split_among")
    try:
        summary = store.toggle_claim(
            clean_code,
            item_id=item_id,
            member_id=member_id,
            action=action,
            units=units,
            split_among=split_among,
        )
    except KeyError as exc:
        return jsonify({"error": str(exc)}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"room": summary})


@app.route("/api/rooms/<code>/pay", methods=["POST"])
def update_payment(code: str) -> tuple[Response, int] | Response:
    clean_code = (code or "").strip()
    data: dict[str, Any] = request.get_json(silent=True) or {}
    member_id = str(data.get("member_id") or "")
    status = str(data.get("status") or "")
    try:
        summary = store.update_payment_status(clean_code, member_id=member_id, status=status)
    except KeyError as exc:
        return jsonify({"error": str(exc)}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"room": summary})


@app.route("/api/rooms/<code>/events", methods=["GET"])
def room_events(code: str) -> Response | tuple[Response, int]:
    clean_code = (code or "").strip()
    initial = store.get_room(clean_code)
    if not initial:
        return jsonify({"error": "Room not found."}), 404

    if os.environ.get("VERCEL"):
        return Response(f"data: {json.dumps(initial)}\n\n", mimetype="text/event-stream")

    q = store.subscribe(clean_code)

    @stream_with_context
    def generate():
        try:
            yield f"data: {json.dumps(initial)}\n\n"
            while True:
                try:
                    msg = q.get(timeout=18)
                    yield f"data: {msg}\n\n"
                except queue.Empty:
                    yield ": keepalive\n\n"
        finally:
            store.unsubscribe(clean_code, q)

    headers = {
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
        "Connection": "keep-alive",
    }
    return Response(generate(), mimetype="text/event-stream", headers=headers)


if __name__ == "__main__":
    if not os.environ.get("VERCEL"):
        threading.Thread(target=get_rapid_ocr, daemon=True).start()
    port = int(os.environ.get("PORT", "5000"))
    app.run(host="0.0.0.0", port=port, debug=False, threaded=True)
