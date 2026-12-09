"""Local high-accuracy receipt OCR using RapidOCR (PaddleOCR ONNX) with skew-corrected row grouping."""

from __future__ import annotations

import base64
import io
import math
import statistics
import subprocess
import tempfile
import os
from typing import Any

_RAPID_ENGINE: Any = None
_RAPID_CHECKED = False


def get_rapid_ocr() -> Any:
    """Lazily initialize RapidOCR if installed locally."""
    global _RAPID_ENGINE, _RAPID_CHECKED
    if _RAPID_CHECKED:
        return _RAPID_ENGINE
    _RAPID_CHECKED = True
    try:
        from rapidocr_onnxruntime import RapidOCR  # type: ignore

        _RAPID_ENGINE = RapidOCR()
    except Exception:
        _RAPID_ENGINE = None
    return _RAPID_ENGINE


def has_local_ocr() -> bool:
    """True when RapidOCR or Windows WinRT OCR is available locally."""
    if os.environ.get("VERCEL"):
        return False
    if get_rapid_ocr() is not None:
        return True
    import sys

    base_dir = os.path.dirname(os.path.abspath(__file__))
    return sys.platform == "win32" and os.path.exists(os.path.join(base_dir, "win_ocr.ps1"))


def _boxes_to_skew_corrected_lines(detections: list[Any]) -> str:
    """
    Convert RapidOCR detections [[box, text, score], ...] into skew-corrected
    horizontal receipt lines so left item names align cleanly with right prices.
    """
    items: list[dict[str, float | str]] = []
    slopes: list[float] = []

    for det in detections:
        if not det or len(det) < 2:
            continue
        box, text = det[0], str(det[1]).strip()
        if not text or not box or len(box) < 4:
            continue

        xs = [float(p[0]) for p in box]
        ys = [float(p[1]) for p in box]
        x_min, x_max = min(xs), max(xs)
        y_min, y_max = min(ys), max(ys)
        cx = (x_min + x_max) / 2.0
        cy = (y_min + y_max) / 2.0
        h = max(8.0, y_max - y_min)
        w = max(1.0, x_max - x_min)

        # Estimate horizontal text slope from wider boxes (dish names)
        if w > h * 2.5:
            dx = float(box[1][0]) - float(box[0][0])
            dy = float(box[1][1]) - float(box[0][1])
            if abs(dx) > 20 and abs(dy / dx) < 0.35:
                slopes.append(dy / dx)

        items.append({"text": text, "cx": cx, "x_min": x_min, "x_max": x_max, "cy": cy, "h": h})

    if not items:
        return ""

    slope = statistics.median(slopes) if slopes else 0.0
    median_h = statistics.median([float(it["h"]) for it in items])

    for it in items:
        it["y_corr"] = float(it["cy"]) - slope * float(it["cx"])

    items.sort(key=lambda it: (float(it["y_corr"]), float(it["x_min"])))

    rows: list[list[dict[str, float | str]]] = []
    current_row: list[dict[str, float | str]] = [items[0]]
    row_y = float(items[0]["y_corr"])

    for it in items[1:]:
        tol = max(10.0, median_h * 0.62)
        if abs(float(it["y_corr"]) - row_y) <= tol:
            current_row.append(it)
            row_y = sum(float(r["y_corr"]) for r in current_row) / len(current_row)
        else:
            current_row.sort(key=lambda r: float(r["x_min"]))
            rows.append(current_row)
            current_row = [it]
            row_y = float(it["y_corr"])

    if current_row:
        current_row.sort(key=lambda r: float(r["x_min"]))
        rows.append(current_row)

    lines: list[str] = []
    for row in rows:
        lines.append("  ".join(str(cell["text"]) for cell in row))
    return "\n".join(lines)


def run_local_ocr(image_b64: str, mime_type: str = "image/jpeg") -> tuple[str, str] | None:
    """
    Run best available local OCR engine on base64 image.
    Returns (engine_name, extracted_text) or None.
    """
    try:
        raw_bytes = base64.b64decode(image_b64)
    except Exception:
        return None

    # 1. Prefer RapidOCR (PaddleOCR ONNX) for thermal/dot-matrix receipts
    engine = get_rapid_ocr()
    if engine is not None:
        try:
            from PIL import Image, ImageOps  # type: ignore

            img = Image.open(io.BytesIO(raw_bytes))
            img = ImageOps.exif_transpose(img).convert("RGB")
            # Upscale narrow images so thermal characters are crisp
            if img.width < 1200:
                scale = min(2.2, 1400.0 / max(1, img.width))
                img = img.resize(
                    (int(img.width * scale), int(img.height * scale)),
                    Image.Resampling.LANCZOS,
                )
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            result, _ = engine(buf.getvalue())
            if result:
                text = _boxes_to_skew_corrected_lines(result)
                if text.strip():
                    return ("rapidocr", text)
        except Exception:
            pass

    # 2. Fallback to Windows built-in WinRT OCR
    import sys

    base_dir = os.path.dirname(os.path.abspath(__file__))
    ps_script = os.path.join(base_dir, "win_ocr.ps1")
    if sys.platform == "win32" and os.path.exists(ps_script):
        ext = ".png" if "png" in (mime_type or "").lower() else ".jpg"
        tmp_path = ""
        try:
            with tempfile.NamedTemporaryFile(delete=False, suffix=ext) as tf:
                tf.write(raw_bytes)
                tmp_path = tf.name
            proc = subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    ps_script,
                    "-ImagePath",
                    tmp_path,
                ],
                capture_output=True,
                text=True,
                timeout=15,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                return ("win_ocr", proc.stdout.strip())
        except Exception:
            pass
        finally:
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    return None
