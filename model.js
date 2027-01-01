/* Shared prediction model for Bitcoin Live Charts. Runs in the browser (window.BLCModel) and in Node (module.exports).
   D is a data adapter: { price(), candles(tf) -> {data:[{time,open,high,low,close}], vol:[...]}, book() -> {b:[[price,size]...] desc, a: asc},
   trades() -> [{t,p,s,side}], fng() -> {value,label}|null, dominance() -> [{time,value}], now() -> ms } */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.BLCModel = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const fmt = (n, d = 2) => (n == null || !isFinite(n)) ? "—" : Number(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  const usd = (n) => (n == null || !isFinite(n)) ? "—" : "$" + fmt(n, 2);
  const clamp = (x, a = -1, b = 1) => Math.max(a, Math.min(b, x));
  const TF_NAME = { "1m": "1-minute", "5m": "5-minute", "15m": "15-minute", "1h": "1-hour", "4h": "4-hour", "1d": "daily" };
  const TFS = ["1m", "5m", "15m", "1h", "4h", "1d"];

  const HORIZONS = [
    { key: "15m", label: "Next 15 minutes", short: "15 min", ms: 15 * 60000, star: true, chartTf: "1m", chartBars: 60,
      w: { book: 0.18, flow: 0.18, trend1m: 0.12, trend5m: 0.14, trend15m: 0.10, mom1m: 0.10, mom5m: 0.08, mom15m: 0.04, vol: 0.04, sent: 0.02 } },
    { key: "1h", label: "Next 1 hour", short: "1 hour", ms: 60 * 60000, chartTf: "5m", chartBars: 60,
      w: { book: 0.10, flow: 0.10, trend1m: 0.04, trend5m: 0.10, trend15m: 0.16, trend1h: 0.16, mom5m: 0.06, mom15m: 0.10, mom1h: 0.08, vol: 0.04, sent: 0.06 } },
    { key: "4h", label: "Next 4 hours", short: "4 hours", ms: 4 * 3600000, chartTf: "15m", chartBars: 64,
      w: { book: 0.04, flow: 0.04, trend5m: 0.04, trend15m: 0.10, trend1h: 0.22, trend4h: 0.22, mom15m: 0.04, mom1h: 0.10, mom4h: 0.08, vol: 0.02, sent: 0.10 } },
    { key: "24h", label: "Next 24 hours", short: "24 hours", ms: 24 * 3600000, chartTf: "1h", chartBars: 72,
      w: { book: 0.02, flow: 0.02, trend15m: 0.04, trend1h: 0.12, trend4h: 0.24, trend1d: 0.26, mom1h: 0.04, mom4h: 0.08, mom1d: 0.06, sent: 0.12 } },
  ];

  function emaArr(v, n) { const k = 2 / (n + 1); const out = []; let e = null; for (const x of v) { e = e == null ? x : x * k + e * (1 - k); out.push(e); } return out; }
  function rsi(closes, n = 14) {
    if (closes.length <= n + 1) return null;
    let g = 0, l = 0;
    for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) g += d; else l -= d; }
    g /= n; l /= n;
    for (let i = n + 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; g = (g * (n - 1) + (d > 0 ? d : 0)) / n; l = (l * (n - 1) + (d < 0 ? -d : 0)) / n; }
    return l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  // Same Wilder RSI(14) as rsi(), returning every point for charting.
  function rsiSeries(closes, n = 14) {
    const out = new Array(closes.length).fill(null);
    if (closes.length <= n + 1) return out;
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
  function macd(closes) {
    if (closes.length < 35) return null;
    const e12 = emaArr(closes, 12), e26 = emaArr(closes, 26);
    const m = closes.map((_, i) => e12[i] - e26[i]);
    const s = emaArr(m, 9);
    const h = m.map((x, i) => x - s[i]);
    return { macd: m, sig: s, hist: h };
  }
  function atr(data, n = 14) {
    if (data.length < 3) return null;
    const trs = [];
    for (let i = 1; i < data.length; i++) { const d = data[i], p = data[i - 1]; trs.push(Math.max(d.high - d.low, Math.abs(d.high - p.close), Math.abs(d.low - p.close))); }
    const last = trs.slice(-n); return last.reduce((a, b) => a + b, 0) / last.length;
  }

  function trendSignal(D, tf) {
    const c = D.candles(tf); if (!c || c.data.length < 25) return null;
    const data = c.data, closes = data.map((d) => d.close), price = closes[closes.length - 1];
    const a = atr(data) || price * 0.001;
    const e9 = emaArr(closes, 9), e21 = emaArr(closes, 21);
    const emaDiff = e9[e9.length - 1] - e21[e21.length - 1];
    const sEma = clamp(emaDiff / (0.6 * a));
    const last = data[data.length - 1];
    const sOpen = clamp((price - last.open) / (0.8 * a));
    const prev3 = data.slice(-4, -1);
    const ups = prev3.filter((d) => d.close > d.open).length, downs = prev3.filter((d) => d.close < d.open).length;
    const sStruct = (ups - downs) / 3;
    const score = 0.5 * sEma + 0.3 * sOpen + 0.2 * sStruct;
    let reason;
    if (Math.abs(sEma) >= Math.abs(sOpen)) reason = "EMA 9 is " + (emaDiff >= 0 ? "above" : "below") + " EMA 21 on " + TF_NAME[tf] + ": " + (emaDiff >= 0 ? "uptrend" : "downtrend");
    else reason = "Price is " + (price >= last.open ? "above" : "below") + " the " + TF_NAME[tf] + " candle open (" + usd(last.open) + ")";
    if (ups === 3 || downs === 3) reason += "; last 3 candles all " + (ups === 3 ? "green" : "red");
    return { score, reason, emaScore: sEma, emaDiff };
  }

  function rsiSignal(D, tf) {
    const c = D.candles(tf); if (!c || c.data.length < 20) return null;
    const r = rsi(c.data.map((d) => d.close)); if (r == null) return null;
    let s = clamp((r - 50) / 20);
    let note = r >= 70 ? "overbought" : r <= 30 ? "oversold" : r >= 55 ? "bullish momentum" : r <= 45 ? "bearish momentum" : "neutral";
    if (tf === "1m" || tf === "5m") {
      if (r > 72) { s = -clamp((r - 72) / 15 + 0.3); note = "overbought, may snap back"; }
      if (r < 28) { s = clamp((28 - r) / 15 + 0.3); note = "oversold, may bounce"; }
    }
    return { score: s, rsi: r, reason: "RSI " + r.toFixed(0) + " on " + TF_NAME[tf] + ": " + note };
  }
  function macdSignal(D, tf) {
    const c = D.candles(tf); if (!c || c.data.length < 40) return null;
    const m = macd(c.data.map((d) => d.close)); if (!m) return null;
    const n = m.hist.length - 1;
    const a = atr(c.data) || c.data[c.data.length - 1].close * 0.001;
    const h = m.hist[n], hp = m.hist[n - 1];
    const s = clamp(clamp(h / (0.25 * a)) * 0.7 + (h > hp ? 0.3 : h < hp ? -0.3 : 0));
    const crossed = (hp <= 0 && h > 0) ? "crossed bullish" : (hp >= 0 && h < 0) ? "crossed bearish" : (h > 0 ? (h > hp ? "bullish and rising" : "bullish but fading") : (h < hp ? "bearish and falling" : "bearish but easing"));
    return { score: s, hist: h, reason: "MACD " + crossed + " on " + TF_NAME[tf] };
  }
  function momentumSignal(D, tf) {
    const R = rsiSignal(D, tf), M = macdSignal(D, tf);
    if (!R || !M) return null;
    const reason = Math.abs(R.score) >= Math.abs(M.score) ? R.reason : M.reason;
    return { score: clamp(0.5 * R.score + 0.5 * M.score), reason, alt: reason === R.reason ? M.reason : R.reason, rsi: R.rsi };
  }

  function bookSignal(D) {
    const { b, a } = D.book();
    if (!b.length || !a.length) return null;
    const mid = (b[0][0] + a[0][0]) / 2, rng = mid * 0.0025;
    let bv = 0, av = 0;
    for (const [p, s] of b) { if (p < mid - rng) break; bv += s; }
    for (const [p, s] of a) { if (p > mid + rng) break; av += s; }
    if (bv + av <= 0) return null;
    const pct = bv / (bv + av);
    return { score: clamp((pct - 0.5) * 2.5), pct, reason: "Order book: " + Math.round(pct * 100) + "% bids vs " + Math.round((1 - pct) * 100) + "% asks near the price" };
  }

  function flowSignal(D) {
    const t = D.trades().slice(-200);
    if (t.length < 20) return null;
    let bv = 0, av = 0;
    for (const x of t) { if (x.side === "buy") bv += x.s; else av += x.s; }
    if (bv + av <= 0) return null;
    const pct = bv / (bv + av);
    const reason = pct >= 0.5 ? "Buyers outpacing sellers in the last " + t.length + " trades (" + Math.round(pct * 100) + "% buys)" : "Sellers outpacing buyers in the last " + t.length + " trades (" + Math.round((1 - pct) * 100) + "% sells)";
    return { score: clamp((pct - 0.5) * 2.5), pct, reason };
  }

  function volumeSignal(D) {
    const c = D.candles("1m"); if (!c || c.data.length < 25) return null;
    const vols = c.vol, n = vols.length;
    const prev = vols.slice(Math.max(0, n - 21), n - 1);
    const avg = prev.reduce((x, y) => x + y, 0) / Math.max(1, prev.length);
    const cur = vols[n - 1] || 0;
    const elapsed = Math.max(5, (D.now() / 1000) - c.data[n - 1].time);
    const proj = cur * Math.min(3, 60 / elapsed);
    const ratio = avg > 0 ? proj / avg : 1;
    const d = c.data[n - 1];
    const dir = d.close > d.open ? 1 : d.close < d.open ? -1 : 0;
    const score = ratio > 1.5 ? dir * clamp((ratio - 1.5) / 1.5) : 0;
    const reason = ratio > 1.5 ? "Volume spike on 1-minute (" + ratio.toFixed(1) + "× normal) while price moves " + (dir >= 0 ? "up" : "down") : "Volume normal on 1-minute (" + ratio.toFixed(1) + "× average)";
    return { score, ratio, dir, reason };
  }

  function sentimentSignal(D) {
    const f = D.fng(); const dom = D.dominance();
    const parts = [], reasons = [];
    if (f) {
      const v = f.value; let s;
      if (v <= 25) s = 0.35; else if (v >= 75) s = -0.35; else s = clamp((v - 50) / 50) * 0.6;
      parts.push(s);
      reasons.push("Fear & Greed " + v + " (" + f.label + ")" + (v <= 25 ? ": extreme fear, often a contrarian bounce zone" : v >= 75 ? ": extreme greed, caution" : ""));
    }
    if (dom.length >= 2) {
      const first = dom[0].value, last = dom[dom.length - 1].value, d = last - first;
      const s = Math.abs(d) < 0.01 ? 0 : clamp(d / 0.15) * 0.5;
      parts.push(s);
      reasons.push("Bitcoin dominance " + (Math.abs(d) < 0.01 ? "steady" : d > 0 ? "rising" : "falling") + " at " + last.toFixed(2) + "%");
    } else if (dom.length === 1) { reasons.push("Bitcoin dominance " + dom[0].value.toFixed(2) + "%"); }
    if (!parts.length && !reasons.length) return null;
    const score = parts.length ? parts.reduce((x, y) => x + y, 0) / parts.length : 0;
    return { score, reason: reasons[0] || "", alt: reasons[1] };
  }

  function signals(D) {
    const sig = { book: bookSignal(D), flow: flowSignal(D), vol: volumeSignal(D), sent: sentimentSignal(D) };
    for (const tf of TFS) { sig["trend" + tf] = trendSignal(D, tf); sig["mom" + tf] = momentumSignal(D, tf); sig["rsi" + tf] = rsiSignal(D, tf); sig["macd" + tf] = macdSignal(D, tf); }
    return sig;
  }

  function computeAll(D, sig) {
    const price = D.price(); if (!price) return null;
    sig = sig || signals(D);
    const out = {};
    for (const H of HORIZONS) {
      let sum = 0, wsum = 0; const contribs = [];
      for (const [k, w] of Object.entries(H.w)) {
        const s = sig[k]; if (!s) continue;
        sum += w * s.score; wsum += w;
        contribs.push({ k, c: w * s.score, reason: s.reason, alt: s.alt });
      }
      const score = wsum ? clamp(sum / wsum) : 0;
      const dir = score >= 0 ? "UP" : "DOWN";
      const conf = Math.round(50 + Math.min(1, Math.abs(score) * 1.6) * 40);
      const agree = contribs.filter((x) => (dir === "UP" ? x.c > 0.002 : x.c < -0.002)).sort((a, b) => Math.abs(b.c) - Math.abs(a.c));
      const against = contribs.filter((x) => (dir === "UP" ? x.c < -0.002 : x.c > 0.002)).sort((a, b) => Math.abs(b.c) - Math.abs(a.c));
      const reasons = agree.slice(0, 4).map((x) => ({ text: x.reason, side: dir }));
      for (const x of agree.slice(0, 4)) { if (reasons.length < 5 && x.alt) reasons.push({ text: x.alt, side: dir }); }
      if (against.length && reasons.length < 5) reasons.push({ text: "Against: " + against[0].reason, side: dir === "UP" ? "DOWN" : "UP" });
      if (!reasons.length) reasons.push({ text: "Signals are mixed, no strong edge", side: dir });
      const c1 = D.candles("1m");
      const a1 = c1 && c1.data.length > 20 ? atr(c1.data, 30) : price * 0.0005;
      const sigma = a1 * Math.sqrt(H.ms / 60000);
      const target = price + score * sigma * 0.8;
      out[H.key] = { dir, conf, score: +score.toFixed(4), price, target, lo: target - sigma * 0.6, hi: target + sigma * 0.6, reasons: reasons.slice(0, 5) };
    }
    return out;
  }

  /* Each indicator's own UP/DOWN call, for the leaderboard. */
  const INDICATORS = [
    ...TFS.map((tf) => ({ key: "ema_" + tf, name: "EMA trend · " + TF_NAME[tf] })),
    ...TFS.map((tf) => ({ key: "rsi_" + tf, name: "RSI · " + TF_NAME[tf] })),
    ...TFS.map((tf) => ({ key: "macd_" + tf, name: "MACD · " + TF_NAME[tf] })),
    { key: "book", name: "Order-book imbalance" },
    { key: "flow", name: "Trade flow (last 200 trades)" },
    { key: "volume", name: "Volume spike" },
    { key: "sentiment", name: "Sentiment (Fear & Greed + dominance)" },
    { key: "model15m", name: "Overall model · 15-minute" },
    { key: "model1h", name: "Overall model · 1-hour" },
    { key: "model4h", name: "Overall model · 4-hour" },
    { key: "model24h", name: "Overall model · 24-hour" },
  ];
  function indicatorCalls(D, sig, preds) {
    sig = sig || signals(D);
    const calls = {};
    const put = (k, s) => { if (s) calls[k] = { dir: s.score >= 0 ? "UP" : "DOWN", score: +s.score.toFixed(3) }; };
    for (const tf of TFS) {
      const t = sig["trend" + tf]; if (t) put("ema_" + tf, { score: t.emaScore });
      put("rsi_" + tf, sig["rsi" + tf]);
      put("macd_" + tf, sig["macd" + tf]);
    }
    put("book", sig.book); put("flow", sig.flow); put("sentiment", sig.sent);
    const v = sig.vol;
    if (v) { // volume: spike follows the move; otherwise follow the last 1-minute candle direction
      const c = D.candles("1m"); const d = c.data[c.data.length - 1];
      const dir = v.score !== 0 ? (v.score > 0 ? "UP" : "DOWN") : (d.close >= d.open ? "UP" : "DOWN");
      calls.volume = { dir, score: +v.score.toFixed(3) };
    }
    if (preds) for (const h of ["15m", "1h", "4h", "24h"]) if (preds[h]) calls["model" + h] = { dir: preds[h].dir, score: preds[h].score, conf: preds[h].conf };
    return calls;
  }

  /* Windows in US Eastern time (Kalshi's clock). 15m windows open at :00/:15/:30/:45 ET; the daily window runs 5 PM ET to 5 PM ET. */
  const ET = "America/New_York";
  function etParts(ms) {
    const f = new Intl.DateTimeFormat("en-US", { timeZone: ET, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const o = {}; for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
    return { y: +o.year, m: +o.month, d: +o.day, H: +o.hour % 24, M: +o.minute, S: +o.second };
  }
  // ms for a given ET wall-clock time
  function etToMs(y, m, d, H, M = 0) {
    let guess = Date.UTC(y, m - 1, d, H + 5, M);
    for (let i = 0; i < 3; i++) { const p = etParts(guess); const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.H, p.M, p.S); const want = Date.UTC(y, m - 1, d, H, M); guess += want - asUtc; }
    return guess;
  }
  function window15(now) { const start = Math.floor(now / 900000) * 900000; return { start, end: start + 900000 }; }
  function windowDaily(now) {
    const p = etParts(now);
    let start = etToMs(p.y, p.m, p.d, 17);
    if (now < start) { const prev = new Date(Date.UTC(p.y, p.m - 1, p.d) - 86400000); start = etToMs(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate(), 17); }
    const s = etParts(start); const nx = new Date(Date.UTC(s.y, s.m - 1, s.d) + 86400000);
    const end = etToMs(nx.getUTCFullYear(), nx.getUTCMonth() + 1, nx.getUTCDate(), 17);
    return { start, end };
  }

  return { emaArr, rsi, rsiSeries, trendSignal, rsiSignal, HORIZONS, INDICATORS, TFS, signals, computeAll, indicatorCalls, window15, windowDaily, etParts, etToMs, usd, fmt };
});
