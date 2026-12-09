/**
 * In-browser Camera Viewfinder + Canvas Receipt Preprocessor + Tesseract.js OCR Fallback
 */
(function (global) {
  "use strict";

  var activeStream = null;
  var currentFacing = "environment";

  function stopCamera() {
    if (activeStream) {
      activeStream.getTracks().forEach(function (track) {
        try {
          track.stop();
        } catch (_) {}
      });
      activeStream = null;
    }
  }

  function canUseLiveCamera() {
    return Boolean(
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === "function"
    );
  }

  async function startCamera(videoEl, facing) {
    stopCamera();
    currentFacing = facing || currentFacing || "environment";
    if (!canUseLiveCamera()) {
      throw new Error("Live camera preview requires HTTPS or localhost.");
    }
    var constraints = {
      video: {
        facingMode: { ideal: currentFacing },
        width: { ideal: 1920 },
        height: { ideal: 1080 }
      },
      audio: false
    };
    activeStream = await navigator.mediaDevices.getUserMedia(constraints);
    videoEl.srcObject = activeStream;
    await videoEl.play();
    return activeStream;
  }

  async function flipCamera(videoEl) {
    currentFacing = currentFacing === "environment" ? "user" : "environment";
    return startCamera(videoEl, currentFacing);
  }

  function captureFrameToDataUrl(videoEl) {
    var w = videoEl.videoWidth || 1280;
    var h = videoEl.videoHeight || 960;
    var canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext("2d");
    ctx.drawImage(videoEl, 0, 0, w, h);
    return canvas.toDataURL("image/jpeg", 0.92);
  }

  function readFileAsDataUrl(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve(reader.result);
      };
      reader.onerror = function () {
        reject(new Error("Could not read selected image file."));
      };
      reader.readAsDataURL(file);
    });
  }

  /**
   * Local adaptive background normalization (integral-image box mean) + white padding.
   * Removes uneven shadows, folds, and dark backgrounds around thermal receipts
   * while keeping smooth edges for Tesseract LSTM.
   */
  function preprocessForOcr(dataUrl) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () {
        var targetMaxW = 2400;
        var targetMinW = 1800;
        var scale = 1;
        if (img.width > targetMaxW) {
          scale = targetMaxW / img.width;
        } else if (img.width < targetMinW) {
          scale = Math.min(2.6, targetMinW / Math.max(1, img.width));
        }
        var w = Math.max(1, Math.round(img.width * scale));
        var h = Math.max(1, Math.round(img.height * scale));
        var pad = 28;

        var canvas = document.createElement("canvas");
        canvas.width = w + pad * 2;
        canvas.height = h + pad * 2;
        var ctx = canvas.getContext("2d");
        ctx.fillStyle = "#FFFFFF";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(img, pad, pad, w, h);

        try {
          var cw = canvas.width;
          var ch = canvas.height;
          var imageData = ctx.getImageData(0, 0, cw, ch);
          var d = imageData.data;
          var totalPixels = cw * ch;
          var rawGray = new Uint8Array(totalPixels);

          for (var p0 = 0, i0 = 0; p0 < totalPixels; p0++, i0 += 4) {
            rawGray[p0] = Math.round(0.299 * d[i0] + 0.587 * d[i0 + 1] + 0.114 * d[i0 + 2]);
          }

          // Gentle 3x3 smoothing connects dot-matrix thermal printer dots into solid letters
          var gray = new Uint8Array(totalPixels);
          var stride = cw + 1;
          var integ = new Float64Array(stride * (ch + 1));

          for (var y = 0; y < ch; y++) {
            var rowSum = 0;
            var ym = Math.max(0, y - 1);
            var yp = Math.min(ch - 1, y + 1);
            for (var x = 0; x < cw; x++) {
              var xm = Math.max(0, x - 1);
              var xp = Math.min(cw - 1, x + 1);
              var p = y * cw + x;
              var lum = Math.round(
                (rawGray[ym * cw + xm] + 2 * rawGray[ym * cw + x] + rawGray[ym * cw + xp] +
                 2 * rawGray[y * cw + xm]  + 4 * rawGray[p]          + 2 * rawGray[y * cw + xp] +
                 rawGray[yp * cw + xm] + 2 * rawGray[yp * cw + x] + rawGray[yp * cw + xp]) / 16
              );
              gray[p] = lum;
              rowSum += lum;
              integ[(y + 1) * stride + (x + 1)] = integ[y * stride + (x + 1)] + rowSum;
            }
          }

          var radius = Math.max(18, Math.round(cw / 32));
          for (var y2 = 0; y2 < ch; y2++) {
            var yMin = Math.max(0, y2 - radius);
            var yMax = Math.min(ch - 1, y2 + radius);
            for (var x2 = 0; x2 < cw; x2++) {
              var xMin = Math.max(0, x2 - radius);
              var xMax = Math.min(cw - 1, x2 + radius);
              var area = (xMax - xMin + 1) * (yMax - yMin + 1);
              var boxSum =
                integ[(yMax + 1) * stride + (xMax + 1)] -
                integ[yMin * stride + (xMax + 1)] -
                integ[(yMax + 1) * stride + xMin] +
                integ[yMin * stride + xMin];
              var localMean = boxSum / area;
              var val = gray[y2 * cw + x2];

              // Smooth background-normalized grayscale: preserves tiny decimal dots (.) and curves
              // for Tesseract LSTM while removing shadows and dark table backgrounds.
              var norm = (val / Math.max(20, localMean)) * 245;
              var out;
              if (norm >= 228) {
                out = 255;
              } else {
                var t = Math.max(0, Math.min(1, norm / 228));
                out = Math.round(Math.pow(t, 1.55) * 255);
              }
              var idx4 = (y2 * cw + x2) * 4;
              d[idx4] = out;
              d[idx4 + 1] = out;
              d[idx4 + 2] = out;
            }
          }
          ctx.putImageData(imageData, 0, 0);
        } catch (_) {
          // Proceed with unadjusted canvas if pixel access fails
        }
        resolve(canvas.toDataURL("image/png"));
      };
      img.onerror = function () {
        reject(new Error("Failed to decode receipt image."));
      };
      img.src = dataUrl;
    });
  }

  function resizeForUpload(dataUrl, maxWidth, quality) {
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () {
        var scale = img.width > maxWidth ? maxWidth / img.width : 1;
        var w = Math.max(1, Math.round(img.width * scale));
        var h = Math.max(1, Math.round(img.height * scale));
        var canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL("image/jpeg", quality || 0.85));
      };
      img.onerror = function () {
        resolve(dataUrl);
      };
      img.src = dataUrl;
    });
  }

  function wordsToAlignedLines(data) {
    if (!data || !Array.isArray(data.words) || !data.words.length) {
      return (data && data.text) || "";
    }
    var words = data.words
      .filter(function (w) { return w && w.text && w.text.trim() && w.bbox; })
      .map(function (w) {
        var b = w.bbox;
        return {
          text: w.text.trim(),
          x0: b.x0,
          cy: (b.y0 + b.y1) / 2,
          h: Math.max(8, b.y1 - b.y0)
        };
      });
    if (!words.length) return (data && data.text) || "";
    words.sort(function (a, b) { return a.cy - b.cy || a.x0 - b.x0; });
    var rows = [];
    var cur = [words[0]];
    var curY = words[0].cy;
    var curH = words[0].h;
    for (var i = 1; i < words.length; i++) {
      var w = words[i];
      var tol = Math.max(8, Math.max(curH, w.h) * 0.58);
      if (Math.abs(w.cy - curY) <= tol) {
        cur.push(w);
        curY = (curY * (cur.length - 1) + w.cy) / cur.length;
        curH = (curH + w.h) / 2;
      } else {
        cur.sort(function (a, b) { return a.x0 - b.x0; });
        rows.push(cur.map(function (c) { return c.text; }).join(" "));
        cur = [w];
        curY = w.cy;
        curH = w.h;
      }
    }
    if (cur.length) {
      cur.sort(function (a, b) { return a.x0 - b.x0; });
      rows.push(cur.map(function (c) { return c.text; }).join(" "));
    }
    return rows.join("\n");
  }

  async function runTesseract(cleanDataUrl, report) {
    if (typeof global.Tesseract.createWorker === "function") {
      var worker = await global.Tesseract.createWorker("eng", 1, {
        logger: function (m) {
          if (m && m.status === "recognizing text" && typeof m.progress === "number") {
            report("Reading bill lines (" + Math.round(m.progress * 100) + "%)…");
          }
        }
      });
      try {
        // PSM 4 (SINGLE_COLUMN) preserves variable-font receipt rows and right-aligned amounts
        await worker.setParameters({
          tessedit_pageseg_mode: "4",
          preserve_interword_spaces: "1",
          user_defined_dpi: "300"
        });
        var res = await worker.recognize(cleanDataUrl);
        return wordsToAlignedLines(res && res.data);
      } finally {
        try {
          await worker.terminate();
        } catch (_) {}
      }
    }

    var fallbackRes = await global.Tesseract.recognize(cleanDataUrl, "eng", {
      logger: function (m) {
        if (m && m.status === "recognizing text" && typeof m.progress === "number") {
          report("Reading bill lines (" + Math.round(m.progress * 100) + "%)…");
        }
      }
    });
    return wordsToAlignedLines(fallbackRes && fallbackRes.data);
  }

  async function runTesseractFallback(dataUrl, report) {
    if (!global.Tesseract) {
      throw new Error("OCR engine is still loading or offline. You can add items manually below.");
    }

    report("Enhancing receipt contrast…");
    var cleanDataUrl = await preprocessForOcr(dataUrl);

    report("Reading bill lines (0%)…");
    var text = await runTesseract(cleanDataUrl, report);
    if (!text.trim()) {
      throw new Error("No readable text found on photo. Try a sharper photo or add items manually.");
    }

    report("Structuring items & taxes…");
    var parseResp = await fetch("/api/ocr/parse-text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: text })
    });
    var parseJson = await parseResp.json();
    if (!parseResp.ok) {
      throw new Error(parseJson.error || "Could not parse extracted text.");
    }

    return {
      source: "tesseract",
      rawText: text,
      parsed: parseJson.parsed
    };
  }

  function normalizeGeminiReceipt(parsedReceipt) {
    var items = [];
    (parsedReceipt.items || []).forEach(function (it) {
      var name = String(it.clean_name || it.raw_name || "").trim();
      var qty = Math.max(1, parseInt(it.quantity, 10) || 1);
      var total = Number(it.total_price || 0);
      var unit = Number(it.unit_price || 0);
      if (!name) return;

      var linePrice = total > 0 ? total : Math.round(unit * qty * 100) / 100;
      items.push({ name: name, qty: 1, price: linePrice });
    });

    return {
      merchant_name: "",
      items: items,
      cgst: Number(parsedReceipt.cgst || 0),
      sgst: Number(parsedReceipt.sgst || 0),
      service_charge: Number(parsedReceipt.service_charge || 0),
      other_tax: 0,
      discount: Number(parsedReceipt.discount || 0)
    };
  }

  async function extractReceipt(dataUrl, onProgress) {
    var report = onProgress || function () {};
    var fallbackReason = "";

    // Step 1: Call Gemini 4 Hydrogen primary endpoint first
    try {
      var compressedUrl = await resizeForUpload(dataUrl, 2400, 0.94);
      var resp = await fetch("/api/parse-receipt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image: compressedUrl })
      });
      if (resp.ok) {
        var data = await resp.json();
        if (data && Array.isArray(data.items) && data.items.length > 0) {
          return {
            source: "gemini",
            rawText: "",
            parsed: normalizeGeminiReceipt(data)
          };
        }
        fallbackReason = "No items detected by AI parser.";
      } else {
        try {
          var errData = await resp.json();
          fallbackReason = (errData && errData.error) || ("HTTP " + resp.status);
        } catch (_) {
          fallbackReason = "HTTP " + resp.status;
        }
      }
    } catch (err) {
      fallbackReason = (err && err.message) || "Network error";
    }

    // Step 2: Try server-side local OCR (RapidOCR / Windows OCR) before Tesseract.js
    try {
      var srvResp = await fetch("/api/ocr/parse-image", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image: compressedUrl || dataUrl, skip_vision: true })
      });
      if (srvResp.ok) {
        var srvData = await srvResp.json();
        if (srvData && srvData.mode === "server_ocr" && srvData.parsed && Array.isArray(srvData.parsed.items) && srvData.parsed.items.length > 0) {
          return {
            source: "server_ocr",
            engine: srvData.engine || "rapidocr",
            rawText: srvData.rawText || "",
            parsed: srvData.parsed,
            fallbackReason: fallbackReason
          };
        }
      }
    } catch (_) {
      // Fall through to client-side Tesseract.js
    }

    // Step 3: Fallback to client-side Tesseract.js OCR
    var tesseractRes = await runTesseractFallback(dataUrl, report);
    tesseractRes.fallbackReason = fallbackReason;
    return tesseractRes;
  }

  global.SplitSnapOCR = {
    canUseLiveCamera: canUseLiveCamera,
    startCamera: startCamera,
    stopCamera: stopCamera,
    flipCamera: flipCamera,
    captureFrameToDataUrl: captureFrameToDataUrl,
    readFileAsDataUrl: readFileAsDataUrl,
    extractReceipt: extractReceipt
  };
})(window);
