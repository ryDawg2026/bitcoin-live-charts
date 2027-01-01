/* Bitcoin Live Charts — public, read-only. Streams Coinbase BTC-USD (fallback: Binance public market data). */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const UP = "#16c784", DOWN = "#ea3943";
  const fmt = (n, d = 2) => (n == null || !isFinite(n)) ? "—" : Number(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  const usd = (n) => (n == null || !isFinite(n)) ? "—" : "$" + fmt(n, 2);
  const clock = (ms) => new Date(ms).toLocaleTimeString("en-US", { hour12: false });

  const state = { source: null, lastMsg: 0, lastPrice: null, open24: null, tradesSeen: 0, ticks: 0 };

  /* ---------- charts ---------- */
  const baseOpts = {
    layout: { background: { type: "solid", color: "transparent" }, textColor: "#9fb0c9", fontSize: 11 },
    grid: { vertLines: { color: "rgba(255,255,255,0.04)" }, horzLines: { color: "rgba(255,255,255,0.04)" } },
    rightPriceScale: { borderColor: "#1f2b40" },
    timeScale: { borderColor: "#1f2b40", timeVisible: true, secondsVisible: false, rightOffset: 3 },
    crosshair: { mode: 0 },
    handleScroll: { vertTouchDrag: false },
  };
  const TZ = undefined; // browser local time
  const tToDate = (t) => new Date((typeof t === "number" ? t : Date.UTC(t.year, t.month - 1, t.day)) * 1000);
  const localTime = {
    localization: {
      timeFormatter: (t) => { const d = tToDate(t); return d.toLocaleDateString("en-US", { month: "short", day: "numeric" }) + " " + d.toLocaleTimeString("en-US", { hour12: false }); },
    },
  };
  const tickFmt = (t, type) => {
    const d = tToDate(t);
    if (type === 0) return String(d.getFullYear());
    if (type === 1) return d.toLocaleDateString("en-US", { month: "short" });
    if (type === 2) return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    const hm = d.toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit" });
    return type === 4 ? hm + ":" + String(d.getSeconds()).padStart(2, "0") : hm;
  };
  function mkChart(id, extra) {
    const el = $(id);
    const c = LightweightCharts.createChart(el, Object.assign({}, baseOpts, localTime, extra || {}, { timeScale: Object.assign({}, baseOpts.timeScale, (extra && extra.timeScale) || {}, { tickMarkFormatter: tickFmt }), width: el.clientWidth, height: el.clientHeight }));
    new ResizeObserver(() => c.applyOptions({ width: el.clientWidth, height: el.clientHeight })).observe(el);
    return c;
  }
  const TFS = [
    { key: "1m", sec: 60 }, { key: "5m", sec: 300 }, { key: "15m", sec: 900 },
    { key: "1h", sec: 3600 }, { key: "4h", sec: 14400 }, { key: "1d", sec: 86400 },
  ];
  const candles = {};
  for (const tf of TFS) {
    const chart = mkChart("c" + tf.key, { timeScale: Object.assign({}, baseOpts.timeScale, { secondsVisible: false }) });
    const series = chart.addCandlestickSeries({ upColor: UP, downColor: DOWN, borderVisible: false, wickUpColor: UP, wickDownColor: DOWN, priceFormat: { type: "price", precision: 0, minMove: 1 } });
    candles[tf.key] = { tf, chart, series, data: [], vol: [] };
  }
  const tickChart = mkChart("tickChart", { timeScale: Object.assign({}, baseOpts.timeScale, { secondsVisible: true }) });
  const tickSeries = tickChart.addLineSeries({ color: "#f7931a", lineWidth: 2, priceFormat: { type: "price", precision: 2, minMove: 0.01 }, lastValueVisible: true });
  let tickData = [];

  const volChart = mkChart("volChart");
  const volSeries = volChart.addHistogramSeries({ priceFormat: { type: "volume" }, priceLineVisible: false });

  const rsiChart = mkChart("rsiChart", { rightPriceScale: { borderColor: "#1f2b40", scaleMargins: { top: 0.1, bottom: 0.1 } } });
  const rsiSeries = rsiChart.addLineSeries({ color: "#b388ff", lineWidth: 2, priceFormat: { type: "price", precision: 1, minMove: 0.1 } });
  rsiSeries.createPriceLine({ price: 70, color: "rgba(234,57,67,.6)", lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: "70" });
  rsiSeries.createPriceLine({ price: 30, color: "rgba(22,199,132,.6)", lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: "30" });

  const macdChart = mkChart("macdChart");
  const macdHist = macdChart.addHistogramSeries({ priceLineVisible: false, priceFormat: { type: "price", precision: 1, minMove: 0.1 } });
  const macdLine = macdChart.addLineSeries({ color: "#4aa3ff", lineWidth: 2, priceLineVisible: false, priceFormat: { type: "price", precision: 1, minMove: 0.1 } });
  const macdSig = macdChart.addLineSeries({ color: "#f5a623", lineWidth: 2, priceLineVisible: false, priceFormat: { type: "price", precision: 1, minMove: 0.1 } });

  const domChart = mkChart("domChart", { timeScale: Object.assign({}, baseOpts.timeScale, { secondsVisible: true }) });
  const domSeries = domChart.addAreaSeries({ lineColor: "#f7931a", topColor: "rgba(247,147,26,.35)", bottomColor: "rgba(247,147,26,0)", lineWidth: 2, priceFormat: { type: "price", precision: 3, minMove: 0.001 } });
  const fngChart = mkChart("fngChart", { timeScale: Object.assign({}, baseOpts.timeScale, { timeVisible: false }) });
  const fngSeries = fngChart.addHistogramSeries({ priceLineVisible: false });

  /* ---------- indicators ---------- */
  function ema(vals, n) {
    const k = 2 / (n + 1), out = []; let e = null;
    for (let i = 0; i < vals.length; i++) { e = e == null ? vals[i] : vals[i] * k + e * (1 - k); out.push(e); }
    return out;
  }
  function rsiArr(closes, n = 14) {
    const out = new Array(closes.length).fill(null);
    if (closes.length <= n) return out;
    let g = 0, l = 0;
    for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) g += d; else l -= d; }
    g /= n; l /= n;
    out[n] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
    for (let i = n + 1; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      g = (g * (n - 1) + (d > 0 ? d : 0)) / n; l = (l * (n - 1) + (d < 0 ? -d : 0)) / n;
      out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
    }
    return out;
  }
  function recomputeIndicators(full) {
    const c = candles["1m"]; const data = c.data; if (data.length < 30) return;
    const closes = data.map((d) => d.close);
    const r = rsiArr(closes);
    const e12 = ema(closes, 12), e26 = ema(closes, 26);
    const macd = closes.map((_, i) => e12[i] - e26[i]);
    const sig = ema(macd, 9);
    const rsiPts = [], mPts = [], sPts = [], hPts = [];
    for (let i = 0; i < data.length; i++) {
      const t = data[i].time;
      if (r[i] != null && i >= 14) rsiPts.push({ time: t, value: r[i] });
      if (i >= 26) { mPts.push({ time: t, value: macd[i] }); sPts.push({ time: t, value: sig[i] }); const h = macd[i] - sig[i]; hPts.push({ time: t, value: h, color: h >= 0 ? "rgba(22,199,132,.6)" : "rgba(234,57,67,.6)" }); }
    }
    if (full) { rsiSeries.setData(rsiPts); macdLine.setData(mPts); macdSig.setData(sPts); macdHist.setData(hPts); rsiChart.timeScale().scrollToRealTime(); macdChart.timeScale().scrollToRealTime(); }
    else {
      if (rsiPts.length) rsiSeries.update(rsiPts[rsiPts.length - 1]);
      if (mPts.length) { macdLine.update(mPts[mPts.length - 1]); macdSig.update(sPts[sPts.length - 1]); macdHist.update(hPts[hPts.length - 1]); }
    }
    const rv = r[r.length - 1];
    if (rv != null) { const tag = rv >= 70 ? " · Overbought" : rv <= 30 ? " · Oversold" : ""; $("rsiVal").textContent = rv.toFixed(1) + tag; $("rsiVal").style.color = rv >= 70 ? DOWN : rv <= 30 ? UP : ""; }
    if (mPts.length) { const m = macd[macd.length - 1]; $("macdVal").textContent = m.toFixed(1) + (m >= sig[sig.length - 1] ? " · bullish" : " · bearish"); }
  }
  function refreshVolume(full) {
    const c = candles["1m"];
    const pts = c.data.map((d, i) => ({ time: d.time, value: c.vol[i] || 0, color: d.close >= d.open ? "rgba(22,199,132,.7)" : "rgba(234,57,67,.7)" }));
    if (full) { volSeries.setData(pts); volChart.timeScale().scrollToRealTime(); }
    else if (pts.length) volSeries.update(pts[pts.length - 1]);
    if (pts.length) $("volLast").textContent = fmt(pts[pts.length - 1].value, 3) + " BTC";
  }

  /* ---------- candle history ---------- */
  async function cbCandles(gran, startSec, endSec) {
    const u = "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=" + gran + "&start=" + new Date(startSec * 1000).toISOString() + "&end=" + new Date(endSec * 1000).toISOString();
    const r = await fetch(u); if (!r.ok) throw new Error("cb " + r.status);
    return (await r.json()).map((k) => ({ time: k[0], low: k[1], high: k[2], open: k[3], close: k[4], vol: k[5] }));
  }
  async function loadHistory(tf) {
    const now = Math.floor(Date.now() / 1000);
    let rows = [];
    if (tf.sec <= 86400 && tf.key !== "4h") {
      rows = await cbCandles(tf.sec, now - tf.sec * 300, now);
    } else {
      // 4h: build from 1h candles (Coinbase has no 4h granularity); max 300 hourly candles per request
      const h = await cbCandles(3600, now - 3600 * 299, now);
      const groups = new Map();
      for (const k of h.sort((a, b) => a.time - b.time)) { const b = Math.floor(k.time / 14400) * 14400; if (!groups.has(b)) groups.set(b, []); groups.get(b).push(k); }
      rows = [...groups.entries()].map(([b, arr]) => ({ time: b, open: arr[0].open, close: arr[arr.length - 1].close, high: Math.max(...arr.map((x) => x.high)), low: Math.min(...arr.map((x) => x.low)), vol: arr.reduce((s, x) => s + x.vol, 0) }));
    }
    rows.sort((a, b) => a.time - b.time);
    const seen = new Set(); rows = rows.filter((r) => (seen.has(r.time) ? false : (seen.add(r.time), true)));
    const c = candles[tf.key];
    // merge any live candles that arrived meanwhile
    const live = c.data.filter((d) => rows.length && d.time >= rows[rows.length - 1].time);
    c.data = rows; c.vol = rows.map((r) => r.vol);
    for (const l of live) {
      const last = c.data[c.data.length - 1];
      if (l.time === last.time) { last.high = Math.max(last.high, l.high); last.low = Math.min(last.low, l.low); last.close = l.close; }
      else if (l.time > last.time) { c.data.push(l); c.vol.push(0); }
    }
    c.series.setData(c.data.map((d) => ({ time: d.time, open: d.open, high: d.high, low: d.low, close: d.close })));
    c.chart.timeScale().scrollToRealTime();
    if (tf.key === "1m") { refreshVolume(true); recomputeIndicators(true); }
  }
  async function loadAllHistory() {
    await Promise.all(TFS.map((tf) => loadHistory(tf).catch((e) => console.warn("history", tf.key, e))));
  }

  function applyTradeToCandles(tSec, price, size) {
    for (const tf of TFS) {
      const c = candles[tf.key];
      const b = Math.floor(tSec / tf.sec) * tf.sec;
      let last = c.data[c.data.length - 1];
      if (!last) { last = { time: b, open: price, high: price, low: price, close: price }; c.data.push(last); c.vol.push(size); }
      else if (b > last.time) { last = { time: b, open: last.close, high: Math.max(last.close, price), low: Math.min(last.close, price), close: price }; c.data.push(last); c.vol.push(size); if (c.data.length > 1500) { c.data.shift(); c.vol.shift(); } }
      else if (b === last.time) { last.high = Math.max(last.high, price); last.low = Math.min(last.low, price); last.close = price; c.vol[c.vol.length - 1] = (c.vol[c.vol.length - 1] || 0) + size; }
      else continue;
      c.series.update({ time: last.time, open: last.open, high: last.high, low: last.low, close: last.close });
      $("c" + tf.key + "Px").textContent = usd(last.close);
    }
    refreshVolume(false);
    recomputeIndicators(false);
  }

  /* ---------- ticker ---------- */
  let flashTimer = null;
  function setPrice(p, tMs) {
    if (!isFinite(p)) return;
    const el = $("price");
    if (state.lastPrice != null && p !== state.lastPrice) {
      el.classList.remove("flash-up", "flash-down");
      el.classList.add(p > state.lastPrice ? "flash-up" : "flash-down");
      clearTimeout(flashTimer); flashTimer = setTimeout(() => el.classList.remove("flash-up", "flash-down"), 700);
    }
    state.lastPrice = p;
    el.textContent = usd(p);
    document.title = usd(p) + " · Bitcoin Live Charts";
    if (state.open24) {
      const d = p - state.open24, pct = (d / state.open24) * 100;
      const c = $("chg"); c.textContent = (d >= 0 ? "▲ +" : "▼ ") + fmt(d, 2) + " (" + (pct >= 0 ? "+" : "") + pct.toFixed(2) + "%) 24h";
      c.className = "chg " + (d >= 0 ? "up" : "down");
    }
    markLive(tMs || Date.now());
  }
  function markLive(tMs) { state.lastMsg = Date.now(); $("lastUpdated").textContent = clock(tMs); }
  setInterval(() => {
    const age = Date.now() - state.lastMsg;
    const dot = $("liveDot");
    if (!state.lastMsg) return;
    if (age < 15000) { dot.className = "dot on"; $("liveText").textContent = "LIVE"; }
    else if (age < 60000) { dot.className = "dot off"; $("liveText").textContent = "Quiet " + Math.round(age / 1000) + "s"; }
    else { dot.className = "dot dead"; $("liveText").textContent = "Reconnecting…"; }
  }, 1000);

  async function loadStats() {
    try {
      const r = await fetch("https://api.exchange.coinbase.com/products/BTC-USD/stats"); const s = await r.json();
      state.open24 = +s.open; $("op").textContent = usd(+s.open); $("hi").textContent = usd(+s.high); $("lo").textContent = usd(+s.low);
      $("vol").textContent = fmt(+s.volume, 0) + " BTC";
      if (state.lastPrice) setPrice(state.lastPrice);
    } catch (e) { console.warn("stats", e); }
  }

  /* ---------- trades feed + tick line ---------- */
  const tradesEl = $("tradesList");
  let tradeTimes = [];
  const recentTrades = [];
  function onTrade(tMs, price, size, takerSide) {
    state.tradesSeen++;
    applyTradeToCandles(Math.floor(tMs / 1000), price, size);
    setPrice(price, tMs);
    // tick line: strictly increasing times
    let t = tMs / 1000;
    const lt = tickData.length ? tickData[tickData.length - 1].time : 0;
    if (t <= lt) t = lt + 0.001;
    tickData.push({ time: t, value: price });
    if (tickData.length > 600) { tickData.shift(); tickSeries.setData(tickData); } else tickSeries.update({ time: t, value: price });
    state.ticks++; $("tickCount").textContent = state.ticks + " ticks";
    const row = document.createElement("div");
    row.className = "tr new " + (takerSide === "buy" ? "up" : "down");
    row.innerHTML = "<span>" + clock(tMs) + "</span><span>" + fmt(price, 2) + "</span><span>" + (takerSide === "buy" ? "▲ " : "▼ ") + (size < 0.0001 ? size.toFixed(8) : size.toFixed(4)) + "</span>";
    tradesEl.prepend(row);
    while (tradesEl.children.length > 40) tradesEl.removeChild(tradesEl.lastChild);
    tradeTimes.push(Date.now());
    recentTrades.push({ t: tMs, p: price, s: size, side: takerSide }); if (recentTrades.length > 1000) recentTrades.shift();
  }
  setInterval(() => { const cut = Date.now() - 60000; tradeTimes = tradeTimes.filter((x) => x > cut); $("tradeRate").textContent = tradeTimes.length + " trades/min"; }, 1000);

  /* ---------- order book ---------- */
  const bids = new Map(), asks = new Map();
  let wsBookSeen = false;
  function uncross() {
    if (!bids.size || !asks.size) return;
    const bb = Math.max(...bids.keys());
    for (const p of [...asks.keys()]) if (p <= bb) asks.delete(p);
    if (!asks.size) return;
    const ba = Math.min(...asks.keys());
    for (const p of [...bids.keys()]) if (p >= ba) bids.delete(p);
  }
  function setLevel(side, price, size) { const m = side === "buy" ? bids : asks; if (size <= 0) m.delete(price); else m.set(price, size); }
  function sortedBook() {
    const b = [...bids.entries()].sort((a, c) => c[0] - a[0]);
    const a = [...asks.entries()].sort((x, y) => x[0] - y[0]);
    return { b, a };
  }
  let bookDirty = true;
  function drawDepth() {
    if (!bookDirty) return; bookDirty = false;
    uncross();
    const { b, a } = sortedBook(); if (!b.length || !a.length) return;
    const bb = b[0][0], ba = a[0][0], mid = (bb + ba) / 2;
    $("bid").textContent = usd(bb); $("ask").textContent = usd(ba);
    $("spread").textContent = "spread $" + fmt(ba - bb, 2);
    const range = mid * 0.004; // ±0.4%
    const cb = []; let cum = 0; for (const [p, s] of b) { if (p < mid - range) break; cum += s; cb.push([p, cum]); }
    const ca = []; cum = 0; for (const [p, s] of a) { if (p > mid + range) break; cum += s; ca.push([p, cum]); }
    const cv = $("depthCanvas"), dpr = window.devicePixelRatio || 1;
    const W = cv.clientWidth, H = cv.clientHeight; if (!W || !H) return;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    const padB = 18, h = H - padB;
    const maxC = Math.max(cb.length ? cb[cb.length - 1][1] : 0, ca.length ? ca[ca.length - 1][1] : 0, 0.001) * 1.08;
    const x = (p) => ((p - (mid - range)) / (2 * range)) * W;
    const y = (c) => h - (c / maxC) * (h - 6);
    function area(arr, color, fill, leftEdge) {
      if (!arr.length) return;
      g.beginPath(); g.moveTo(leftEdge ? 0 : W, h);
      let prevY = h;
      for (const [p, c] of arr) { const px = x(p); g.lineTo(px, prevY); g.lineTo(px, y(c)); prevY = y(c); }
      g.lineTo(leftEdge ? 0 : W, prevY); g.closePath(); g.fillStyle = fill; g.fill();
      g.beginPath(); prevY = h; let first = true;
      for (const [p, c] of arr) { const px = x(p); if (first) { g.moveTo(px, h); first = false; } g.lineTo(px, prevY); g.lineTo(px, y(c)); prevY = y(c); }
      g.strokeStyle = color; g.lineWidth = 2; g.stroke();
    }
    area(cb, UP, "rgba(22,199,132,.22)", true);
    area(ca, DOWN, "rgba(234,57,67,.22)", false);
    g.strokeStyle = "rgba(255,255,255,.25)"; g.setLineDash([4, 4]); g.beginPath(); g.moveTo(W / 2, 0); g.lineTo(W / 2, h); g.stroke(); g.setLineDash([]);
    g.fillStyle = "#9fb0c9"; g.font = "11px sans-serif";
    g.textAlign = "left"; g.fillText(usd(mid - range), 2, H - 4);
    g.textAlign = "center"; g.fillStyle = "#e8eef8"; g.fillText(usd(mid), W / 2, H - 4);
    g.textAlign = "right"; g.fillStyle = "#9fb0c9"; g.fillText(usd(mid + range), W - 2, H - 4);
    g.textAlign = "left"; g.fillText(fmt(maxC, 1) + " BTC", 4, 12);
    // lists
    const n = 8; const mb = Math.max(...b.slice(0, n).map((r) => r[1]), ...a.slice(0, n).map((r) => r[1]), 1e-9);
    $("bidsList").innerHTML = b.slice(0, n).map(([p, s]) => '<div class="bk-row b"><i style="width:' + (s / mb * 100).toFixed(1) + '%"></i><span class="up">' + fmt(p, 2) + "</span><span>" + s.toFixed(4) + "</span></div>").join("");
    $("asksList").innerHTML = a.slice(0, n).map(([p, s]) => '<div class="bk-row a"><i style="width:' + (s / mb * 100).toFixed(1) + '%"></i><span class="down">' + fmt(p, 2) + "</span><span>" + s.toFixed(4) + "</span></div>").join("");
  }
  setInterval(drawDepth, 250);
  window.addEventListener("resize", () => { bookDirty = true; });

  async function loadBookSnapshot() {
    try {
      const r = await fetch("https://api.exchange.coinbase.com/products/BTC-USD/book?level=2"); const d = await r.json();
      if (wsBookSeen) return;
      bids.clear(); asks.clear();
      for (const [p, s] of d.bids) bids.set(+p, +s);
      for (const [p, s] of d.asks) asks.set(+p, +s);
      bookDirty = true;
    } catch (e) { console.warn("book", e); }
  }

  /* ---------- websockets ---------- */
  let ws = null, mode = null, retry = 0, watchdog = null;
  function connectCoinbase() {
    mode = "coinbase";
    $("sourceText").textContent = "Coinbase BTC-USD";
    ws = new WebSocket("wss://ws-feed.exchange.coinbase.com");
    const opened = Date.now();
    ws.onopen = () => { retry = 0; ws.send(JSON.stringify({ type: "subscribe", product_ids: ["BTC-USD"], channels: ["ticker", "matches", "level2_batch", "heartbeat"] })); loadBookSnapshot(); };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === "ticker") {
        if (m.open_24h) { state.open24 = +m.open_24h; $("op").textContent = usd(+m.open_24h); }
        if (m.high_24h) $("hi").textContent = usd(+m.high_24h);
        if (m.low_24h) $("lo").textContent = usd(+m.low_24h);
        if (m.volume_24h) $("vol").textContent = fmt(+m.volume_24h, 0) + " BTC";
        if (m.best_bid) $("bid").textContent = usd(+m.best_bid);
        if (m.best_ask) $("ask").textContent = usd(+m.best_ask);
        setPrice(+m.price, m.time ? Date.parse(m.time) : Date.now());
      } else if (m.type === "match" || m.type === "last_match") {
        // m.side is the maker side; taker is the opposite
        onTrade(m.time ? Date.parse(m.time) : Date.now(), +m.price, +m.size, m.side === "sell" ? "buy" : "sell");
      } else if (m.type === "snapshot") {
        wsBookSeen = true;
        bids.clear(); asks.clear();
        for (const [p, s] of m.bids) bids.set(+p, +s);
        for (const [p, s] of m.asks) asks.set(+p, +s);
        bookDirty = true;
      } else if (m.type === "l2update") {
        for (const [side, p, s] of m.changes) setLevel(side, +p, +s);
        bookDirty = true; markLive(Date.now());
      } else if (m.type === "heartbeat") { markLive(Date.now()); }
    };
    ws.onerror = () => {};
    ws.onclose = () => { scheduleReconnect(Date.now() - opened < 4000); };
  }
  function connectBinance() {
    mode = "binance";
    $("sourceText").textContent = "Binance BTC/USDT (backup)";
    ws = new WebSocket("wss://data-stream.binance.vision/stream?streams=btcusdt@trade/btcusdt@ticker/btcusdt@depth20@1000ms");
    ws.onopen = () => { retry = 0; };
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      const d = m.data || {};
      if (m.stream === "btcusdt@trade") onTrade(d.T || Date.now(), +d.p, +d.q, d.m ? "sell" : "buy");
      else if (m.stream === "btcusdt@ticker") { state.open24 = +d.o; $("op").textContent = usd(+d.o); $("hi").textContent = usd(+d.h); $("lo").textContent = usd(+d.l); $("vol").textContent = fmt(+d.v, 0) + " BTC"; setPrice(+d.c, d.E); }
      else if (m.stream && m.stream.startsWith("btcusdt@depth20")) {
        bids.clear(); asks.clear();
        for (const [p, s] of d.bids || []) bids.set(+p, +s);
        for (const [p, s] of d.asks || []) asks.set(+p, +s);
        bookDirty = true; markLive(Date.now());
      }
    };
    ws.onclose = () => { scheduleReconnect(false); };
  }
  let reconnectTimer = null;
  function scheduleReconnect(coinbaseFailedFast) {
    clearTimeout(reconnectTimer);
    const useBinance = coinbaseFailedFast || retry >= 2;
    retry++;
    reconnectTimer = setTimeout(() => (useBinance && mode === "coinbase" ? connectBinance() : mode === "binance" && retry > 4 ? (retry = 0, connectCoinbase()) : mode === "binance" ? connectBinance() : connectCoinbase()), Math.min(1000 * retry, 8000));
  }
  // watchdog: if nothing for 45s, reconnect
  setInterval(() => { if (state.lastMsg && Date.now() - state.lastMsg > 45000 && ws) { try { ws.close(); } catch {} } }, 5000);
  // if coinbase never delivers within 8s, fall back
  setTimeout(() => { if (!state.lastMsg) { try { ws && ws.close(); } catch {} setTimeout(connectBinance, 300); } }, 8000);

  /* ---------- dominance + fear & greed ---------- */
  const domPts = [];
  async function loadDominance() {
    try {
      const r = await fetch("https://api.coingecko.com/api/v3/global", { cache: "no-store" }); const d = (await r.json()).data;
      const v = d.market_cap_percentage.btc;
      $("domVal").textContent = v.toFixed(2) + "%";
      let t = Math.floor(Date.now() / 1000);
      if (domPts.length && t <= domPts[domPts.length - 1].time) t = domPts[domPts.length - 1].time + 1;
      domPts.push({ time: t, value: v }); if (domPts.length > 300) domPts.shift();
      domSeries.setData(domPts); domChart.timeScale().fitContent();
      $("domNote").textContent = "Bitcoin's share of the total crypto market. Source: CoinGecko · checked " + clock(Date.now()) + " (re-checked every 20s).";
    } catch (e) { $("domNote").textContent = "Bitcoin dominance unavailable right now (CoinGecko). Retrying…"; }
  }
  function drawGauge(v) {
    const cv = $("gauge"), dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight; if (!W) return;
    cv.width = W * dpr; cv.height = H * dpr; const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
    const cx = W / 2, cy = H - 8, R = Math.min(W / 2 - 16, H - 24);
    const grad = g.createLinearGradient(cx - R, 0, cx + R, 0); grad.addColorStop(0, DOWN); grad.addColorStop(0.5, "#f5a623"); grad.addColorStop(1, UP);
    g.lineWidth = 16; g.lineCap = "round"; g.strokeStyle = grad; g.beginPath(); g.arc(cx, cy, R, Math.PI, 2 * Math.PI); g.stroke();
    if (v != null) {
      const ang = Math.PI + (v / 100) * Math.PI;
      g.strokeStyle = "#fff"; g.lineWidth = 3; g.beginPath(); g.moveTo(cx + Math.cos(ang) * (R - 14), cy + Math.sin(ang) * (R - 14)); g.lineTo(cx + Math.cos(ang) * (R + 12), cy + Math.sin(ang) * (R + 12)); g.stroke();
    }
    g.fillStyle = "#8b9bb4"; g.font = "11px sans-serif"; g.textAlign = "left"; g.fillText("0 Fear", 4, H - 2); g.textAlign = "right"; g.fillText("Greed 100", W - 4, H - 2);
  }
  async function loadFng() {
    try {
      const r = await fetch("https://api.alternative.me/fng/?limit=30", { cache: "no-store" }); const d = (await r.json()).data;
      const v = +d[0].value; $("fngNum").textContent = v; $("fngLabel").textContent = d[0].value_classification; $("fngVal").textContent = v + " · " + d[0].value_classification;
      drawGauge(v);
      const pts = d.slice().reverse().map((x) => ({ time: +x.timestamp, value: +x.value, color: +x.value < 45 ? "rgba(234,57,67,.7)" : +x.value > 55 ? "rgba(22,199,132,.7)" : "rgba(245,166,35,.7)" }));
      fngSeries.setData(pts); fngChart.timeScale().fitContent();
      $("fngNote").textContent = "0 = extreme fear, 100 = extreme greed. Last 30 days shown. Source: alternative.me (daily) · checked " + clock(Date.now()) + ".";
    } catch (e) { $("fngNote").textContent = "Fear & Greed unavailable right now. Retrying…"; }
  }
  window.addEventListener("resize", () => { const t = $("fngNum").textContent; drawGauge(t === "—" ? null : +t); });

  /* ---------- TradingView official embed ---------- */
  (function () {
    const s = document.createElement("script");
    s.src = "https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js"; s.async = true;
    s.text = JSON.stringify({ autosize: true, symbol: "BITSTAMP:BTCUSD", interval: "15", timezone: "America/Los_Angeles", theme: "dark", style: "1", locale: "en", allow_symbol_change: true, hide_side_toolbar: window.innerWidth < 760, withdateranges: true, support_host: "https://www.tradingview.com" });
    document.querySelector("#tvWrap .tradingview-widget-container").appendChild(s);
  })();

  /* ---------- go ---------- */
  loadStats(); setInterval(loadStats, 60000);
  loadAllHistory(); setInterval(loadAllHistory, 5 * 60000);
  loadBookSnapshot();
  loadDominance(); setInterval(loadDominance, 20000);
  loadFng(); setInterval(loadFng, 10 * 60000);
  connectCoinbase();
  document.addEventListener("visibilitychange", () => { if (!document.hidden && state.lastMsg && Date.now() - state.lastMsg > 30000 && ws) { try { ws.close(); } catch {} } });

  // expose a tiny debug hook for automated checks
  // data access for the Predictions panel
  window.__blcData = {
    price: () => state.lastPrice,
    candles: (k) => candles[k] ? { data: candles[k].data, vol: candles[k].vol } : null,
    trades: () => recentTrades,
    book: () => { uncross(); return sortedBook(); },
    fng: () => { const v = $("fngNum").textContent; return v === "—" ? null : { value: +v, label: $("fngLabel").textContent }; },
    dominance: () => domPts.slice(),
    source: () => state.source,
  };
  window.__blc = { state, candles, get tickLen() { return tickData.length; }, book: () => ({ bids: bids.size, asks: asks.size }), mode: () => mode };
})();
