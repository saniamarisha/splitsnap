/**
 * SplitSnap Frontend Application
 * Minimal mobile-first SPA for collaborative bill splitting & UPI settlement.
 */
(function () {
  "use strict";

  var viewRoot = document.getElementById("viewRoot");
  var topbarRight = document.getElementById("topbarRight");
  var stickyBar = document.getElementById("stickyBar");
  var sheetOverlay = document.getElementById("sheetOverlay");
  var sheetCard = document.getElementById("sheetCard");
  var toastEl = document.getElementById("toast");
  var brandBtn = document.getElementById("brandBtn");

  var state = {
    screen: "home", // home | split-upi | split-capture | split-review | join | room
    hostDraft: {
      upiId: localStorage.getItem("splitsnap_upi") || "",
      hostName: localStorage.getItem("splitsnap_name") || "",
      participating: true,
      merchantName: "",
      items: [],
      cgst: 0,
      sgst: 0,
      service_charge: 0,
      other_tax: 0,
      discount: 0,
      tax_split_mode: "equal",
      photoDataUrl: "",
      rawOcrText: "",
      ocrSource: ""
    },
    cameraOpen: false,
    ocrBusy: false,
    ocrStatus: "",
    ocrError: "",
    joinCode: "",
    joinName: localStorage.getItem("splitsnap_name") || "",
    joinPreview: null,
    room: null,
    confirmedRoom: null,
    pendingClaims: [],
    claimQueueRunning: false,
    lastRenderedRoomKey: "",
    liveSyncCode: "",
    memberId: "",
    openSplitItemId: null,
    eventSource: null,
    pollTimer: null,
    visibilityHandler: null
  };

  var toastTimer = null;
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.classList.add("hidden");
    }, 2400);
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmt(num) {
    var n = Number(num || 0);
    if (!isFinite(n)) n = 0;
    return n.toFixed(2);
  }

  function inr(num) {
    return "₹" + fmt(num);
  }

  function getStoredMemberId(code) {
    return localStorage.getItem("splitsnap_member_" + code) || "";
  }

  function saveStoredMemberId(code, memberId) {
    localStorage.setItem("splitsnap_member_" + code, memberId);
  }

  function getRoomUrl(code) {
    return window.location.origin + "/room/" + code;
  }

  function copyText(text, label) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        function () {
          showToast((label || "Copied") + " copied");
        },
        function () {
          fallbackCopy(text, label);
        }
      );
    } else {
      fallbackCopy(text, label);
    }
  }

  function fallbackCopy(text, label) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      showToast((label || "Copied") + " copied");
    } catch (_) {
      showToast("Copy failed");
    }
    document.body.removeChild(ta);
  }

  function toPaise(val) {
    var n = Number(val || 0);
    if (!isFinite(n)) n = 0;
    return Math.round(n * 100);
  }

  function paiseToFloat(paise) {
    return Math.round(paise) / 100;
  }

  function allocateByWeights(totalPaise, weights) {
    var result = {};
    if (!weights || !weights.length) return result;
    var totalWeight = 0;
    for (var i = 0; i < weights.length; i++) {
      totalWeight += weights[i][1];
      result[weights[i][0]] = 0;
    }
    if (totalWeight <= 0) return result;

    var sign = totalPaise < 0 ? -1 : 1;
    var absTotal = Math.abs(totalPaise);
    var exactShares = [];
    var allocated = 0;

    for (var j = 0; j < weights.length; j++) {
      var key = weights[j][0];
      var weight = weights[j][1];
      if (weight <= 0) {
        exactShares.push({ key: key, floorVal: 0, remNum: 0, idx: j });
        continue;
      }
      var num = absTotal * weight;
      var floorVal = Math.floor(num / totalWeight);
      var remNum = num % totalWeight;
      exactShares.push({ key: key, floorVal: floorVal, remNum: remNum, idx: j });
      result[key] = floorVal;
      allocated += floorVal;
    }

    var leftover = absTotal - allocated;
    var ranked = exactShares.slice().sort(function (a, b) {
      if (b.remNum !== a.remNum) return b.remNum - a.remNum;
      return a.idx - b.idx;
    });
    for (var k = 0; k < leftover && k < ranked.length; k++) {
      result[ranked[k].key] += 1;
    }

    if (sign < 0) {
      for (var m = 0; m < weights.length; m++) {
        var wk = weights[m][0];
        if (result[wk]) result[wk] = -result[wk];
      }
    }
    return result;
  }

  function buildUpiAmountLink(existingLink, room, amountPaise) {
    if (amountPaise <= 0) return "";
    var amt = (amountPaise / 100).toFixed(2);
    if (existingLink) {
      return existingLink.replace(/([?&]am=)[^&]*/, "$1" + amt);
    }
    var cleanUpi = String(room.host_upi || "").trim();
    if (!cleanUpi) return "";
    var rawName = String(room.host_name || "Host").replace(/[^a-zA-Z0-9 ]/g, "").trim();
    var name = (rawName || "Host").slice(0, 35);
    var rawMerchant = String(room.merchant_name || "").replace(/[^a-zA-Z0-9 ]/g, "").trim();
    var noteBase = rawMerchant ? ("SplitSnap " + rawMerchant).trim() : "SplitSnap";
    var note = (noteBase + " Room " + (room.code || "")).slice(0, 45);
    return (
      "upi://pay?pa=" + encodeURIComponent(cleanUpi).replace(/%40/g, "@") +
      "&pn=" + encodeURIComponent(name) +
      "&am=" + amt +
      "&cu=INR" +
      "&tn=" + encodeURIComponent(note)
    );
  }

  function applyClaimMutation(room, payload) {
    var members = room.members || [];
    var items = room.items || [];
    if (!members.some(function (m) { return m.id === payload.member_id; })) return;
    var target = null;
    for (var i = 0; i < items.length; i++) {
      if (items[i].id === payload.item_id) {
        target = items[i];
        break;
      }
    }
    if (!target) return;

    if (!target.claims) target.claims = {};
    var current = parseInt(target.claims[payload.member_id] || 0, 10) || 0;
    var action = payload.action || "toggle";

    if (action === "set_split") {
      var sa = payload.split_among;
      if (sa !== null && sa !== undefined && sa >= 2) {
        target.split_among = parseInt(sa, 10);
        if (current === 0) target.claims[payload.member_id] = 1;
      } else {
        target.split_among = null;
      }
    } else if (action === "set_units" && payload.units !== null && payload.units !== undefined) {
      var u = parseInt(payload.units, 10);
      if (u <= 0) {
        delete target.claims[payload.member_id];
      } else {
        target.claims[payload.member_id] = Math.min(u, 20);
      }
    } else {
      if (current > 0) {
        delete target.claims[payload.member_id];
      } else {
        target.claims[payload.member_id] = 1;
      }
    }
  }

  function recomputeRoomSummary(room) {
    var items = room.items || [];
    var members = room.members || [];
    var memberIds = members.map(function (m) { return m.id; });
    var memberMap = {};
    var memberItemsPaise = {};
    var memberItemDetails = {};
    for (var mi = 0; mi < members.length; mi++) {
      var m = members[mi];
      memberMap[m.id] = m;
      memberItemsPaise[m.id] = 0;
      memberItemDetails[m.id] = [];
    }

    var netExtrasP = toPaise(room.summary && room.summary.net_extras);
    var itemsTotalPaise = 0;
    var unclaimedItemsPaise = 0;

    for (var ii = 0; ii < items.length; ii++) {
      var item = items[ii];
      var itemP = toPaise(item.price);
      itemsTotalPaise += itemP;

      var rawClaims = item.claims || {};
      var validClaims = [];
      var cleanClaims = {};
      for (var ci = 0; ci < memberIds.length; ci++) {
        var mid = memberIds[ci];
        var unitsInt = parseInt(rawClaims[mid] || 0, 10) || 0;
        if (unitsInt > 0) {
          validClaims.push([mid, unitsInt]);
          cleanClaims[mid] = unitsInt;
        }
      }

      var splitAmongInt = item.split_among !== null && item.split_among !== undefined
        ? parseInt(item.split_among, 10)
        : null;
      if (!splitAmongInt || splitAmongInt < 2) splitAmongInt = null;

      var itemQty = Math.max(1, parseInt(item.qty || 1, 10) || 1);
      var claimedUnits = 0;
      for (var vi = 0; vi < validClaims.length; vi++) {
        claimedUnits += validClaims[vi][1];
      }

      var totalSlots = claimedUnits;
      var alloc = {};
      var itemUnclaimedP = 0;

      if (splitAmongInt !== null) {
        totalSlots = Math.max(splitAmongInt, claimedUnits);
        var w1 = validClaims.slice();
        var u1 = totalSlots - claimedUnits;
        if (u1 > 0) w1.push(["__unclaimed__", u1]);
        alloc = allocateByWeights(itemP, w1);
        itemUnclaimedP = alloc.__unclaimed__ || 0;
      } else if (itemQty > 1) {
        totalSlots = Math.max(itemQty, claimedUnits);
        var w2 = validClaims.slice();
        var u2 = totalSlots - claimedUnits;
        if (u2 > 0) w2.push(["__unclaimed__", u2]);
        alloc = allocateByWeights(itemP, w2);
        itemUnclaimedP = alloc.__unclaimed__ || 0;
      } else {
        totalSlots = claimedUnits;
        if (claimedUnits === 0) {
          alloc = {};
          itemUnclaimedP = itemP;
        } else {
          alloc = allocateByWeights(itemP, validClaims);
          itemUnclaimedP = 0;
        }
      }

      unclaimedItemsPaise += itemUnclaimedP;

      var claimersSummary = [];
      for (var cli = 0; cli < validClaims.length; cli++) {
        var cmid = validClaims[cli][0];
        var cunits = validClaims[cli][1];
        var shareP = alloc[cmid] || 0;
        memberItemsPaise[cmid] += shareP;
        memberItemDetails[cmid].push({
          item_id: item.id,
          name: item.name,
          item_price: paiseToFloat(itemP),
          your_share: paiseToFloat(shareP),
          units: cunits,
          total_slots: totalSlots
        });
        claimersSummary.push({
          member_id: cmid,
          name: memberMap[cmid].name,
          units: cunits,
          share: paiseToFloat(shareP)
        });
      }

      item.split_among = splitAmongInt;
      item.total_slots = totalSlots;
      item.claimed_slots = claimedUnits;
      item.unclaimed_slots = (splitAmongInt || itemQty > 1)
        ? Math.max(0, totalSlots - claimedUnits)
        : (claimedUnits > 0 ? 0 : 1);
      item.unclaimed_amount = paiseToFloat(itemUnclaimedP);
      item.is_fully_claimed = itemUnclaimedP === 0 && claimedUnits > 0;
      item.claims = cleanClaims;
      item.claimers = claimersSummary;
    }

    var memberExtrasPaise = {};
    var unclaimedExtrasPaise = 0;
    for (var ei = 0; ei < memberIds.length; ei++) {
      memberExtrasPaise[memberIds[ei]] = 0;
    }

    if (!memberIds.length) {
      unclaimedExtrasPaise = netExtrasP;
    } else if (room.tax_split_mode !== "proportional") {
      memberExtrasPaise = allocateByWeights(netExtrasP, memberIds.map(function (id) { return [id, 1]; }));
      unclaimedExtrasPaise = 0;
    } else if (itemsTotalPaise > 0) {
      var taxWeights = memberIds.map(function (id) { return [id, memberItemsPaise[id]]; });
      if (unclaimedItemsPaise > 0) taxWeights.push(["__unclaimed__", unclaimedItemsPaise]);
      var taxAlloc = allocateByWeights(netExtrasP, taxWeights);
      for (var ti = 0; ti < memberIds.length; ti++) {
        memberExtrasPaise[memberIds[ti]] = taxAlloc[memberIds[ti]] || 0;
      }
      unclaimedExtrasPaise = taxAlloc.__unclaimed__ || 0;
    } else {
      memberExtrasPaise = allocateByWeights(netExtrasP, memberIds.map(function (id) { return [id, 1]; }));
      unclaimedExtrasPaise = 0;
    }

    var totalClaimedPaise = 0;
    var totalPaidPaise = 0;
    var paidCount = 0;

    for (var mIdx = 0; mIdx < members.length; mIdx++) {
      var mem = members[mIdx];
      var subP = memberItemsPaise[mem.id] || 0;
      var extP = memberExtrasPaise[mem.id] || 0;
      var payableP = Math.max(0, subP + extP);
      totalClaimedPaise += payableP;

      if (mem.payment_status === "paid_upi" || mem.payment_status === "paid_cash") {
        totalPaidPaise += payableP;
        paidCount += 1;
      }

      mem.items_subtotal = paiseToFloat(subP);
      mem.tax_share = paiseToFloat(extP);
      mem.total_payable = paiseToFloat(payableP);
      mem.items_count = memberItemDetails[mem.id].length;
      mem.claimed_items = memberItemDetails[mem.id];
      if (!mem.is_host) {
        mem.upi_link = buildUpiAmountLink(mem.upi_link, room, payableP);
      }
    }

    var unclaimedItemCount = 0;
    for (var ui = 0; ui < items.length; ui++) {
      if (!items[ui].is_fully_claimed) unclaimedItemCount += 1;
    }

    room.summary = room.summary || {};
    room.summary.headcount = members.length;
    room.summary.paid_count = paidCount;
    room.summary.total_claimed = paiseToFloat(totalClaimedPaise);
    room.summary.total_paid = paiseToFloat(totalPaidPaise);
    room.summary.unclaimed_items_amount = paiseToFloat(unclaimedItemsPaise);
    room.summary.unclaimed_total = paiseToFloat(Math.max(0, unclaimedItemsPaise + unclaimedExtrasPaise));
    room.summary.unclaimed_item_count = unclaimedItemCount;
    return room;
  }

  function rebuildOptimisticRoom() {
    if (!state.confirmedRoom) return;
    if (!state.pendingClaims.length) {
      state.room = state.confirmedRoom;
      return;
    }
    var clone = JSON.parse(JSON.stringify(state.confirmedRoom));
    for (var i = 0; i < state.pendingClaims.length; i++) {
      var op = state.pendingClaims[i];
      if (op.code === clone.code) {
        applyClaimMutation(clone, op.payload);
      }
    }
    recomputeRoomSummary(clone);
    state.room = clone;
  }

  function setInitialRoom(room) {
    state.confirmedRoom = room;
    state.pendingClaims = [];
    state.claimQueueRunning = false;
    state.lastRenderedRoomKey = "";
    state.room = room;
  }

  function acceptServerRoom(serverRoom, isBackgroundSync) {
    if (!serverRoom || !state.room || serverRoom.code !== state.room.code) return;
    var incomingV = Number(serverRoom.version || 0);
    var confirmedV = state.confirmedRoom ? Number(state.confirmedRoom.version || 0) : -1;
    if (isBackgroundSync) {
      if (incomingV <= confirmedV) return;
    } else {
      if (incomingV < confirmedV) return;
    }
    state.confirmedRoom = serverRoom;
    rebuildOptimisticRoom();
    if (state.screen === "room") renderRoom();
  }

  function roomRenderKey(room) {
    if (!room) return "";
    return JSON.stringify({
      c: room.code,
      mn: room.merchant_name,
      tm: room.tax_split_mode,
      os: state.openSplitItemId,
      me: state.memberId,
      s: room.summary,
      m: (room.members || []).map(function (m) {
        return [m.id, m.name, m.payment_status, m.items_subtotal, m.tax_share, m.total_payable];
      }),
      i: (room.items || []).map(function (it) {
        return [it.id, it.name, it.qty, it.price, it.split_among, it.claims, it.unclaimed_slots, it.is_fully_claimed];
      })
    });
  }

  function stopLiveSync() {
    state.liveSyncCode = "";
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    if (state.visibilityHandler) {
      document.removeEventListener("visibilitychange", state.visibilityHandler);
      state.visibilityHandler = null;
    }
  }

  function pollRoomOnce(code) {
    if (state.screen !== "room" || !state.confirmedRoom || state.confirmedRoom.code !== code || document.hidden) return;
    var v = state.confirmedRoom.version || 0;
    fetch("/api/rooms/" + encodeURIComponent(code) + "?v=" + encodeURIComponent(v))
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (data && data.room) {
          acceptServerRoom(data.room, true);
        }
      })
      .catch(function () {});
  }

  function startLiveSync(code) {
    stopLiveSync();
    state.liveSyncCode = code;
    var isVercel = Boolean(window.__IS_VERCEL__);

    if (!isVercel && typeof EventSource !== "undefined") {
      try {
        var es = new EventSource("/api/rooms/" + encodeURIComponent(code) + "/events");
        es.onmessage = function (ev) {
          try {
            var updated = JSON.parse(ev.data);
            if (updated && updated.code === code) {
              acceptServerRoom(updated, true);
            }
          } catch (_) {}
        };
        es.onerror = function () {
          // Keep backup poll running silently
        };
        state.eventSource = es;
      } catch (_) {}
    }

    var pollIntervalMs = isVercel ? 1500 : 3000;
    state.pollTimer = setInterval(function () {
      pollRoomOnce(code);
    }, pollIntervalMs);

    state.visibilityHandler = function () {
      if (!document.hidden) pollRoomOnce(code);
    };
    document.addEventListener("visibilitychange", state.visibilityHandler);
  }

  function navigate(screen, pushUrl) {
    if (screen !== "split-capture") {
      window.SplitSnapOCR.stopCamera();
      state.cameraOpen = false;
    }
    if (screen !== "room") {
      stopLiveSync();
      state.pendingClaims = [];
      state.claimQueueRunning = false;
      state.confirmedRoom = null;
      state.lastRenderedRoomKey = "";
    }
    state.screen = screen;
    if (pushUrl) {
      try {
        window.history.pushState({}, "", pushUrl);
      } catch (_) {}
    }
    render();
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function openSheet(html) {
    sheetCard.innerHTML = html;
    sheetOverlay.classList.remove("hidden");
  }

  function closeSheet() {
    sheetOverlay.classList.add("hidden");
    sheetCard.innerHTML = "";
  }

  sheetOverlay.addEventListener("click", function (e) {
    if (e.target === sheetOverlay) closeSheet();
  });

  brandBtn.addEventListener("click", function () {
    closeSheet();
    state.room = null;
    state.confirmedRoom = null;
    state.pendingClaims = [];
    navigate("home", "/");
  });

  // =========================================================================
  // SCREEN RENDERERS
  // =========================================================================

  function render() {
    if (state.screen !== "room") {
      state.lastRenderedRoomKey = "";
      topbarRight.innerHTML = "";
      stickyBar.classList.add("hidden");
      stickyBar.innerHTML = "";
    }

    switch (state.screen) {
      case "home":
        renderHome();
        break;
      case "split-upi":
        renderSplitUpi();
        break;
      case "split-capture":
        renderSplitCapture();
        break;
      case "split-review":
        renderSplitReview();
        break;
      case "join":
        renderJoin();
        break;
      case "room":
        renderRoom();
        break;
      default:
        renderHome();
    }
  }

  function renderHome() {
    viewRoot.innerHTML =
      '<div class="home-hero">' +
      '  <h1 class="h1">Split the table bill without the math.</h1>' +
      '  <p class="subtitle" style="margin-top:8px;">Snap the receipt, share a 4-digit code, let everyone tick what they had, and settle over UPI.</p>' +
      "</div>" +
      '<div class="home-actions">' +
      '  <button type="button" id="goSplitBtn" class="choice-card primary-choice">' +
      '    <div class="choice-icon">' +
      '      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '        <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>' +
      '        <circle cx="12" cy="13" r="4"/>' +
      "      </svg>" +
      "    </div>" +
      '    <div class="choice-body">' +
      '      <div class="choice-title">Split Bill</div>' +
      '      <div class="choice-desc">I paid — scan or upload the bill &amp; collect</div>' +
      "    </div>" +
      '    <span class="choice-arrow">→</span>' +
      "  </button>" +
      '  <button type="button" id="goPayBtn" class="choice-card">' +
      '    <div class="choice-icon">' +
      '      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '        <rect x="3" y="3" width="7" height="7" rx="1"/>' +
      '        <rect x="14" y="3" width="7" height="7" rx="1"/>' +
      '        <rect x="3" y="14" width="7" height="7" rx="1"/>' +
      '        <path d="M14 14h3v3h-3zM20 14v3h-3M14 20h7"/>' +
      "      </svg>" +
      "    </div>" +
      '    <div class="choice-body">' +
      '      <div class="choice-title">Pay Bill</div>' +
      '      <div class="choice-desc">Join with a 4-digit room code &amp; pick items</div>' +
      "    </div>" +
      '    <span class="choice-arrow">→</span>' +
      "  </button>" +
      "</div>" +
      '<div class="home-steps">' +
      '  <div class="mini-step"><span class="mini-step-num">1</span><span>Payer enters their UPI ID and snaps or uploads the bill.</span></div>' +
      '  <div class="mini-step"><span class="mini-step-num">2</span><span>Friends scan the QR or enter the 4-digit code to join live.</span></div>' +
      '  <div class="mini-step"><span class="mini-step-num">3</span><span>Everyone ticks dishes (or splits shared ones ÷ N) and pays exact UPI amount.</span></div>' +
      "</div>";

    document.getElementById("goSplitBtn").addEventListener("click", function () {
      navigate("split-upi");
    });
    document.getElementById("goPayBtn").addEventListener("click", function () {
      state.joinCode = "";
      state.joinPreview = null;
      navigate("join");
    });
  }

  function renderSplitUpi() {
    viewRoot.innerHTML =
      '<div class="back-row">' +
      '  <button type="button" class="btn-back" id="backHomeBtn">← Back</button>' +
      '  <span class="muted">Step 1 of 3</span>' +
      "</div>" +
      '<div class="page-header">' +
      '  <h1 class="h2">Where should friends pay you?</h1>' +
      '  <p class="subtitle">We use your UPI ID to generate exact payment QR codes for each person.</p>' +
      "</div>" +
      '<form id="upiForm" class="card" style="display:flex;flex-direction:column;gap:14px;">' +
      '  <div class="field">' +
      '    <label class="field-label" for="hostUpiInput">Your UPI ID</label>' +
      '    <input id="hostUpiInput" class="input mono" type="text" inputmode="email" autocomplete="off" placeholder="yourname@okicici" value="' + escapeHtml(state.hostDraft.upiId) + '" required />' +
      '    <span class="field-hint">Works with GPay, PhonePe, Paytm, BHIM, or any bank handle.</span>' +
      "  </div>" +
      '  <div class="field">' +
      '    <label class="field-label" for="hostNameInput">Your Name (shown to table)</label>' +
      '    <input id="hostNameInput" class="input" type="text" placeholder="e.g. Sania" value="' + escapeHtml(state.hostDraft.hostName) + '" />' +
      "  </div>" +
      '  <label class="checkbox-row">' +
      '    <input id="hostPartCheck" type="checkbox" ' + (state.hostDraft.participating ? "checked" : "") + " />" +
      "    <span>Count me in the room headcount &amp; let me tick my dishes too</span>" +
      "  </label>" +
      '  <div id="upiErr" class="alert alert-red hidden"></div>' +
      '  <button type="submit" class="btn btn-primary btn-full">Continue to Bill Scan →</button>' +
      "</form>";

    document.getElementById("backHomeBtn").addEventListener("click", function () {
      navigate("home", "/");
    });

    document.getElementById("upiForm").addEventListener("submit", function (e) {
      e.preventDefault();
      var upi = document.getElementById("hostUpiInput").value.trim();
      var name = document.getElementById("hostNameInput").value.trim();
      var part = document.getElementById("hostPartCheck").checked;
      var errEl = document.getElementById("upiErr");

      if (!/^[^@\s]+@[^@\s]{2,}$/.test(upi)) {
        errEl.textContent = "Please enter a valid UPI ID (example: sania@okaxis).";
        errEl.classList.remove("hidden");
        return;
      }

      state.hostDraft.upiId = upi;
      state.hostDraft.hostName = name || upi.split("@")[0];
      state.hostDraft.participating = part;
      localStorage.setItem("splitsnap_upi", upi);
      if (name) localStorage.setItem("splitsnap_name", name);
      navigate("split-capture");
    });
  }

  function renderSplitCapture() {
    var html =
      '<div class="back-row">' +
      '  <button type="button" class="btn-back" id="backUpiBtn">← UPI ID</button>' +
      '  <span class="muted">Step 2 of 3</span>' +
      "</div>" +
      '<div class="page-header">' +
      '  <h1 class="h2">Add your bill photo</h1>' +
      '  <p class="subtitle">Take a picture right here or upload from your gallery. Items &amp; GST are read automatically.</p>' +
      "</div>";

    if (state.ocrBusy) {
      html +=
        '<div class="card" style="display:flex;flex-direction:column;align-items:center;gap:14px;padding:28px 18px;text-align:center;">' +
        (state.hostDraft.photoDataUrl
          ? '<img src="' + state.hostDraft.photoDataUrl + '" alt="Bill preview" style="max-height:170px;border-radius:10px;border:1px solid var(--border);object-fit:contain;" />'
          : "") +
        '  <div class="spinner"></div>' +
        '  <div>' +
        '    <div class="h3">' + escapeHtml(state.ocrStatus || "Reading bill…") + "</div>" +
        '    <div class="muted" style="margin-top:4px;">Detecting dishes, quantities, and taxes</div>' +
        "  </div>" +
        "</div>";
      viewRoot.innerHTML = html;
      return;
    }

    if (state.ocrError) {
      html +=
        '<div class="alert alert-amber">' +
        "  <span>" + escapeHtml(state.ocrError) + "</span>" +
        "</div>";
    }

    if (state.cameraOpen) {
      html +=
        '<div class="camera-box">' +
        '  <video id="cameraVideo" class="camera-video" autoplay playsinline muted></video>' +
        '  <div class="camera-guide"></div>' +
        '  <div class="camera-controls">' +
        '    <button type="button" id="cancelCamBtn" class="camera-pill-btn">Cancel</button>' +
        '    <button type="button" id="shutterBtn" class="shutter-btn" aria-label="Capture bill photo"></button>' +
        '    <button type="button" id="flipCamBtn" class="camera-pill-btn">Flip</button>' +
        "  </div>" +
        "</div>";
    } else {
      html +=
        '<div class="capture-grid">' +
        '  <button type="button" id="openCameraBtn" class="capture-option">' +
        '    <div class="capture-option-icon">' +
        '      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '        <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>' +
        '        <circle cx="12" cy="13" r="4"/>' +
        "      </svg>" +
        "    </div>" +
        '    <div class="capture-option-title">Click Picture</div>' +
        '    <div class="capture-option-sub">Open camera in browser</div>' +
        "  </button>" +
        '  <button type="button" id="uploadPhotoBtn" class="capture-option">' +
        '    <div class="capture-option-icon">' +
        '      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>' +
        '        <polyline points="17 8 12 3 7 8"/>' +
        '        <line x1="12" y1="3" x2="12" y2="15"/>' +
        "      </svg>" +
        "    </div>" +
        '    <div class="capture-option-title">Upload Bill</div>' +
        '    <div class="capture-option-sub">Choose photo from device</div>' +
        "  </button>" +
        "</div>";
    }

    html +=
      '<input id="fileUploadInput" type="file" accept="image/*" class="hidden" />' +
      '<input id="nativeCamInput" type="file" accept="image/*" capture="environment" class="hidden" />' +
      '<div class="card-subtle" style="display:flex;flex-direction:column;gap:8px;">' +
      '  <div class="muted">No paper bill nearby right now?</div>' +
      '  <div style="display:flex;gap:8px;flex-wrap:wrap;">' +
      '    <button type="button" id="loadSampleBtn" class="btn btn-secondary btn-sm">Try Sample Cafe Bill</button>' +
      '    <button type="button" id="manualEntryBtn" class="btn btn-ghost btn-sm">Enter Items Manually</button>' +
      "  </div>" +
      "</div>";

    viewRoot.innerHTML = html;

    document.getElementById("backUpiBtn").addEventListener("click", function () {
      navigate("split-upi");
    });

    var fileInput = document.getElementById("fileUploadInput");
    var nativeCamInput = document.getElementById("nativeCamInput");

    fileInput.addEventListener("change", function (e) {
      if (e.target.files && e.target.files[0]) {
        handleSelectedFile(e.target.files[0]);
      }
    });
    nativeCamInput.addEventListener("change", function (e) {
      if (e.target.files && e.target.files[0]) {
        handleSelectedFile(e.target.files[0]);
      }
    });

    if (state.cameraOpen) {
      var videoEl = document.getElementById("cameraVideo");
      window.SplitSnapOCR.startCamera(videoEl).catch(function () {
        window.SplitSnapOCR.stopCamera();
        state.cameraOpen = false;
        state.ocrError = "In-browser camera requires HTTPS or camera permission. Opening device camera picker instead.";
        render();
        nativeCamInput.click();
      });

      document.getElementById("cancelCamBtn").addEventListener("click", function () {
        window.SplitSnapOCR.stopCamera();
        state.cameraOpen = false;
        render();
      });

      document.getElementById("flipCamBtn").addEventListener("click", function () {
        window.SplitSnapOCR.flipCamera(videoEl).catch(function () {
          showToast("Only one camera available");
        });
      });

      document.getElementById("shutterBtn").addEventListener("click", function () {
        var dataUrl = window.SplitSnapOCR.captureFrameToDataUrl(videoEl);
        window.SplitSnapOCR.stopCamera();
        state.cameraOpen = false;
        processBillDataUrl(dataUrl);
      });
    } else {
      document.getElementById("openCameraBtn").addEventListener("click", function () {
        state.ocrError = "";
        if (window.SplitSnapOCR.canUseLiveCamera()) {
          state.cameraOpen = true;
          render();
        } else {
          // Graceful fallback on non-HTTPS LAN IPs
          nativeCamInput.click();
        }
      });

      document.getElementById("uploadPhotoBtn").addEventListener("click", function () {
        state.ocrError = "";
        fileInput.click();
      });
    }

    document.getElementById("loadSampleBtn").addEventListener("click", function () {
      fetch("/api/sample-bills")
        .then(function (r) { return r.json(); })
        .then(function (data) {
          var sample = (data.samples && data.samples[0]) || null;
          if (!sample) return;
          applyParsedBill(sample);
          navigate("split-review");
          showToast("Loaded sample bill");
        })
        .catch(function () {
          showToast("Could not load sample bill");
        });
    });

    document.getElementById("manualEntryBtn").addEventListener("click", function () {
      state.hostDraft.merchantName = state.hostDraft.merchantName || "";
      if (!state.hostDraft.items.length) {
        state.hostDraft.items = [{ name: "", price: "" }];
      }
      navigate("split-review");
    });
  }

  function handleSelectedFile(file) {
    window.SplitSnapOCR.readFileAsDataUrl(file)
      .then(function (dataUrl) {
        processBillDataUrl(dataUrl);
      })
      .catch(function (err) {
        state.ocrError = err.message || "Could not read file.";
        render();
      });
  }

  function processBillDataUrl(dataUrl) {
    state.hostDraft.photoDataUrl = dataUrl;
    state.ocrBusy = true;
    state.ocrError = "";
    state.ocrStatus = "Reading bill…";
    render();

    window.SplitSnapOCR.extractReceipt(dataUrl, function (msg) {
      state.ocrStatus = msg;
      var h3 = viewRoot.querySelector(".h3");
      if (h3) h3.textContent = msg;
    })
      .then(function (res) {
        state.ocrBusy = false;
        state.hostDraft.rawOcrText = res.rawText || "";
        state.hostDraft.ocrSource = res.source || "";
        applyParsedBill(res.parsed);
        if (!res.parsed.items || res.parsed.items.length === 0) {
          state.ocrError = "We couldn't auto-detect items clearly from that photo. You can add items below or retake.";
          state.hostDraft.items = [{ name: "", price: "" }];
        } else {
          if (res.source === "tesseract") {
            state.ocrError = "Offline OCR fallback was used (AI service unavailable) — please double-check item spellings.";
          } else if (res.source === "server_ocr") {
            state.ocrError = "Local OCR fallback was used (AI service unavailable) — please verify item names.";
          }
          showToast("Found " + res.parsed.items.length + " items");
        }
        navigate("split-review");
      })
      .catch(function (err) {
        state.ocrBusy = false;
        state.hostDraft.rawOcrText = "";
        state.hostDraft.ocrSource = "";
        state.ocrError = err.message || "Auto-read failed. Please enter items or try another photo.";
        if (!state.hostDraft.items.length) {
          state.hostDraft.items = [{ name: "", price: "" }];
        }
        navigate("split-review");
      });
  }

  function applyParsedBill(parsed) {
    state.hostDraft.merchantName = parsed.merchant_name || "";
    state.hostDraft.items = (parsed.items || []).map(function (it) {
      return {
        name: it.name || "",
        price: it.price !== undefined && it.price !== null ? String(it.price) : ""
      };
    });
    state.hostDraft.cgst = Number(parsed.cgst || 0);
    state.hostDraft.sgst = Number(parsed.sgst || 0);
    state.hostDraft.service_charge = Number(parsed.service_charge || 0);
    state.hostDraft.other_tax = Number(parsed.other_tax || 0);
    state.hostDraft.discount = Number(parsed.discount || 0);
  }

  function renderSplitReview() {
    var d = state.hostDraft;
    var itemsRowsHtml = d.items
      .map(function (it, idx) {
        return (
          '<div class="review-item-row" data-idx="' + idx + '">' +
          '  <input class="input input-sm item-name-in" type="text" placeholder="Item name" value="' + escapeHtml(it.name) + '" />' +
          '  <input class="input input-sm mono item-price-in" type="number" step="0.01" min="0" inputmode="decimal" placeholder="₹0" value="' + escapeHtml(it.price) + '" />' +
          '  <button type="button" class="icon-btn remove-item-btn" aria-label="Remove item">✕</button>' +
          "</div>"
        );
      })
      .join("");

    viewRoot.innerHTML =
      '<div class="back-row">' +
      '  <button type="button" class="btn-back" id="backCapBtn">← Rescan Bill</button>' +
      '  <span class="muted">Step 3 of 3</span>' +
      "</div>" +
      '<div class="page-header">' +
      '  <h1 class="h2">Confirm bill items</h1>' +
      '  <p class="subtitle">Check item names and prices before creating the room.</p>' +
      "</div>" +
      (state.ocrError ? '<div class="alert alert-amber"><span>' + escapeHtml(state.ocrError) + "</span></div>" : "") +
      (d.rawOcrText
        ? '<details class="card-subtle" style="font-size:12.5px;">' +
          '  <summary style="cursor:pointer;font-weight:600;color:var(--ink-secondary);">View scanned receipt text</summary>' +
          '  <pre class="mono" style="margin:8px 0 0;white-space:pre-wrap;word-break:break-word;font-size:11.5px;color:var(--ink-secondary);max-height:160px;overflow:auto;">' + escapeHtml(d.rawOcrText) + "</pre>" +
          "</details>"
        : "") +
      '<div id="reviewCard" class="card" style="display:flex;flex-direction:column;gap:14px;">' +
      '  <div class="field">' +
      '    <label class="field-label" for="merchantInput">Restaurant / Cafe Name (optional)</label>' +
      '    <input id="merchantInput" class="input input-sm" type="text" placeholder="e.g. Spice Garden" value="' + escapeHtml(d.merchantName) + '" />' +
      "  </div>" +
      '  <div class="field">' +
      '    <div style="display:flex;align-items:center;justify-content:space-between;">' +
      '      <span class="field-label">Items (<span id="itemCountLbl">' + d.items.length + "</span>)</span>" +
      '      <button type="button" id="addItemRowBtn" class="btn btn-ghost btn-sm">+ Add item</button>' +
      "    </div>" +
      '    <div class="review-item-head"><span>Item</span><span>Price ₹</span><span></span></div>' +
      '    <div id="reviewItemsContainer" style="display:flex;flex-direction:column;gap:8px;">' +
      itemsRowsHtml +
      "    </div>" +
      "  </div>" +
      '  <div class="ticket-divider"></div>' +
      '  <div class="input-grid-2">' +
      '    <div class="field">' +
      '      <label class="field-label" for="cgstIn">CGST (₹)</label>' +
      '      <input id="cgstIn" class="input input-sm mono tax-in" type="number" step="0.01" min="0" inputmode="decimal" value="' + fmt(d.cgst) + '" />' +
      "    </div>" +
      '    <div class="field">' +
      '      <label class="field-label" for="sgstIn">SGST (₹)</label>' +
      '      <input id="sgstIn" class="input input-sm mono tax-in" type="number" step="0.01" min="0" inputmode="decimal" value="' + fmt(d.sgst) + '" />' +
      "    </div>" +
      '    <div class="field">' +
      '      <label class="field-label" for="svcIn">Service Charge (₹)</label>' +
      '      <input id="svcIn" class="input input-sm mono tax-in" type="number" step="0.01" min="0" inputmode="decimal" value="' + fmt(d.service_charge) + '" />' +
      "    </div>" +
      '    <div class="field">' +
      '      <label class="field-label" for="discIn">Discount (₹)</label>' +
      '      <input id="discIn" class="input input-sm mono tax-in" type="number" step="0.01" min="0" inputmode="decimal" value="' + fmt(d.discount) + '" />' +
      "    </div>" +
      "  </div>" +
      '  <div class="field">' +
      '    <span class="field-label">How should GST &amp; charges split?</span>' +
      '    <div class="segmented">' +
      '      <button type="button" class="seg-btn ' + (d.tax_split_mode === "equal" ? "active" : "") + '" data-mode="equal">Equal by headcount</button>' +
      '      <button type="button" class="seg-btn ' + (d.tax_split_mode === "proportional" ? "active" : "") + '" data-mode="proportional">By item share</button>' +
      "    </div>" +
      "  </div>" +
      '  <div class="ticket-divider"></div>' +
      '  <div class="ticket-row" style="font-weight:700;font-size:16px;">' +
      "    <span>Bill Grand Total</span>" +
      '    <span id="reviewGrandTotal" class="mono">₹0.00</span>' +
      "  </div>" +
      '  <div id="reviewErr" class="alert alert-red hidden"></div>' +
      '  <button type="button" id="createRoomBtn" class="btn btn-accent btn-full">Create Live Room &amp; Get Code →</button>' +
      "</div>";

    function syncDraftFromInputs() {
      state.hostDraft.merchantName = document.getElementById("merchantInput").value.trim();
      state.hostDraft.cgst = parseFloat(document.getElementById("cgstIn").value) || 0;
      state.hostDraft.sgst = parseFloat(document.getElementById("sgstIn").value) || 0;
      state.hostDraft.service_charge = parseFloat(document.getElementById("svcIn").value) || 0;
      state.hostDraft.discount = parseFloat(document.getElementById("discIn").value) || 0;

      var rows = viewRoot.querySelectorAll(".review-item-row");
      var list = [];
      rows.forEach(function (row) {
        list.push({
          name: row.querySelector(".item-name-in").value,
          price: row.querySelector(".item-price-in").value
        });
      });
      state.hostDraft.items = list;

      var itemsSum = list.reduce(function (acc, it) {
        return acc + (parseFloat(it.price) || 0);
      }, 0);
      var grand = Math.max(
        0,
        itemsSum +
          state.hostDraft.cgst +
          state.hostDraft.sgst +
          state.hostDraft.service_charge +
          state.hostDraft.other_tax -
          state.hostDraft.discount
      );
      document.getElementById("reviewGrandTotal").textContent = inr(grand);
    }

    syncDraftFromInputs();

    document.getElementById("reviewCard").addEventListener("input", function (e) {
      if (
        e.target.classList.contains("item-name-in") ||
        e.target.classList.contains("item-price-in") ||
        e.target.classList.contains("tax-in") ||
        e.target.id === "merchantInput"
      ) {
        syncDraftFromInputs();
      }
    });

    document.getElementById("backCapBtn").addEventListener("click", function () {
      syncDraftFromInputs();
      state.ocrError = "";
      navigate("split-capture");
    });

    document.getElementById("addItemRowBtn").addEventListener("click", function () {
      syncDraftFromInputs();
      state.hostDraft.items.push({ name: "", price: "" });
      renderSplitReview();
      var inputs = viewRoot.querySelectorAll(".item-name-in");
      if (inputs.length) inputs[inputs.length - 1].focus();
    });

    viewRoot.querySelectorAll(".remove-item-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        syncDraftFromInputs();
        var idx = parseInt(btn.closest(".review-item-row").getAttribute("data-idx"), 10);
        state.hostDraft.items.splice(idx, 1);
        renderSplitReview();
      });
    });

    viewRoot.querySelectorAll(".seg-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        syncDraftFromInputs();
        state.hostDraft.tax_split_mode = btn.getAttribute("data-mode");
        renderSplitReview();
      });
    });

    document.getElementById("createRoomBtn").addEventListener("click", function () {
      syncDraftFromInputs();
      var validItems = state.hostDraft.items
        .map(function (it) {
          return {
            name: String(it.name || "").trim(),
            qty: 1,
            price: parseFloat(it.price) || 0
          };
        })
        .filter(function (it) {
          return it.name && it.price > 0;
        });

      var errEl = document.getElementById("reviewErr");
      if (!validItems.length) {
        errEl.textContent = "Add at least one item with a name and price greater than ₹0.";
        errEl.classList.remove("hidden");
        return;
      }

      var createBtn = document.getElementById("createRoomBtn");
      createBtn.disabled = true;
      createBtn.textContent = "Creating room…";

      fetch("/api/rooms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          host_upi: state.hostDraft.upiId,
          host_name: state.hostDraft.hostName,
          host_participating: state.hostDraft.participating,
          merchant_name: state.hostDraft.merchantName,
          tax_split_mode: state.hostDraft.tax_split_mode,
          cgst: state.hostDraft.cgst,
          sgst: state.hostDraft.sgst,
          service_charge: state.hostDraft.service_charge,
          other_tax: state.hostDraft.other_tax,
          discount: state.hostDraft.discount,
          items: validItems
        })
      })
        .then(function (r) {
          return r.json().then(function (d) { return { ok: r.ok, data: d }; });
        })
        .then(function (res) {
          if (!res.ok) {
            throw new Error(res.data.error || "Could not create room.");
          }
          setInitialRoom(res.data.room);
          state.memberId = res.data.host_member_id;
          saveStoredMemberId(state.room.code, state.memberId);
          state.ocrError = "";
          navigate("room", "/room/" + state.room.code);
          startLiveSync(state.room.code);
          openShareRoomSheet();
        })
        .catch(function (err) {
          createBtn.disabled = false;
          createBtn.textContent = "Create Live Room & Get Code →";
          errEl.textContent = err.message;
          errEl.classList.remove("hidden");
        });
    });
  }

  // =========================================================================
  // PAY BILL (GUEST JOIN)
  // =========================================================================

  function renderJoin() {
    var codeDigits = (state.joinCode || "").padEnd(4, " ").slice(0, 4).split("");
    var hasFullCode = /^\d{4}$/.test(state.joinCode);

    viewRoot.innerHTML =
      '<div class="back-row">' +
      '  <button type="button" class="btn-back" id="backHomeJoin">← Back</button>' +
      "</div>" +
      '<div class="page-header">' +
      '  <h1 class="h2">' + (hasFullCode && state.joinPreview ? "Join " + escapeHtml(state.joinPreview.merchant_name || "Bill Room") : "Pay your share") + "</h1>" +
      '  <p class="subtitle">Enter the 4-digit room code from the person who paid and your name.</p>' +
      "</div>" +
      (state.joinPreview
        ? '<div class="alert alert-green"><span>Room <strong>#' + escapeHtml(state.joinPreview.code) + "</strong> · Paid by " + escapeHtml(state.joinPreview.host_name) + " · " + state.joinPreview.summary.headcount + " in room</span></div>"
        : "") +
      '<form id="joinForm" class="card" style="display:flex;flex-direction:column;gap:16px;">' +
      '  <div class="field">' +
      '    <label class="field-label">4-Digit Room Code</label>' +
      '    <div class="pin-group" id="pinGroup">' +
      [0, 1, 2, 3]
        .map(function (i) {
          var v = codeDigits[i].trim();
          return '<input class="pin-box" type="text" size="1" inputmode="numeric" maxlength="1" pattern="[0-9]*" data-pin="' + i + '" value="' + escapeHtml(v) + '" aria-label="Room code digit ' + (i + 1) + '" />';
        })
        .join("") +
      "    </div>" +
      "  </div>" +
      '  <div class="field">' +
      '    <label class="field-label" for="guestNameIn">Your Name</label>' +
      '    <input id="guestNameIn" class="input" type="text" placeholder="e.g. Sarah" value="' + escapeHtml(state.joinName) + '" required />' +
      "  </div>" +
      '  <div id="joinErr" class="alert alert-red hidden"></div>' +
      '  <button type="submit" id="joinSubmitBtn" class="btn btn-primary btn-full">Join Room &amp; Pick Items →</button>' +
      "</form>";

    document.getElementById("backHomeJoin").addEventListener("click", function () {
      navigate("home", "/");
    });

    var pins = Array.from(viewRoot.querySelectorAll(".pin-box"));
    function readPin() {
      return pins.map(function (p) { return p.value.replace(/\D/g, ""); }).join("");
    }

    function checkCodePreview(code) {
      if (!/^\d{4}$/.test(code)) {
        state.joinPreview = null;
        return;
      }
      fetch("/api/rooms/" + code)
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          if (data && data.room) {
            state.joinPreview = data.room;
            state.joinCode = code;
            renderJoin();
            var nameIn = document.getElementById("guestNameIn");
            if (nameIn) nameIn.focus();
          }
        })
        .catch(function () {});
    }

    pins.forEach(function (pin, idx) {
      pin.addEventListener("input", function (e) {
        var val = pin.value.replace(/\D/g, "");
        pin.value = val.slice(-1);
        if (pin.value && idx < 3) {
          pins[idx + 1].focus();
        }
        var full = readPin();
        state.joinCode = full;
        if (full.length === 4 && (!state.joinPreview || state.joinPreview.code !== full)) {
          checkCodePreview(full);
        }
      });

      pin.addEventListener("keydown", function (e) {
        if (e.key === "Backspace" && !pin.value && idx > 0) {
          pins[idx - 1].focus();
        }
      });

      pin.addEventListener("paste", function (e) {
        var pasted = (e.clipboardData || window.clipboardData).getData("text").replace(/\D/g, "").slice(0, 4);
        if (pasted) {
          e.preventDefault();
          pasted.split("").forEach(function (ch, pIdx) {
            if (pins[pIdx]) pins[pIdx].value = ch;
          });
          state.joinCode = readPin();
          if (state.joinCode.length === 4) checkCodePreview(state.joinCode);
        }
      });
    });

    if (!hasFullCode && pins[0]) {
      pins[0].focus();
    } else if (hasFullCode) {
      document.getElementById("guestNameIn").focus();
    }

    document.getElementById("joinForm").addEventListener("submit", function (e) {
      e.preventDefault();
      var code = readPin();
      var name = document.getElementById("guestNameIn").value.trim();
      var errEl = document.getElementById("joinErr");

      if (!/^\d{4}$/.test(code)) {
        errEl.textContent = "Please enter the full 4-digit room code.";
        errEl.classList.remove("hidden");
        return;
      }
      if (!name) {
        errEl.textContent = "Please enter your name.";
        errEl.classList.remove("hidden");
        return;
      }

      var btn = document.getElementById("joinSubmitBtn");
      btn.disabled = true;
      btn.textContent = "Joining room…";

      fetch("/api/rooms/" + code + "/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name })
      })
        .then(function (r) {
          return r.json().then(function (d) { return { ok: r.ok, data: d }; });
        })
        .then(function (res) {
          if (!res.ok) throw new Error(res.data.error || "Could not join room.");
          localStorage.setItem("splitsnap_name", name);
          setInitialRoom(res.data.room);
          state.memberId = res.data.member.id;
          saveStoredMemberId(code, state.memberId);
          navigate("room", "/room/" + code);
          startLiveSync(code);
        })
        .catch(function (err) {
          btn.disabled = false;
          btn.textContent = "Join Room & Pick Items →";
          errEl.textContent = err.message;
          errEl.classList.remove("hidden");
        });
    });
  }

  // =========================================================================
  // LIVE ROOM SCREEN
  // =========================================================================

  function renderRoom() {
    var room = state.room;
    if (!room) {
      topbarRight.innerHTML = "";
      stickyBar.classList.add("hidden");
      stickyBar.innerHTML = "";
      navigate("home", "/");
      return;
    }

    var nextKey = roomRenderKey(room);
    if (nextKey && nextKey === state.lastRenderedRoomKey && viewRoot.querySelector(".items-list")) {
      return;
    }

    var me = room.members.find(function (m) { return m.id === state.memberId; }) || null;
    var isHost = Boolean(me && me.is_host) || (!me && localStorage.getItem("splitsnap_upi") === room.host_upi);

    topbarRight.innerHTML =
      '<button type="button" id="shareHeaderBtn" class="code-badge" title="Share room QR & link">' +
      '  <span>#' + escapeHtml(room.code) + "</span>" +
      '  <span style="font-family:var(--font-sans);font-size:12px;font-weight:600;color:var(--accent);">Share</span>' +
      "</button>";
    document.getElementById("shareHeaderBtn").addEventListener("click", openShareRoomSheet);

    var s = room.summary;
    var memberPillsHtml = room.members
      .map(function (m) {
        var isMe = m.id === state.memberId;
        var isPaid = m.payment_status === "paid_upi" || m.payment_status === "paid_cash";
        var cls = "member-pill" + (isMe ? " is-me" : "") + (isPaid ? " is-paid" : "");
        var statusTag = m.is_host ? "Host" : isPaid ? "Paid" : inr(m.total_payable);
        return (
          '<span class="' + cls + '">' +
          '  <span class="status-dot"></span>' +
          "  <span>" + escapeHtml(m.name) + (isMe ? " (You)" : "") + "</span>" +
          '  <span class="mono" style="font-size:11.5px;opacity:0.85;">' + escapeHtml(statusTag) + "</span>" +
          "</span>"
        );
      })
      .join("");

    var unclaimedAlert = "";
    if (s.unclaimed_item_count > 0) {
      unclaimedAlert =
        '<div class="alert alert-amber">' +
        "  <span><strong>" + s.unclaimed_item_count + "</strong> unclaimed item" + (s.unclaimed_item_count > 1 ? "s" : "") + " (" + inr(s.unclaimed_items_amount) + " left)</span>" +
        '  <span style="font-size:12px;">Tap to claim</span>' +
        "</div>";
    } else {
      unclaimedAlert =
        '<div class="alert alert-green">' +
        "  <span>All items on the bill are claimed.</span>" +
        '  <span class="mono">' + inr(s.grand_total) + "</span>" +
        "</div>";
    }

    var taxLabel =
      s.total_taxes > 0 || s.discount > 0
        ? "Taxes & charges: " + inr(s.net_extras) + " (" + (room.tax_split_mode === "equal" ? "split ÷ " + Math.max(1, s.headcount) + " people" : "proportional to items") + ")"
        : "No extra taxes/charges";

    var taxControlsHtml = isHost
      ? '<div class="segmented">' +
        '  <button type="button" class="seg-btn room-tax-mode ' + (room.tax_split_mode === "equal" ? "active" : "") + '" data-mode="equal">GST ÷ ' + Math.max(1, s.headcount) + " people</button>" +
        '  <button type="button" class="seg-btn room-tax-mode ' + (room.tax_split_mode === "proportional" ? "active" : "") + '" data-mode="proportional">GST by item share</button>' +
        "</div>"
      : '<div class="muted">' + escapeHtml(taxLabel) + "</div>";

    var itemsHtml = room.items
      .map(function (it) {
        var myUnits = (it.claims && state.memberId && it.claims[state.memberId]) || 0;
        var isClaimedByMe = myUnits > 0;
        var myShareObj = it.claimers.find(function (c) { return c.member_id === state.memberId; });
        var myShare = myShareObj ? myShareObj.share : 0;

        var qtyBadgeHtml =
          it.qty > 1
            ? '<div class="muted" style="font-size:12px;">Qty: ' + it.qty + " · " + inr(it.unit_price || it.price / it.qty) + " each</div>"
            : "";

        var qtyStepperHtml =
          it.qty > 1 && me
            ? '<div class="qty-stepper" onclick="event.stopPropagation()">' +
              '  <button type="button" class="qty-step-btn unit-adj-btn" data-item="' + it.id + '" data-units="' + Math.max(0, myUnits - 1) + '" aria-label="Decrease quantity">−</button>' +
              '  <span class="qty-step-val">' + myUnits + "/" + it.qty + "</span>" +
              '  <button type="button" class="qty-step-btn unit-adj-btn" data-item="' + it.id + '" data-units="' + Math.min(it.qty, myUnits + 1) + '" aria-label="Increase quantity">+</button>' +
              "</div>"
            : "";

        var claimersHtml = "";
        if (it.claimers.length === 0) {
          claimersHtml = '<span class="tag tag-amber">Unclaimed</span>';
        } else {
          claimersHtml = it.claimers
            .map(function (c) {
              var isMe = c.member_id === state.memberId;
              var unitLabel = c.units > 1 ? " ×" + c.units : "";
              return '<span class="tag ' + (isMe ? "tag-me" : "") + '">' + escapeHtml(isMe ? "You" : c.name) + unitLabel + "</span>";
            })
            .join("");
          if ((it.split_among || it.qty > 1) && it.unclaimed_slots > 0) {
            claimersHtml += '<span class="tag tag-amber">' + it.unclaimed_slots + "/" + it.total_slots + " left</span>";
          }
        }

        var splitLabel = it.split_among ? "÷ " + it.split_among : "÷ Split";
        var isDrawerOpen = state.openSplitItemId === it.id;

        var drawerHtml = "";
        if (isDrawerOpen) {
          drawerHtml =
            '<div class="split-drawer">' +
            '  <div class="muted" style="font-size:12px;">Split this item among N people (works even for qty 1):</div>' +
            '  <div class="split-pills">' +
            '    <button type="button" class="split-chip set-split-btn ' + (!it.split_among ? "active" : "") + '" data-item="' + it.id + '" data-n="0">Auto</button>' +
            [2, 3, 4, 5, 6]
              .map(function (n) {
                return '<button type="button" class="split-chip set-split-btn ' + (it.split_among === n ? "active" : "") + '" data-item="' + it.id + '" data-n="' + n + '">÷ ' + n + "</button>";
              })
              .join("") +
            '    <button type="button" class="split-chip custom-split-btn" data-item="' + it.id + '">Custom ÷ N</button>' +
            "  </div>" +
            (me
              ? '<div style="display:flex;align-items:center;justify-content:space-between;margin-top:4px;">' +
                '  <span class="muted" style="font-size:12px;">Your shares on this item: <strong>' + myUnits + "</strong></span>" +
                '  <div style="display:flex;gap:6px;">' +
                '    <button type="button" class="split-chip unit-adj-btn" data-item="' + it.id + '" data-units="' + Math.max(0, myUnits - 1) + '">− 1</button>' +
                '    <button type="button" class="split-chip unit-adj-btn" data-item="' + it.id + '" data-units="' + (myUnits + 1) + '">+ 1</button>' +
                "  </div>" +
                "</div>"
              : "") +
            "</div>";
        }

        return (
          '<div class="item-card ' +
          (isClaimedByMe ? "claimed-by-me " : "") +
          (!it.is_fully_claimed ? "unclaimed-highlight" : "") +
          '">' +
          '  <div class="item-main item-toggle-area" data-item="' + it.id + '">' +
          '    <div class="check-box" aria-hidden="true">' + (isClaimedByMe ? "✓" : "") + "</div>" +
          '    <div class="item-info">' +
          '      <div class="item-title-row">' +
          '        <div><span class="item-name">' + escapeHtml(it.name) + "</span>" + qtyBadgeHtml + "</div>" +
          '        <span class="item-price">' + inr(it.price) + "</span>" +
          "      </div>" +
          '      <div class="item-meta-row">' +
          '        <div class="claimers-tags">' +
          claimersHtml +
          (isClaimedByMe ? '<span class="tag tag-me mono">Your share: ' + inr(myShare) + "</span>" : "") +
          "        </div>" +
          '        <div style="display:flex;align-items:center;gap:6px;">' +
          qtyStepperHtml +
          '          <button type="button" class="split-btn ' + (it.split_among ? "active" : "") + '" data-item="' + it.id + '">' + splitLabel + "</button>" +
          "        </div>" +
          "      </div>" +
          "    </div>" +
          "  </div>" +
          drawerHtml +
          "</div>"
        );
      })
      .join("");

    var hostSettlementCard = "";
    if (isHost) {
      var rows = room.members
        .map(function (m) {
          var isPaid = m.payment_status === "paid_upi" || m.payment_status === "paid_cash";
          var statusLabel = m.is_host
            ? "Paid bill upfront"
            : m.payment_status === "paid_upi"
            ? "Paid via UPI"
            : m.payment_status === "paid_cash"
            ? "Paid by Cash"
            : "Pending";
          return (
            '<div class="settlement-row">' +
            "  <div>" +
            '    <div style="font-weight:600;font-size:14px;">' + escapeHtml(m.name) + (m.is_host ? " (You)" : "") + "</div>" +
            '    <div class="muted" style="font-size:12px;">' + statusLabel + "</div>" +
            "  </div>" +
            '  <div style="display:flex;align-items:center;gap:8px;">' +
            '    <span class="mono" style="font-weight:700;">' + inr(m.total_payable) + "</span>" +
            (!m.is_host
              ? '<button type="button" class="btn btn-sm ' + (isPaid ? "btn-secondary" : "btn-accent") + ' host-mark-btn" data-mid="' + m.id + '" data-next="' + (isPaid ? "pending" : "paid_cash") + '">' +
                (isPaid ? "Undo" : "Mark Paid") +
                "</button>"
              : "") +
            "  </div>" +
            "</div>"
          );
        })
        .join("");

      hostSettlementCard =
        '<div class="card" style="display:flex;flex-direction:column;gap:8px;">' +
        '  <div style="display:flex;align-items:center;justify-content:space-between;">' +
        '    <span class="h3">Settlement Tracker</span>' +
        '    <span class="muted mono">' + s.paid_count + "/" + s.headcount + " settled</span>" +
        "  </div>" +
        rows +
        "</div>";
    }

    viewRoot.innerHTML =
      '<div class="room-banner">' +
      '  <div class="room-top-row">' +
      "    <div>" +
      '      <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">' +
      '        <span class="live-pill"><span class="live-dot"></span>Live</span>' +
      '        <span class="muted">' + s.headcount + (s.headcount === 1 ? " person" : " people") + " in room</span>" +
      "      </div>" +
      '      <h1 class="h2">' + escapeHtml(room.merchant_name || "Group Bill") + "</h1>" +
      '      <div class="muted" style="margin-top:2px;">Paid by ' + escapeHtml(room.host_name) + ' · Total <span class="mono">' + inr(s.grand_total) + "</span></div>" +
      "    </div>" +
      '    <button type="button" id="showQrBtn" class="btn btn-secondary btn-sm">Room QR</button>' +
      "  </div>" +
      '  <div class="members-strip">' + memberPillsHtml + "</div>" +
      taxControlsHtml +
      "</div>" +
      unclaimedAlert +
      (!me
        ? '<div class="card-subtle" style="display:flex;align-items:center;justify-content:space-between;gap:10px;">' +
          '  <span class="subtitle">Join this room with your name to tick your items.</span>' +
          '  <button type="button" id="quickJoinBtn" class="btn btn-primary btn-sm">Join</button>' +
          "</div>"
        : "") +
      '<div style="display:flex;align-items:center;justify-content:space-between;">' +
      '  <span class="h3">Bill Items (' + room.items.length + ")</span>" +
      (isHost ? '<button type="button" id="roomAddItemBtn" class="btn btn-ghost btn-sm">+ Add item</button>' : '<span class="muted" style="font-size:12px;">Tap item to claim</span>') +
      "</div>" +
      '<div class="items-list">' + itemsHtml + "</div>" +
      hostSettlementCard;

    // Bind Room Events
    document.getElementById("showQrBtn").addEventListener("click", openShareRoomSheet);

    var quickJoinBtn = document.getElementById("quickJoinBtn");
    if (quickJoinBtn) {
      quickJoinBtn.addEventListener("click", function () {
        state.joinCode = room.code;
        state.joinPreview = room;
        navigate("join");
      });
    }

    var roomAddItemBtn = document.getElementById("roomAddItemBtn");
    if (roomAddItemBtn) {
      roomAddItemBtn.addEventListener("click", openAddItemSheet);
    }

    viewRoot.querySelectorAll(".room-tax-mode").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var mode = btn.getAttribute("data-mode");
        fetch("/api/rooms/" + room.code, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tax_split_mode: mode })
        })
          .then(function (r) { return r.json(); })
          .then(function (data) {
            if (data.room) {
              acceptServerRoom(data.room, false);
            }
          });
      });
    });

    viewRoot.querySelectorAll(".item-toggle-area").forEach(function (el) {
      el.addEventListener("click", function (e) {
        if (e.target.closest(".split-btn") || e.target.closest(".qty-stepper")) return;
        if (!me) {
          showToast("Join the room with your name first");
          state.joinCode = room.code;
          state.joinPreview = room;
          navigate("join");
          return;
        }
        var itemId = el.getAttribute("data-item");
        sendClaim(room.code, { item_id: itemId, member_id: me.id, action: "toggle" });
      });
    });

    viewRoot.querySelectorAll(".split-btn").forEach(function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var itemId = btn.getAttribute("data-item");
        state.openSplitItemId = state.openSplitItemId === itemId ? null : itemId;
        renderRoom();
      });
    });

    viewRoot.querySelectorAll(".set-split-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (!me) {
          showToast("Join the room first");
          return;
        }
        var itemId = btn.getAttribute("data-item");
        var n = parseInt(btn.getAttribute("data-n"), 10);
        sendClaim(room.code, {
          item_id: itemId,
          member_id: me.id,
          action: "set_split",
          split_among: n >= 2 ? n : null
        });
      });
    });

    viewRoot.querySelectorAll(".custom-split-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (!me) return;
        var itemId = btn.getAttribute("data-item");
        var raw = window.prompt("Split this item equally among how many people? (e.g. 3, 4, 7)");
        var n = parseInt(raw, 10);
        if (n >= 2 && n <= 30) {
          sendClaim(room.code, {
            item_id: itemId,
            member_id: me.id,
            action: "set_split",
            split_among: n
          });
        }
      });
    });

    viewRoot.querySelectorAll(".unit-adj-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (!me) return;
        var itemId = btn.getAttribute("data-item");
        var units = parseInt(btn.getAttribute("data-units"), 10);
        sendClaim(room.code, {
          item_id: itemId,
          member_id: me.id,
          action: "set_units",
          units: units
        });
      });
    });

    viewRoot.querySelectorAll(".host-mark-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var mid = btn.getAttribute("data-mid");
        var next = btn.getAttribute("data-next");
        fetch("/api/rooms/" + room.code + "/pay", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ member_id: mid, status: next })
        })
          .then(function (r) { return r.json(); })
          .then(function (data) {
            if (data.room) {
              acceptServerRoom(data.room, false);
            }
          });
      });
    });

    // Sticky Bottom Bar
    if (me) {
      stickyBar.classList.remove("hidden");
      if (me.is_host) {
        stickyBar.innerHTML =
          '<div class="sticky-summary">' +
          '  <span class="sticky-label">Your own share: ' + inr(me.total_payable) + "</span>" +
          '  <span class="sticky-amount">' + inr(s.total_paid) + ' <span style="font-size:12px;font-family:var(--font-sans);font-weight:500;color:var(--ink-muted);">/ ' + inr(s.grand_total) + "</span></span>" +
          "</div>" +
          '<button type="button" id="stickyShareBtn" class="btn btn-primary">Invite Friends</button>';
        document.getElementById("stickyShareBtn").addEventListener("click", openShareRoomSheet);
      } else {
        var paidDone = me.payment_status === "paid_upi" || me.payment_status === "paid_cash";
        stickyBar.innerHTML =
          '<div class="sticky-summary">' +
          '  <span class="sticky-label">' + (paidDone ? "Settled ✓" : "Items " + inr(me.items_subtotal) + " + Tax " + inr(me.tax_share)) + "</span>" +
          '  <span class="sticky-amount">' + inr(me.total_payable) + "</span>" +
          "</div>" +
          '<button type="button" id="stickyPayBtn" class="btn ' + (paidDone ? "btn-secondary" : "btn-accent") + '">' +
          (paidDone ? "View Receipt" : "Pay " + inr(me.total_payable)) +
          "</button>";
        document.getElementById("stickyPayBtn").addEventListener("click", function () {
          openPaySheet(me);
        });
      }
    } else {
      stickyBar.classList.add("hidden");
      stickyBar.innerHTML = "";
    }

    state.lastRenderedRoomKey = nextKey;
  }

  function flushClaimQueue() {
    if (state.claimQueueRunning) return;
    if (!state.pendingClaims.length) return;
    state.claimQueueRunning = true;

    var op = state.pendingClaims[0];
    fetch("/api/rooms/" + encodeURIComponent(op.code) + "/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(op.payload)
    })
      .then(function (r) {
        return r.json().then(function (d) { return { ok: r.ok, data: d }; });
      })
      .then(function (res) {
        if (state.pendingClaims[0] === op) {
          state.pendingClaims.shift();
        }
        state.claimQueueRunning = false;
        if (!res.ok || !res.data || !res.data.room) {
          throw new Error((res.data && res.data.error) || "Could not update item.");
        }
        acceptServerRoom(res.data.room, false);
        flushClaimQueue();
      })
      .catch(function (err) {
        if (state.pendingClaims[0] === op) {
          state.pendingClaims.shift();
        }
        state.claimQueueRunning = false;
        state.lastRenderedRoomKey = "";
        rebuildOptimisticRoom();
        if (state.screen === "room") renderRoom();
        showToast((err && err.message) || "Connection error");
        flushClaimQueue();
      });
  }

  function sendClaim(code, payload) {
    if (!state.confirmedRoom && state.room) {
      state.confirmedRoom = state.room;
    }
    state.pendingClaims.push({ code: code, payload: payload });
    rebuildOptimisticRoom();
    if (state.screen === "room") renderRoom();
    flushClaimQueue();
  }

  // =========================================================================
  // SHEETS: SHARE ROOM QR + GUEST UPI PAYMENT + ADD ITEM
  // =========================================================================

  function openShareRoomSheet() {
    var room = state.room;
    if (!room) return;
    var roomUrl = getRoomUrl(room.code);
    var qrSvg = window.SplitSnapQR.toSvg(roomUrl);

    openSheet(
      '<div class="sheet-head">' +
      '  <h2 class="h2">Invite friends to split</h2>' +
      '  <button type="button" id="closeSheetBtn" class="btn btn-ghost btn-sm">Done</button>' +
      "</div>" +
      '<p class="subtitle">Friends can scan this QR code or tap <strong>Pay Bill</strong> and enter the 4-digit code.</p>' +
      '<div class="qr-wrap">' +
      qrSvg +
      '  <div class="mono" style="font-size:28px;font-weight:700;letter-spacing:0.14em;">' + escapeHtml(room.code) + "</div>" +
      '  <div class="muted" style="word-break:break-all;text-align:center;font-size:12px;">' + escapeHtml(roomUrl) + "</div>" +
      "</div>" +
      '<div class="input-grid-2">' +
      '  <button type="button" id="copyCodeBtn" class="btn btn-secondary">Copy Code</button>' +
      '  <button type="button" id="copyLinkBtn" class="btn btn-secondary">Copy Link</button>' +
      "</div>" +
      (navigator.share ? '<button type="button" id="nativeShareBtn" class="btn btn-primary btn-full">Share Room Link</button>' : "")
    );

    document.getElementById("closeSheetBtn").addEventListener("click", closeSheet);
    document.getElementById("copyCodeBtn").addEventListener("click", function () {
      copyText(room.code, "Room code " + room.code);
    });
    document.getElementById("copyLinkBtn").addEventListener("click", function () {
      copyText(roomUrl, "Room link");
    });
    var shareBtn = document.getElementById("nativeShareBtn");
    if (shareBtn) {
      shareBtn.addEventListener("click", function () {
        navigator.share({
          title: "SplitSnap — " + (room.merchant_name || "Bill Split"),
          text: "Join our bill split room with code " + room.code,
          url: roomUrl
        }).catch(function () {});
      });
    }
  }

  function openPaySheet(member) {
    var room = state.room;
    if (!room) return;
    // Refresh latest member snapshot
    var me = room.members.find(function (m) { return m.id === member.id; }) || member;
    var s = room.summary;

    var itemLines = me.claimed_items.length
      ? me.claimed_items
          .map(function (ci) {
            var shareNote = ci.total_slots > 1 ? " (" + ci.units + "/" + ci.total_slots + ")" : "";
            return (
              '<div class="ticket-row">' +
              "  <span>" + escapeHtml(ci.name + shareNote) + "</span>" +
              '  <span class="mono">' + inr(ci.your_share) + "</span>" +
              "</div>"
            );
          })
          .join("")
      : '<div class="muted" style="padding:4px 0;">No items selected yet.</div>';

    var taxExplain =
      room.tax_split_mode === "equal"
        ? "GST & charges (÷ " + s.headcount + " people)"
        : "GST & charges (proportional)";

    var qrHtml = "";
    if (me.total_payable > 0 && me.upi_link) {
      qrHtml =
        '<div class="qr-wrap">' +
        window.SplitSnapQR.toSvg(me.upi_link) +
        '  <div style="text-align:center;">' +
        '    <div style="font-weight:700;">Pay ' + escapeHtml(room.host_name) + "</div>" +
        '    <div class="mono muted" style="font-size:12.5px;">' + escapeHtml(room.host_upi) + "</div>" +
        "  </div>" +
        '  <div style="display:flex;gap:8px;width:100%;">' +
        '    <a href="' + escapeHtml(me.upi_link) + '" class="btn btn-primary btn-sm" style="flex:1;">Open UPI App</a>' +
        '    <button type="button" id="copyUpiBtn" class="btn btn-secondary btn-sm">Copy UPI</button>' +
        "  </div>" +
        "</div>";
    }

    var isPaidUpi = me.payment_status === "paid_upi";
    var isPaidCash = me.payment_status === "paid_cash";

    openSheet(
      '<div class="sheet-head">' +
      '  <h2 class="h2">Your Bill Summary</h2>' +
      '  <button type="button" id="closePayBtn" class="btn btn-ghost btn-sm">Close</button>' +
      "</div>" +
      '<div class="card-subtle">' +
      itemLines +
      '  <div class="ticket-divider"></div>' +
      '  <div class="ticket-row">' +
      "    <span>Items subtotal</span>" +
      '    <span class="mono">' + inr(me.items_subtotal) + "</span>" +
      "  </div>" +
      '  <div class="ticket-row">' +
      "    <span>" + escapeHtml(taxExplain) + "</span>" +
      '    <span class="mono">' + inr(me.tax_share) + "</span>" +
      "  </div>" +
      '  <div class="ticket-divider"></div>' +
      '  <div class="ticket-row" style="font-weight:700;font-size:17px;">' +
      "    <span>Total to Pay</span>" +
      '    <span class="mono">' + inr(me.total_payable) + "</span>" +
      "  </div>" +
      "</div>" +
      qrHtml +
      (isPaidUpi || isPaidCash
        ? '<div class="alert alert-green">' +
          "  <span>Marked as <strong>" + (isPaidUpi ? "Paid via UPI" : "Paid by Cash") + "</strong> ✓</span>" +
          '  <button type="button" id="undoPayBtn" class="btn btn-ghost btn-sm">Undo</button>' +
          "</div>"
        : '<div class="input-grid-2">' +
          '  <button type="button" id="markUpiBtn" class="btn btn-accent">I Paid via UPI</button>' +
          '  <button type="button" id="markCashBtn" class="btn btn-secondary">Paid by Cash</button>' +
          "</div>")
    );

    document.getElementById("closePayBtn").addEventListener("click", closeSheet);

    var copyUpiBtn = document.getElementById("copyUpiBtn");
    if (copyUpiBtn) {
      copyUpiBtn.addEventListener("click", function () {
        copyText(room.host_upi, "UPI ID");
      });
    }

    function setPayStatus(status) {
      fetch("/api/rooms/" + room.code + "/pay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ member_id: me.id, status: status })
      })
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (data.room) {
            acceptServerRoom(data.room, false);
            openPaySheet(me);
          }
        });
    }

    var markUpiBtn = document.getElementById("markUpiBtn");
    if (markUpiBtn) markUpiBtn.addEventListener("click", function () { setPayStatus("paid_upi"); });
    var markCashBtn = document.getElementById("markCashBtn");
    if (markCashBtn) markCashBtn.addEventListener("click", function () { setPayStatus("paid_cash"); });
    var undoPayBtn = document.getElementById("undoPayBtn");
    if (undoPayBtn) undoPayBtn.addEventListener("click", function () { setPayStatus("pending"); });
  }

  function openAddItemSheet() {
    var room = state.room;
    if (!room) return;
    openSheet(
      '<div class="sheet-head">' +
      '  <h2 class="h2">Add missing item</h2>' +
      '  <button type="button" id="closeAddBtn" class="btn btn-ghost btn-sm">Cancel</button>' +
      "</div>" +
      '<form id="addMissingForm" style="display:flex;flex-direction:column;gap:12px;">' +
      '  <div class="field">' +
      '    <label class="field-label" for="addNameIn">Item Name</label>' +
      '    <input id="addNameIn" class="input" type="text" placeholder="e.g. Mineral Water" required />' +
      "  </div>" +
      '  <div class="field">' +
      '    <label class="field-label" for="addPriceIn">Price (₹)</label>' +
      '    <input id="addPriceIn" class="input mono" type="number" step="0.01" min="1" inputmode="decimal" placeholder="40.00" required />' +
      "  </div>" +
      '  <button type="submit" class="btn btn-primary btn-full">Add to Live Room</button>' +
      "</form>"
    );

    document.getElementById("closeAddBtn").addEventListener("click", closeSheet);
    document.getElementById("addNameIn").focus();
    document.getElementById("addMissingForm").addEventListener("submit", function (e) {
      e.preventDefault();
      var name = document.getElementById("addNameIn").value.trim();
      var price = parseFloat(document.getElementById("addPriceIn").value);
      if (!name || !price || price <= 0) return;

      fetch("/api/rooms/" + room.code, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ add_item: { name: name, qty: 1, price: price } })
      })
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (data.room) {
            acceptServerRoom(data.room, false);
            closeSheet();
            showToast("Added " + name);
          }
        });
    });
  }

  // =========================================================================
  // BOOTSTRAP & ROUTE HANDLING
  // =========================================================================

  function bootstrap() {
    var urlParams = new URLSearchParams(window.location.search);
    var initialCode = (window.__INITIAL_ROOM_CODE__ || urlParams.get("room") || "").trim();

    if (/^\d{4}$/.test(initialCode)) {
      fetch("/api/rooms/" + initialCode)
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          if (!data || !data.room) {
            state.joinCode = initialCode;
            navigate("join");
            return;
          }
          var savedId = getStoredMemberId(initialCode);
          var existingMember = savedId && data.room.members.find(function (m) { return m.id === savedId; });
          if (existingMember) {
            setInitialRoom(data.room);
            state.memberId = existingMember.id;
            navigate("room");
            startLiveSync(initialCode);
          } else {
            state.joinCode = initialCode;
            state.joinPreview = data.room;
            navigate("join");
          }
        })
        .catch(function () {
          navigate("home");
        });
    } else {
      navigate("home");
    }
  }

  window.addEventListener("popstate", function () {
    var pathMatch = window.location.pathname.match(/\/room\/(\d{4})/);
    if (pathMatch) {
      window.__INITIAL_ROOM_CODE__ = pathMatch[1];
      bootstrap();
    } else {
      state.room = null;
      navigate("home");
    }
  });

  bootstrap();
})();
