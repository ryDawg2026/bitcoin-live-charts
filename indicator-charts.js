/* Live leaderboard indicator charts and direct-link scrolling. Calculations come from the shared model.js. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const M = window.BLCModel;
  const UP = "#16c784", DOWN = "#ea3943";
  const DEFS = [
    { id: "ema-1h", tf: "1h", kind: "ema", ind: "ema_1h" },
    { id: "ema-daily", tf: "1d", kind: "ema", ind: "ema_1d" },
    { id: "rsi-1h", tf: "1h", kind: "rsi", ind: "rsi_1h" },
    { id: "rsi-daily", tf: "1d", kind: "rsi", ind: "rsi_1d" },
  ];
  const charts = {};

  function timeLabel(tf, t, type) {
    const d = new Date(t * 1000);
    if (tf === "1d" || type <= 2) {
      const o = { month: "short", day: "numeric" };
      if (tf === "1d") o.timeZone = "UTC";
      
      return d.toLocaleDateString("en-US", o);
    }
    return d.toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit" });
  }

  for (const def of DEFS) {
    const el = $("chart-" + def.id);
    const chart = LightweightCharts.createChart(el, {
      width: el.clientWidth, height: el.clientHeight,
      layout: { background: { type: "solid", color: "transparent" }, textColor: "#9fb0c9", fontSize: 12 },
      grid: { vertLines: { color: "rgba(255,255,255,0.04)" }, horzLines: { color: "rgba(255,255,255,0.04)" } },
      rightPriceScale: { borderColor: "#1f2b40" },
      timeScale: { borderColor: "#1f2b40", timeVisible: def.tf !== "1d", secondsVisible: false, rightOffset: 3, tickMarkFormatter: (t, type) => timeLabel(def.tf, t, type) },
      localization: { timeFormatter: (t) => timeLabel(def.tf, t, 3) },
      handleScroll: { vertTouchDrag: false },
    });
    new ResizeObserver(() => chart.applyOptions({ width: el.clientWidth, height: el.clientHeight })).observe(el);
    const c = { def, chart, fitted: false, sig: "" };
    if (def.kind === "ema") {
      c.price = chart.addCandlestickSeries({ upColor: UP, downColor: DOWN, borderVisible: false, wickUpColor: UP, wickDownColor: DOWN, priceFormat: { type: "price", precision: 0, minMove: 1 } });
      c.fast = chart.addLineSeries({ color: "#4aa3ff", lineWidth: 2, priceLineVisible: false, lastValueVisible: false, priceFormat: { type: "price", precision: 0, minMove: 1 } });
      c.slow = chart.addLineSeries({ color: "#f5a623", lineWidth: 2, priceLineVisible: false, lastValueVisible: false, priceFormat: { type: "price", precision: 0, minMove: 1 } });
    } else {
      c.rsi = chart.addLineSeries({
        color: "#b388ff", lineWidth: 2, priceLineVisible: false,
        priceFormat: { type: "price", precision: 1, minMove: 0.1 },
        autoscaleInfoProvider: (orig) => {
          const r = orig(); if (!r) return r;
          return { priceRange: { minValue: Math.min(r.priceRange.minValue, 20), maxValue: Math.max(r.priceRange.maxValue, 80) }, margins: r.margins };
        },
      });
      c.rsi.createPriceLine({ price: 70, color: "rgba(234,57,67,.75)", lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: "" });
      c.rsi.createPriceLine({ price: 30, color: "rgba(22,199,132,.75)", lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: "" });
    }
    charts[def.id] = c;
  }

  function adapter() {
    const D = window.__blcData;
    return { now: () => Date.now(), price: D.price, candles: D.candles, trades: D.trades, book: D.book, fng: D.fng, dominance: D.dominance };
  }

  function render() {
    if (!window.__blcData) return;
    const D = adapter();
    for (const def of DEFS) {
      const c = charts[def.id];
      const cd = D.candles(def.tf);
      const data = cd && cd.data;
      if (!data || data.length < 25) continue;
      const closes = data.map((d) => d.close);
      const last = data[data.length - 1];
      const sig = [data.length, data[0].time, last.time, last.open, last.high, last.low, last.close].join("|") + "|" + closes[closes.length - 2];
      const trend = M.trendSignal(D, def.tf);
      const rsi = M.rsiSignal(D, def.tf);
      const score = def.kind === "ema" ? (trend ? trend.emaScore : null) : (rsi ? rsi.score : null);
      if (score != null) {
        const dir = score >= 0 ? "UP" : "DOWN";
        const label = $("label-" + def.id);
        label.textContent = (def.kind === "rsi" ? rsi.rsi.toFixed(1) + " · " : "") + (dir === "UP" ? "▲ UP" : "▼ DOWN");
        label.className = "ind-call " + (dir === "UP" ? "up" : "down");
      }
      if (sig !== c.sig || c.source !== data) {
        const replaced = c.source !== data;
        c.source = data;
        c.sig = sig;
        const range = c.chart.timeScale().getVisibleLogicalRange();
        const first = data[0].time;
        const reset = !c.fitted || c.firstTime !== first;
        if (def.kind === "ema") {
          const fast = M.emaArr(closes, 9), slow = M.emaArr(closes, 21);
          c.seriesData = { price: data.map((d) => ({ time: d.time, open: d.open, high: d.high, low: d.low, close: d.close })), fast: data.map((d, i) => ({ time: d.time, value: fast[i] })), slow: data.map((d, i) => ({ time: d.time, value: slow[i] })) };
          if (c.fitted && !reset && !replaced && c.count != null && (data.length === c.count || data.length === c.count + 1)) {
            const n = data.length - 1;
            c.price.update(c.seriesData.price[n]); c.fast.update(c.seriesData.fast[n]); c.slow.update(c.seriesData.slow[n]);
          } else {
            c.price.setData(c.seriesData.price); c.fast.setData(c.seriesData.fast); c.slow.setData(c.seriesData.slow);
          }
          c.current = { fast: fast[fast.length - 1], slow: slow[slow.length - 1] };
        } else {
          const vals = M.rsiSeries(closes);
          const pts = [];
          data.forEach((d, i) => { if (vals[i] != null) pts.push({ time: d.time, value: vals[i] }); });
          c.seriesData = { rsi: pts };
          if (c.fitted && !reset && !replaced && c.count != null && (data.length === c.count || data.length === c.count + 1)) c.rsi.update(pts[pts.length - 1]);
          else c.rsi.setData(pts);
          c.current = { rsi: vals[vals.length - 1] };
        }
        if (!c.fitted) {
          c.chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, data.length - 80), to: data.length + 2 });
          c.fitted = true;
        } else if (reset && range && c.firstTime != null) {
          // history refresh shifted the first candle: keep the latest candles in view
          c.chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, data.length - 80), to: data.length + 2 });
        }
        c.firstTime = first; c.count = data.length;
      }
      let detail = "";
      if (def.kind === "ema" && c.current) {
        detail = '<span style="color:#4aa3ff">EMA 9: ' + M.usd(c.current.fast) + '</span> &nbsp; <span style="color:#f5a623">EMA 21: ' + M.usd(c.current.slow) + "</span>";
      } else if (rsi) {
        detail = rsi.reason;
      }
      const server = window.__blcPredict && window.__blcPredict.server();
      let locked = [];
      if (server && server.windows) for (const [k, name] of [["15m", "15-min"], ["24h", "24-hour"]]) {
        const w = server.windows[k];
        if (w && w.calls && w.calls[def.ind]) locked.push(name + " <b class='" + (w.calls[def.ind].dir === "UP" ? "up" : "down") + "'>" + w.calls[def.ind].dir + "</b>");
      }
      $("detail-" + def.id).innerHTML = detail + (locked.length ? "<br>Locked for grading: " + locked.join(" &nbsp;·&nbsp; ") : "");
    }
  }

  /* ---------- direct links ---------- */
  const ANCHORS = ["ema-1h", "ema-daily", "rsi-1h", "rsi-daily", "rsiChart", "macdChart", "predictions", "leaderboard"];
  function currentId() {
    try { return decodeURIComponent(location.hash.slice(1)); } catch { return ""; }
  }
  let active = null, timers = [], generation = 0;

  function scrollToTarget(id) {
    const target = $(id);
    if (!target) return;
    const panel = $("predictions");
    if (panel && panel.contains(target) && panel.hidden && window.__blcPredict && window.__blcPredict.open) window.__blcPredict.open();
    // For the smaller indicator plots, show the whole card including its heading.
    const box = (id === "rsiChart" || id === "macdChart") ? (target.closest(".card") || target) : target;
    const header = document.querySelector("header.top");
    const offset = (header ? header.getBoundingClientRect().height : 0) + 8;
    const y = Math.max(0, window.scrollY + box.getBoundingClientRect().top - offset);
    if (Math.abs(window.scrollY - y) > 2) window.scrollTo({ top: y, left: 0, behavior: "instant" });
  }
  function stop() { active = null; timers.forEach(clearTimeout); timers = []; generation++; }
  function go() {
    stop();
    const id = currentId();
    if (!ANCHORS.includes(id) || !$(id)) return;
    active = id;
    const g = generation;
    scrollToTarget(id);
    requestAnimationFrame(() => { if (g === generation) scrollToTarget(id); });
    // Content above the target grows as live data, predictions and charts load.
    for (const ms of [150, 400, 800, 1500, 2500, 4000, 6000, 8000, 10000]) {
      timers.push(setTimeout(() => { if (g === generation && active === id) { scrollToTarget(id); if (ms === 10000) active = null; } }, ms));
    }
  }
  for (const ev of ["wheel", "touchstart", "pointerdown", "keydown"]) {
    window.addEventListener(ev, (e) => {
      if (e.target && e.target.closest && e.target.closest('a[href^="#"]')) return;
      if (ev === "keydown" && !["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) return;
      if (active) stop();
    }, { passive: true });
  }
  window.addEventListener("hashchange", go);
  window.addEventListener("load", () => { if (currentId()) go(); });
  window.addEventListener("pageshow", (e) => { if (e.persisted) go(); });
  document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest('a[href^="#"]');
    if (!a) return;
    const id = a.getAttribute("href").slice(1);
    if (!ANCHORS.includes(id) || id === "predictions" && a.id === "predJump") return;
    e.preventDefault();
    if (location.hash !== "#" + id) history.pushState(null, "", "#" + id);
    go();
  });
  window.addEventListener("popstate", go);
  if ("ResizeObserver" in window) {
    new ResizeObserver(() => { if (active) scrollToTarget(active); }).observe(document.querySelector("main"));
  }
  window.__indicatorCharts = { charts, render, go };

  render();
  setInterval(render, 1000);
  go();
})();
