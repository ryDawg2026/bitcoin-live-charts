/* Predictions panel, accuracy tracker and indicator leaderboard.
   Live cards are computed in the browser every 3 s with the shared model (model.js).
   Tallies, graded history and the leaderboards come from data/predictions.json, written by the server-side logger,
   so every visitor sees the same record. Paper-trade only. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const M = window.BLCModel;
  const fmt = M.fmt, usd = M.usd;
  const HORIZONS = M.HORIZONS;
  const clock = (ms) => new Date(ms).toLocaleTimeString("en-US", { hour12: false });
  const dt = (ms) => new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function adapter() {
    const D = window.__blcData; if (!D) return null;
    return { now: () => Date.now(), price: D.price, candles: D.candles, trades: D.trades, book: D.book, fng: D.fng, dominance: D.dominance };
  }

  /* ---------- server data ---------- */
  let server = null, serverFetchedAt = 0, serverError = null;
  async function fetchServer() {
    try {
      const r = await fetch("data/predictions.json?t=" + Date.now(), { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      server = await r.json(); serverFetchedAt = Date.now(); serverError = null;
    } catch (e) { serverError = e.message; }
    renderServer();
  }

  /* ---------- cards ---------- */
  function countdown(ms) { const s = Math.max(0, Math.round(ms / 1000)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60; return (h ? h + "h " : "") + m + "m " + String(ss).padStart(2, "0") + "s"; }
  const TF_LABEL = { "1m": "1-minute", "5m": "5-minute", "15m": "15-minute", "1h": "1-hour" };
  function buildCards() {
    $("predGrid").innerHTML = HORIZONS.map((H) => "<div class='pred-pair" + (H.star ? " star" : "") + "'>" +
      "<div class='card pred-card" + (H.star ? " star" : "") + "' id='pc_" + H.key + "'>" +
      "<div class='hd'><h2>" + H.label + (H.star ? " <span class='star-tag'>★ Kalshi 15-min</span>" : "") + "</h2><span class='pill' id='pcd_" + H.key + "'>—</span></div>" +
      "<div class='pred-main'><div class='pred-dir' id='pd_" + H.key + "'>—</div><div class='pred-conf'><div class='pred-conf-n' id='pf_" + H.key + "'>—</div><div class='pred-conf-l'>confidence</div></div></div>" +
      "<div class='conf-bar'><i id='pb_" + H.key + "'></i></div>" +
      "<div class='pred-target' id='pt_" + H.key + "'>Target —</div>" +
      "<ul class='pred-reasons' id='pr_" + H.key + "'><li>Loading live data…</li></ul>" +
      "<div class='pred-locked' id='pl_" + H.key + "'></div>" +
      "</div>" +
      "<div class='card pred-chart-card'><div class='hd'><h2>" + TF_LABEL[H.chartTf] + " candles</h2><span class='pill' id='pchartlbl_" + H.key + "'>—</span></div>" +
      "<div class='pchart-wrap'><div class='pchart' id='pchart_" + H.key + "'></div><canvas class='pchart-overlay' id='pcanvas_" + H.key + "'></canvas></div>" +
      "<div class='note'><span class='lg-start'>━</span> start price &nbsp; <span class='lg-band'>▬</span> target range &nbsp; <span class='lg-tgt'>┄</span> target</div></div>" +
      "</div>").join("");
  }

  /* ---------- mini charts ---------- */
  const charts = {};
  const localTick = (t, type) => {
    const d = new Date(t * 1000);
    if (type <= 2) return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    return d.toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit" });
  };
  function ensureChart(H) {
    if (charts[H.key] || !window.LightweightCharts) return charts[H.key];
    const el = $("pchart_" + H.key);
    if (!el.clientWidth) return null;
    const chart = LightweightCharts.createChart(el, {
      width: el.clientWidth, height: el.clientHeight,
      layout: { background: { type: "solid", color: "transparent" }, textColor: "#9fb0c9", fontSize: 11 },
      grid: { vertLines: { color: "rgba(255,255,255,0.04)" }, horzLines: { color: "rgba(255,255,255,0.04)" } },
      rightPriceScale: { borderColor: "#1f2b40", scaleMargins: { top: 0.12, bottom: 0.1 } },
      timeScale: { borderColor: "#1f2b40", timeVisible: true, secondsVisible: false, rightOffset: 14, tickMarkFormatter: localTick },
      handleScroll: { vertTouchDrag: false },
    });
    const series = chart.addCandlestickSeries({ upColor: "#16c784", downColor: "#ea3943", borderVisible: false, wickUpColor: "#16c784", wickDownColor: "#ea3943", priceFormat: { type: "price", precision: 0, minMove: 1 }, lastValueVisible: true });
    const c = { chart, series, H, fitted: false, startLine: null, tgtLine: null, overlay: null };
    new ResizeObserver(() => { chart.applyOptions({ width: el.clientWidth, height: el.clientHeight }); drawOverlay(c); }).observe(el);
    chart.timeScale().subscribeVisibleLogicalRangeChange(() => drawOverlay(c));
    charts[H.key] = c;
    return c;
  }
  function startPriceFor(H, p) {
    const sp = server && server.horizons && server.horizons.pending && server.horizons.pending[H.key];
    if (sp && sp.startPrice) return { price: sp.startPrice, dir: sp.dir, label: "Start" };
    return { price: p.price, dir: p.dir, label: "Now" };
  }
  function updateChart(H, p) {
    const c = ensureChart(H); if (!c) return;
    const D = window.__blcData; const cd = D && D.candles(H.chartTf); if (!cd || !cd.data.length) return;
    const data = cd.data.slice(-H.chartBars).map((d) => ({ time: d.time, open: d.open, high: d.high, low: d.low, close: d.close }));
    c.series.setData(data);
    if (!c.fitted) { c.chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, data.length - H.chartBars), to: data.length + 14 }); c.fitted = true; }
    const st = startPriceFor(H, p);
    const col = p.dir === "UP" ? "#16c784" : "#ea3943";
    if (c.startLine) c.series.removePriceLine(c.startLine);
    c.startLine = c.series.createPriceLine({ price: st.price, color: "#e8eef8", lineWidth: 1, lineStyle: 0, axisLabelVisible: true, title: st.label });
    if (c.tgtLine) c.series.removePriceLine(c.tgtLine);
    c.tgtLine = c.series.createPriceLine({ price: p.target, color: col, lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "Target" });
    c.overlay = { lo: p.lo, hi: p.hi, dir: p.dir, conf: p.conf, lastTime: data[data.length - 1].time, price: p.price };
    // autoscale to include band
    c.series.applyOptions({ autoscaleInfoProvider: (orig) => {
      const r = orig(); if (!r || !c.overlay) return r;
      return { priceRange: { minValue: Math.min(r.priceRange.minValue, c.overlay.lo, st.price), maxValue: Math.max(r.priceRange.maxValue, c.overlay.hi, st.price) }, margins: r.margins };
    } });
    $("pchartlbl_" + H.key).textContent = (p.dir === "UP" ? "▲ UP " : "▼ DOWN ") + p.conf + "%";
    $("pchartlbl_" + H.key).style.color = col;
    drawOverlay(c);
  }
  function drawOverlay(c) {
    const cv = $("pcanvas_" + c.H.key); if (!cv || !c.overlay) return;
    const wrap = cv.parentElement, W = wrap.clientWidth, Hh = wrap.clientHeight, dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(Hh * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(Hh * dpr); }
    const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, Hh);
    const yHi = c.series.priceToCoordinate(c.overlay.hi), yLo = c.series.priceToCoordinate(c.overlay.lo);
    if (yHi == null || yLo == null) return;
    const x0raw = c.chart.timeScale().timeToCoordinate(c.overlay.lastTime);
    const x0 = x0raw == null ? W * 0.7 : x0raw;
    const scaleW = c.chart.priceScale("right").width();
    const x1 = W - scaleW;
    const up = c.overlay.dir === "UP";
    g.fillStyle = up ? "rgba(22,199,132,.20)" : "rgba(234,57,67,.20)";
    g.fillRect(x0, Math.min(yHi, yLo), Math.max(0, x1 - x0), Math.abs(yLo - yHi));
    g.strokeStyle = up ? "rgba(22,199,132,.7)" : "rgba(234,57,67,.7)"; g.setLineDash([4, 3]); g.lineWidth = 1;
    g.beginPath(); g.moveTo(x0, yHi); g.lineTo(x1, yHi); g.moveTo(x0, yLo); g.lineTo(x1, yLo); g.stroke(); g.setLineDash([]);
    // direction arrow from current price toward target
    const yP = c.series.priceToCoordinate(c.overlay.price);
    const yT = (yHi + yLo) / 2;
    if (yP != null && x1 - x0 > 30) {
      const xa = x0 + 8, xb = Math.min(x1 - 10, x0 + Math.max(30, (x1 - x0) * 0.6));
      g.strokeStyle = up ? "#16c784" : "#ea3943"; g.fillStyle = g.strokeStyle; g.lineWidth = 3;
      g.beginPath(); g.moveTo(xa, yP); g.lineTo(xb, yT); g.stroke();
      const ang = Math.atan2(yT - yP, xb - xa), s = 9;
      g.beginPath(); g.moveTo(xb, yT); g.lineTo(xb - s * Math.cos(ang - 0.45), yT - s * Math.sin(ang - 0.45)); g.lineTo(xb - s * Math.cos(ang + 0.45), yT - s * Math.sin(ang + 0.45)); g.closePath(); g.fill();
      g.font = "bold 13px sans-serif"; g.textAlign = "left";
      g.fillText((up ? "▲ UP " : "▼ DOWN ") + c.overlay.conf + "%", xa, up ? Math.min(yHi, yLo) - 6 : Math.max(yHi, yLo) + 16);
    }
  }

  /* ---------- live tick ---------- */
  let lastPreds = null, count = 0;
  function tick() {
    const A = adapter(); if (!A) return;
    const preds = M.computeAll(A);
    if (!preds) return;
    lastPreds = preds; count++;
    const now = Date.now();
    for (const H of HORIZONS) {
      const p = preds[H.key];
      const d = $("pd_" + H.key); d.textContent = p.dir === "UP" ? "▲ UP" : "▼ DOWN"; d.className = "pred-dir " + (p.dir === "UP" ? "up" : "down");
      $("pf_" + H.key).textContent = p.conf + "%";
      const bar = $("pb_" + H.key); bar.style.width = p.conf + "%"; bar.style.background = p.dir === "UP" ? "#16c784" : "#ea3943";
      $("pt_" + H.key).innerHTML = "Target <b>" + usd(p.target) + "</b> · range " + usd(p.lo) + " – " + usd(p.hi);
      $("pr_" + H.key).innerHTML = p.reasons.map((r) => "<li class='" + (r.side === "UP" ? "r-up" : "r-down") + "'>" + esc(r.text) + "</li>").join("");
      const w = hzWindow(H.key, now);
      $("pcd_" + H.key).textContent = "closes in " + countdown(w.end - now);
      const lk = server && server.horizons && server.horizons.pending && server.horizons.pending[H.key];
      $("pl_" + H.key).textContent = lk ? "Scored call: " + lk.dir + " at " + usd(lk.startPrice) + " (" + lk.conf + "%), locked " + clock(lk.recordedAt) + (lk.late ? " (started mid-window)" : "") : "Scored call: recorded by the server at the next window start";
      updateChart(H, p);
    }
    $("predUpdated").textContent = clock(now);
    $("predUpdated").dataset.count = count;
  }
  function hzWindow(H, now) {
    if (H.key === "15m") return M.window15(now);
    if (H.key === "24h") return M.windowDaily(now);
    const start = Math.floor(now / H.ms) * H.ms; return { start, end: start + H.ms };
  }

  /* ---------- accuracy + leaderboard from server ---------- */
  function renderServer() {
    const status = $("serverStatus");
    if (!server) { status.textContent = serverError ? "Server record unavailable right now (" + serverError + "). Retrying every minute." : "Loading server record…"; return; }
    status.textContent = "Shared server record · updated " + dt(server.generatedAt) + " · checked " + clock(serverFetchedAt) + " · refreshes every minute";
    // accuracy
    let tw = 0, tl = 0;
    $("accGrid").innerHTML = HORIZONS.map((H) => {
      const a = (server.horizons.accuracy && server.horizons.accuracy[H.key]) || { wins: 0, losses: 0 };
      tw += a.wins; tl += a.losses;
      const pct = a.wins + a.losses ? Math.round((100 * a.wins) / (a.wins + a.losses)) + "%" : "—";
      const p = server.horizons.pending && server.horizons.pending[H.key];
      const pend = p ? "Locked <b class='" + (p.dir === "UP" ? "up" : "down") + "'>" + p.dir + "</b> at " + usd(p.startPrice) + " · closes " + dt(p.end) + (p.late ? " · started mid-window" : "") : "Next lock at window start";
      return "<div class='acc-cell" + (H.star ? " star" : "") + "'><div class='acc-h'>" + H.short + (H.star ? " ★" : "") + "</div><div class='acc-wl'><span class='up'>" + a.wins + " W</span> · <span class='down'>" + a.losses + " L</span></div><div class='acc-pct'>" + pct + "</div><div class='acc-pend'>" + pend + "</div></div>";
    }).join("");
    $("accTotal").textContent = tw + " W · " + tl + " L" + (tw + tl ? " · " + Math.round((100 * tw) / (tw + tl)) + "%" : "");
    const hist = (server.horizons.recent || []).slice(0, 16);
    $("accHist").innerHTML = hist.length ? hist.map((x) => "<div class='acc-row'><span>" + esc((HORIZONS.find((h) => h.key === x.h) || {}).short) + "<br><small>" + dt(x.start) + "</small></span><span class='" + (x.dir === "UP" ? "up" : "down") + "'>" + x.dir + " " + x.conf + "%</span><span>" + usd(x.startPrice) + " → " + usd(x.endPrice) + "<br><small>" + esc(x.source) + "</small></span><span class='" + (x.outcome === "win" ? "up" : "down") + "'>" + x.outcome.toUpperCase() + "</span></div>").join("") : "<div class='note'>No graded calls yet. The first 15-minute result shows up after the next window closes and Kalshi settles it.</div>";
    renderLeaderboard(lbTab);
    if (lastPreds) tick();
  }

  let lbTab = "15m";
  const LB_CHARTS = { ema_1h: "ema-1h", ema_1d: "ema-daily", rsi_1h: "rsi-1h", rsi_1d: "rsi-daily" };
  function renderLeaderboard(tab) {
    lbTab = tab;
    document.querySelectorAll(".lb-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    if (!server) return;
    const L = server.leaderboard[tab];
    const rows = (L.rows || []).slice();
    const graded = L.graded || 0;
    $("lbNote").textContent = (server.notes && server.notes[tab]) || "";
    const win = (server.windows && server.windows[tab]) || (server.live ? { liveOnly: true, calls: server.live.calls } : null);
    $("lbCurrent").innerHTML = win && win.liveOnly ? "No call was locked for the current window (the logger started mid-window). Showing each indicator's live call right now." : win ? "Current window " + dt(win.start) + " → " + dt(win.end) + ": model locked <b class='" + (win.model.dir === "UP" ? "up" : "down") + "'>" + win.model.dir + "</b> " + win.model.conf + "% at " + usd(win.price) + (win.late ? " (started mid-window)" : "") : "No call recorded for the current window yet.";
    const best = rows.find((r) => r.n > 0);
    $("lbBody").innerHTML = rows.map((r, i) => {
      const isBest = best && r.n > 0 && r.hit === best.hit;
      const call = win && win.calls && win.calls[r.key];
      return "<tr class='" + (isBest ? "best" : "") + (r.key.indexOf("model") === 0 ? " model" : "") + "'><td>" + (r.n ? i + 1 : "—") + "</td><td>" + (LB_CHARTS[r.key] ? "<a class='lb-link' href='#" + LB_CHARTS[r.key] + "'>" + esc(r.name) + " ↓</a>" : esc(r.name)) + (isBest ? " <span class='best-tag'>BEST</span>" : "") + "</td><td class='" + (call ? (call.dir === "UP" ? "up" : "down") : "") + "'>" + (call ? call.dir : "—") + "</td><td class='up'>" + r.wins + "</td><td class='down'>" + r.losses + "</td><td><b>" + (r.hit == null ? "—" : r.hit + "%") + "</b></td></tr>";
    }).join("");
    $("lbCount").textContent = graded + (graded === 1 ? " window graded" : " windows graded");
    const rec = L.recent || [];
    $("lbRecent").innerHTML = rec.length ? rec.slice(0, 12).map((e) => "<div class='acc-row'><span>" + dt(e.start) + "</span><span class='" + (e.model.dir === "UP" ? "up" : "down") + "'>model " + e.model.dir + "</span><span>Kalshi: <b class='" + (e.result === "UP" ? "up" : "down") + "'>" + e.result + "</b> · " + usd(e.settle) + (e.prevSettle ? " vs " + usd(e.prevSettle) : e.strike ? " vs " + usd(e.strike) : "") + "</span><span class='" + (e.grades["model" + tab] === "win" ? "up" : "down") + "'>" + (e.grades["model" + tab] || "").toUpperCase() + "</span></div>").join("") + "<div class='note'>Source: " + esc(rec[0].source) + "</div>" : "<div class='note'>No graded windows yet.</div>";
  }

  /* ---------- panel open/close ---------- */
  function setOpen(open) {
    $("predictions").hidden = !open;
    $("predBtn").setAttribute("aria-expanded", String(open));
    $("predArrow").textContent = open ? "▲" : "▼";
    try { localStorage.setItem("blc_pred_open", open ? "1" : "0"); } catch {}
    if (open) { tick(); Object.values(charts).forEach((c) => c.chart.timeScale()); }
  }
  $("predBtn").addEventListener("click", () => { const open = $("predictions").hidden; setOpen(open); if (open) $("predictions").scrollIntoView({ behavior: "smooth", block: "start" }); });
  $("predJump").addEventListener("click", (e) => { e.preventDefault(); setOpen(true); $("predictions").scrollIntoView({ behavior: "smooth", block: "start" }); });
  document.querySelectorAll(".lb-tab").forEach((b) => b.addEventListener("click", () => renderLeaderboard(b.dataset.tab)));

  buildCards();
  let openPref = "1"; try { openPref = localStorage.getItem("blc_pred_open") || "1"; } catch {}
  setOpen(openPref === "1");
  fetchServer();
  setInterval(fetchServer, 60000);
  setInterval(tick, 3000);
  setInterval(() => {
    const now = Date.now();
    for (const H of HORIZONS) { const el = $("pcd_" + H.key); if (el && lastPreds) { const w = hzWindow(H, now); el.textContent = "closes in " + countdown(w.end - now); } }
  }, 1000);
  window.__blcPredict = { open: () => setOpen(true), server: () => server, preds: () => lastPreds, charts };
})();
