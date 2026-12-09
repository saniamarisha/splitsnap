/**
 * Pure-JS ISO/IEC 18004 QR Code SVG Generator (Byte mode, ECC Level M, Versions 1..12).
 * Renders crisp scannable SVG QR codes for Room Join links and NPCI UPI deep links
 * without relying on external image APIs.
 */
(function (global) {
  "use strict";

  // Version tables for ECC Level M: [totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data]
  var VERSION_TABLE_M = {
    1:  [26,  10, 1, 16, 0, 0],
    2:  [44,  16, 1, 28, 0, 0],
    3:  [70,  26, 1, 44, 0, 0],
    4:  [100, 18, 2, 32, 0, 0],
    5:  [134, 24, 2, 43, 0, 0],
    6:  [172, 16, 4, 27, 0, 0],
    7:  [196, 18, 4, 31, 0, 0],
    8:  [242, 22, 2, 38, 2, 39],
    9:  [292, 22, 3, 36, 2, 37],
    10: [346, 26, 4, 43, 1, 44],
    11: [404, 30, 1, 50, 4, 51],
    12: [466, 22, 6, 36, 2, 37]
  };

  var ALIGN_POS = {
    1: [],
    2: [6, 18],
    3: [6, 22],
    4: [6, 26],
    5: [6, 30],
    6: [6, 34],
    7: [6, 22, 38],
    8: [6, 24, 42],
    9: [6, 26, 46],
    10: [6, 28, 50],
    11: [6, 30, 54],
    12: [6, 32, 58]
  };

  // Format bits for ECC Level M (00) + mask 0..7, pre-encoded with BCH(15,5) + XOR 0x5412
  var FORMAT_INFO_M = [
    0x5412, 0x5125, 0x5e7c, 0x5b4b,
    0x45f9, 0x40ce, 0x4f97, 0x4aa0
  ];

  // Version info 18-bit Golay codes for versions 7..12
  var VERSION_INFO = {
    7:  0x07c94,
    8:  0x085bc,
    9:  0x09a99,
    10: 0x0a4d3,
    11: 0x0bbf6,
    12: 0x0c762
  };

  // Galois Field GF(256) with primitive polynomial 0x11d
  var GF_EXP = new Array(512);
  var GF_LOG = new Array(256);
  (function initGF() {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) {
      GF_EXP[j] = GF_EXP[j - 255];
    }
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    var poly = [1];
    for (var i = 0; i < degree; i++) {
      var next = new Array(poly.length + 1).fill(0);
      var factor = GF_EXP[i];
      for (var j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecCount) {
    var gen = rsGeneratorPoly(ecCount);
    var res = data.slice();
    for (var i = 0; i < ecCount; i++) res.push(0);
    for (var k = 0; k < data.length; k++) {
      var coef = res[k];
      if (coef !== 0) {
        for (var j = 0; j < gen.length; j++) {
          res[k + j] ^= gfMul(gen[j], coef);
        }
      }
    }
    return res.slice(data.length);
  }

  function toUtf8Bytes(str) {
    if (typeof TextEncoder !== "undefined") {
      return Array.from(new TextEncoder().encode(str));
    }
    var out = [];
    for (var i = 0; i < str.length; i++) {
      out.push(str.charCodeAt(i) & 0xff);
    }
    return out;
  }

  function pickVersion(byteLen) {
    for (var v = 1; v <= 12; v++) {
      var info = VERSION_TABLE_M[v];
      var dataCodewords = info[2] * info[3] + info[4] * info[5];
      var headerBits = 4 + (v >= 10 ? 16 : 8);
      var capacityBytes = Math.floor((dataCodewords * 8 - headerBits) / 8);
      if (byteLen <= capacityBytes) return v;
    }
    throw new Error("QR payload too long");
  }

  function buildCodewords(bytes, version) {
    var info = VERSION_TABLE_M[version];
    var ecPerBlock = info[1];
    var g1Blocks = info[2], g1Data = info[3];
    var g2Blocks = info[4], g2Data = info[5];
    var totalDataCodewords = g1Blocks * g1Data + g2Blocks * g2Data;

    var bits = [];
    function pushBits(val, len) {
      for (var i = len - 1; i >= 0; i--) {
        bits.push((val >>> i) & 1);
      }
    }

    // Mode indicator: Byte = 0100
    pushBits(0x4, 4);
    // Character count indicator (8 bits for v1..9, 16 bits for v10+)
    pushBits(bytes.length, version >= 10 ? 16 : 8);
    for (var i = 0; i < bytes.length; i++) {
      pushBits(bytes[i], 8);
    }

    var maxBits = totalDataCodewords * 8;
    var terminator = Math.min(4, maxBits - bits.length);
    for (var t = 0; t < terminator; t++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    var codewords = [];
    for (var b = 0; b < bits.length; b += 8) {
      var byteVal = 0;
      for (var k = 0; k < 8; k++) {
        byteVal = (byteVal << 1) | bits[b + k];
      }
      codewords.push(byteVal);
    }

    var pads = [0xec, 0x11];
    var padIdx = 0;
    while (codewords.length < totalDataCodewords) {
      codewords.push(pads[padIdx % 2]);
      padIdx++;
    }

    // Split into blocks & compute EC
    var dataBlocks = [];
    var ecBlocks = [];
    var offset = 0;
    for (var b1 = 0; b1 < g1Blocks; b1++) {
      var blk1 = codewords.slice(offset, offset + g1Data);
      offset += g1Data;
      dataBlocks.push(blk1);
      ecBlocks.push(rsEncode(blk1, ecPerBlock));
    }
    for (var b2 = 0; b2 < g2Blocks; b2++) {
      var blk2 = codewords.slice(offset, offset + g2Data);
      offset += g2Data;
      dataBlocks.push(blk2);
      ecBlocks.push(rsEncode(blk2, ecPerBlock));
    }

    var interleaved = [];
    var maxDataLen = Math.max(g1Data, g2Data);
    for (var c = 0; c < maxDataLen; c++) {
      for (var blkIdx = 0; blkIdx < dataBlocks.length; blkIdx++) {
        if (c < dataBlocks[blkIdx].length) interleaved.push(dataBlocks[blkIdx][c]);
      }
    }
    for (var e = 0; e < ecPerBlock; e++) {
      for (var eb = 0; eb < ecBlocks.length; eb++) {
        interleaved.push(ecBlocks[eb][e]);
      }
    }
    return interleaved;
  }

  function createMatrix(version, codewords) {
    var size = version * 4 + 17;
    var modules = Array.from({ length: size }, function () {
      return new Array(size).fill(null);
    });
    var isFunc = Array.from({ length: size }, function () {
      return new Array(size).fill(false);
    });

    function setFunc(r, c, dark) {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      modules[r][c] = dark ? 1 : 0;
      isFunc[r][c] = true;
    }

    function drawFinder(top, left) {
      for (var r = -1; r <= 7; r++) {
        for (var c = -1; c <= 7; c++) {
          var rr = top + r;
          var cc = left + c;
          if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
          var dark =
            r >= 0 && r <= 6 && c >= 0 && c <= 6 &&
            (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
          setFunc(rr, cc, dark);
        }
      }
    }

    function drawAlignment(cr, cc) {
      for (var r = -2; r <= 2; r++) {
        for (var c = -2; c <= 2; c++) {
          var dark = Math.abs(r) === 2 || Math.abs(c) === 2 || (r === 0 && c === 0);
          setFunc(cr + r, cc + c, dark);
        }
      }
    }

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Alignment patterns
    var pos = ALIGN_POS[version] || [];
    for (var i = 0; i < pos.length; i++) {
      for (var j = 0; j < pos.length; j++) {
        var r = pos[i], c = pos[j];
        if (isFunc[r][c]) continue;
        drawAlignment(r, c);
      }
    }

    // Timing patterns
    for (var k = 8; k < size - 8; k++) {
      if (!isFunc[6][k]) setFunc(6, k, k % 2 === 0);
      if (!isFunc[k][6]) setFunc(k, 6, k % 2 === 0);
    }

    // Dark module
    setFunc(size - 8, 8, true);

    // Reserve format areas
    for (var f = 0; f < 9; f++) {
      if (f !== 6) {
        setFunc(8, f, false);
        setFunc(f, 8, false);
      }
    }
    for (var f2 = 0; f2 < 8; f2++) {
      setFunc(8, size - 1 - f2, false);
      setFunc(size - 1 - f2, 8, false);
    }

    // Reserve version info if v >= 7
    if (version >= 7) {
      var vbits = VERSION_INFO[version];
      for (var vi = 0; vi < 18; vi++) {
        var bit = ((vbits >>> vi) & 1) === 1;
        var a = Math.floor(vi / 3);
        var b = (vi % 3) + size - 11;
        setFunc(a, b, bit);
        setFunc(b, a, bit);
      }
    }

    // Place data bits
    var bitIdx = 0;
    var totalBits = codewords.length * 8;
    var upward = true;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var step = 0; step < size; step++) {
        var row = upward ? size - 1 - step : step;
        for (var dx = 0; dx < 2; dx++) {
          var col = right - dx;
          if (!isFunc[row][col]) {
            var darkBit = false;
            if (bitIdx < totalBits) {
              var cw = codewords[bitIdx >>> 3];
              darkBit = ((cw >>> (7 - (bitIdx & 7))) & 1) === 1;
              bitIdx++;
            }
            modules[row][col] = darkBit ? 1 : 0;
          }
        }
      }
      upward = !upward;
    }

    // Evaluate all 8 masks and pick lowest penalty
    var bestMask = 0;
    var bestPenalty = Infinity;
    var bestGrid = null;

    for (var mask = 0; mask < 8; mask++) {
      var grid = modules.map(function (rowArr, rIdx) {
        return rowArr.map(function (val, cIdx) {
          if (isFunc[rIdx][cIdx]) return val;
          return applyMask(mask, rIdx, cIdx) ? val ^ 1 : val;
        });
      });
      writeFormat(grid, size, FORMAT_INFO_M[mask]);
      var pen = scorePenalty(grid, size);
      if (pen < bestPenalty) {
        bestPenalty = pen;
        bestMask = mask;
        bestGrid = grid;
      }
    }

    return { size: size, grid: bestGrid, mask: bestMask };
  }

  function applyMask(mask, r, c) {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  }

  function writeFormat(grid, size, fmt) {
    for (var b = 0; b <= 5; b++) {
      var bit = (fmt >>> b) & 1;
      grid[b][8] = bit;
      grid[8][size - 1 - b] = bit;
    }
    grid[7][8] = (fmt >>> 6) & 1;
    grid[8][size - 7] = (fmt >>> 6) & 1;
    grid[8][8] = (fmt >>> 7) & 1;
    grid[8][size - 8] = (fmt >>> 7) & 1;
    grid[8][7] = (fmt >>> 8) & 1;
    grid[size - 7][8] = (fmt >>> 8) & 1;
    for (var b2 = 9; b2 <= 14; b2++) {
      var bit2 = (fmt >>> b2) & 1;
      grid[8][14 - b2] = bit2;
      grid[size - 15 + b2][8] = bit2;
    }
  }

  function scorePenalty(grid, size) {
    var penalty = 0;
    // Rule 1: runs of 5+ same color
    for (var r = 0; r < size; r++) {
      var runR = 1, runC = 1;
      for (var c = 1; c < size; c++) {
        if (grid[r][c] === grid[r][c - 1]) {
          runR++;
          if (runR === 5) penalty += 3;
          else if (runR > 5) penalty += 1;
        } else {
          runR = 1;
        }
        if (grid[c][r] === grid[c - 1][r]) {
          runC++;
          if (runC === 5) penalty += 3;
          else if (runC > 5) penalty += 1;
        } else {
          runC = 1;
        }
      }
    }
    // Rule 2: 2x2 blocks
    for (var r2 = 0; r2 < size - 1; r2++) {
      for (var c2 = 0; c2 < size - 1; c2++) {
        var v = grid[r2][c2];
        if (v === grid[r2][c2 + 1] && v === grid[r2 + 1][c2] && v === grid[r2 + 1][c2 + 1]) {
          penalty += 3;
        }
      }
    }
    return penalty;
  }

  function toSvg(text, opts) {
    var options = opts || {};
    var margin = typeof options.margin === "number" ? options.margin : 4;
    var fg = options.fg || "#171717";
    var bg = options.bg || "#FFFFFF";

    var bytes = toUtf8Bytes(String(text || ""));
    var version = pickVersion(bytes.length);
    var codewords = buildCodewords(bytes, version);
    var res = createMatrix(version, codewords);
    var size = res.size;
    var total = size + margin * 2;

    var paths = [];
    for (var r = 0; r < size; r++) {
      for (var c = 0; c < size; c++) {
        if (res.grid[r][c] === 1) {
          paths.push("M" + (c + margin) + "," + (r + margin) + "h1v1h-1z");
        }
      }
    }

    return (
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' +
      total + " " + total +
      '" shape-rendering="crispEdges" role="img" aria-label="QR Code">' +
      '<rect width="' + total + '" height="' + total + '" fill="' + bg + '"/>' +
      '<path d="' + paths.join("") + '" fill="' + fg + '"/>' +
      "</svg>"
    );
  }

  global.SplitSnapQR = {
    toSvg: toSvg
  };
})(window);
