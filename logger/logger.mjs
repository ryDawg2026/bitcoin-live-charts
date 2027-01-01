/* Bitcoin Live Charts — server-side prediction logger (paper only, read-only market data).
   Records the four predictions and every indicator's call at each window start, grades closed windows
   against Kalshi settlements (KXBTC15M for 15-minute; KXBTCD 5 PM ET daily for 24-hour), writes JSON into ../data
   and pushes to GitHub every ~15 minutes when something changed. */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const M = require("../model.js");

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const DATA = path.join(ROOT, "data");
const STATE = path.join(ROOT, "logger", "state.json");
const PUSH = process.env.BLC_PUSH !== "0";
const log = (...a) => console.log(new Date().toISOString(), ...a);
fs.mkdirSync(DATA, { recursive: true });

/* ---------- state ---------- */
let S = { candles: {}, trades: [], book: { bids: {}, asks: {} }, dom: [], fng: null, price: null, source: null, lastMsg: 0,
  lb: { "15m": { pending: [], log: [] }, "24h": { pending: [], log: [] } },
  hz: { pending: { "15m": [], "1h": [], "4h": [], "24h": [] }, log: [] }, dirty: false, lastPush: 0 };
try { const s = JSON.parse(fs.readFileSync(STATE, "utf8")); S = Object.assign(S, s); log("state loaded"); } catch { log("no saved state, starting fresh"); }
function saveState() { try { const { dirty, book, candles, ...rest } = S; /* book and candles are refetched on start */ fs.writeFileSync(STATE + ".tmp", JSON.stringify(rest)); fs.renameSync(STATE + ".tmp", STATE); } catch (e) { log("save state failed", e.message); } }

/* ---------- market data ---------- */
async function getJson(url, opts = {}) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(url + " -> " + r.status);
  return r.json();
}
async function cbCandles(gran, count) {
  const now = Math.floor(Date.now() / 1000);
  const rows = await getJson("https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=" + gran + "&start=" + new Date((now - gran * Math.min(count, 299)) * 1000).toISOString() + "&end=" + new Date(now * 1000).toISOString());
  return rows.map((k) => ({ time: k[0], low: k[1], high: k[2], open: k[3], close: k[4], vol: k[5] })).sort((a, b) => a.time - b.time);
}
async function refreshCandles() {
  const map = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "1d": 86400 };
  for (const [tf, g] of Object.entries(map)) {
    try { const rows = await cbCandles(g, 300); S.candles[tf] = { data: rows, vol: rows.map((r) => r.vol) }; }
    catch (e) { log("candles", tf, e.message); }
  }
  try {
    const h = await cbCandles(3600, 299);
    const groups = new Map();
    for (const k of h) { const b = Math.floor(k.time / 14400) * 14400; if (!groups.has(b)) groups.set(b, []); groups.get(b).push(k); }
    const rows = [...groups.entries()].map(([b, arr]) => ({ time: b, open: arr[0].open, close: arr[arr.length - 1].close, high: Math.max(...arr.map((x) => x.high)), low: Math.min(...arr.map((x) => x.low)), vol: arr.reduce((s, x) => s + x.vol, 0) })).sort((a, b) => a.time - b.time);
    S.candles["4h"] = { data: rows, vol: rows.map((r) => r.vol) };
  } catch (e) { log("candles 4h", e.message); }
  try { const t = await getJson("https://api.exchange.coinbase.com/products/BTC-USD/ticker"); if (!S.price || Date.now() - S.lastMsg > 60000) S.price = +t.price; } catch {}
}
async function refreshBook() {
  try {
    const d = await getJson("https://api.exchange.coinbase.com/products/BTC-USD/book?level=2");
    S.book = { bids: Object.fromEntries(d.bids.map(([p, s]) => [p, +s])), asks: Object.fromEntries(d.asks.map(([p, s]) => [p, +s])) };
  } catch (e) { log("book", e.message); }
}
async function refreshSentiment() {
  try { const d = await getJson("https://api.alternative.me/fng/?limit=1"); S.fng = { value: +d.data[0].value, label: d.data[0].value_classification }; } catch (e) { log("fng", e.message); }
  try {
    const d = await getJson("https://api.coingecko.com/api/v3/global");
    const v = d.data.market_cap_percentage.btc; const now = Math.floor(Date.now() / 1000);
    S.dom.push({ time: now, value: v });
    S.dom = S.dom.filter((x) => x.time > now - 26 * 3600);
  } catch (e) { log("dominance", e.message); }
}
async function seedTrades() {
  try {
    const rows = await getJson("https://api.exchange.coinbase.com/products/BTC-USD/trades?limit=300");
    if (S.trades.length < 50) S.trades = rows.reverse().map((t) => ({ t: Date.parse(t.time), p: +t.price, s: +t.size, side: t.side === "sell" ? "buy" : "sell" }));
  } catch (e) { log("seed trades", e.message); }
}

let ws = null, wsMode = null;
function onTrade(t, p, s, side) {
  S.price = p; S.lastMsg = Date.now();
  S.trades.push({ t, p, s, side }); if (S.trades.length > 1000) S.trades.shift();
  // keep 1m candles current between REST refreshes
  const c = S.candles["1m"]; if (!c) return;
  const b = Math.floor(t / 1000 / 60) * 60; const last = c.data[c.data.length - 1];
  if (last && b === last.time) { last.high = Math.max(last.high, p); last.low = Math.min(last.low, p); last.close = p; c.vol[c.vol.length - 1] += s; }
  else if (last && b > last.time) { c.data.push({ time: b, open: last.close, high: Math.max(last.close, p), low: Math.min(last.close, p), close: p }); c.vol.push(s); }
}
function connect(mode) {
  wsMode = mode;
  const url = mode === "coinbase" ? "wss://ws-feed.exchange.coinbase.com" : "wss://data-stream.binance.vision/stream?streams=btcusdt@trade";
  try { ws = new WebSocket(url); } catch (e) { setTimeout(() => connect(mode === "coinbase" ? "binance" : "coinbase"), 5000); return; }
  const openedAt = Date.now();
  ws.onopen = () => { S.source = mode; log("ws open", mode); if (mode === "coinbase") ws.send(JSON.stringify({ type: "subscribe", product_ids: ["BTC-USD"], channels: ["matches", "heartbeat"] })); };
  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (mode === "coinbase") { if (m.type === "match") onTrade(Date.parse(m.time), +m.price, +m.size, m.side === "sell" ? "buy" : "sell"); else if (m.type === "heartbeat") S.lastMsg = Date.now(); }
    else { const d = m.data; if (d && d.e === "trade") onTrade(d.T, +d.p, +d.q, d.m ? "sell" : "buy"); }
  };
  ws.onclose = () => { const failedFast = Date.now() - openedAt < 5000; const next = mode === "coinbase" && failedFast ? "binance" : "coinbase"; log("ws closed", mode, "-> reconnect", next); setTimeout(() => connect(next), 3000); };
  ws.onerror = () => {};
}
setInterval(() => { if (ws && S.lastMsg && Date.now() - S.lastMsg > 90000) { try { ws.close(); } catch {} } }, 15000);

const D = {
  now: () => Date.now(),
  price: () => S.price,
  candles: (tf) => S.candles[tf] || null,
  trades: () => S.trades,
  book: () => ({ b: Object.entries(S.book.bids).map(([p, s]) => [+p, s]).sort((a, b) => b[0] - a[0]), a: Object.entries(S.book.asks).map(([p, s]) => [+p, s]).sort((a, b) => a[0] - b[0]) }),
  fng: () => S.fng,
  dominance: () => S.dom,
};

/* ---------- Kalshi (public, read-only) ---------- */
const MON = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
async function kalshiEvent(ev) {
  try { return await getJson("https://api.elections.kalshi.com/trade-api/v2/events/" + ev); } catch (e) { return null; }
}
async function kalshi15(windowEndMs) {
  // settled markets whose close_time == window end
  try {
    const d = await getJson("https://api.elections.kalshi.com/trade-api/v2/markets?series_ticker=KXBTC15M&status=settled&limit=20");
    const m = (d.markets || []).find((x) => Date.parse(x.close_time) === windowEndMs);
    if (!m || !m.result) return null;
    return { result: m.result === "yes" ? "UP" : "DOWN", strike: m.floor_strike, settle: +m.expiration_value, ticker: m.ticker, source: "Kalshi KXBTC15M settlement" };
  } catch (e) { log("kalshi15", e.message); return null; }
}
async function kalshiDailySettle(endMs) {
  const p = M.etParts(endMs);
  const ev = "KXBTCD-" + String(p.y).slice(2) + MON[p.m - 1] + String(p.d).padStart(2, "0") + "17";
  const d = await kalshiEvent(ev);
  const m = d && d.markets && d.markets[0];
  if (!m || m.expiration_value == null || m.expiration_value === "" || !/settled|finalized/.test(m.status || "")) return null;
  return { value: +m.expiration_value, event: ev };
}
async function coinbasePriceAt(ms) {
  try {
    const end = Math.floor(ms / 1000);
    const rows = await getJson("https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60&start=" + new Date((end - 300) * 1000).toISOString() + "&end=" + new Date(end * 1000).toISOString());
    const r = rows.filter((k) => k[0] + 60 <= end).sort((a, b) => a[0] - b[0]).pop();
    return r ? r[4] : null;
  } catch { return null; }
}

/* ---------- windows ---------- */
function hzWindow(key, now) {
  if (key === "15m") return M.window15(now);
  if (key === "24h") return M.windowDaily(now);
  const ms = key === "1h" ? 3600000 : 4 * 3600000;
  // align 4h to ET clock (ET offset is whole hours, so UTC alignment matches)
  const start = Math.floor(now / ms) * ms; return { start, end: start + ms };
}
function snapshot() {
  const sig = M.signals(D);
  const preds = M.computeAll(D, sig);
  const calls = M.indicatorCalls(D, sig, preds);
  return { preds, calls };
}
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);

function recordStarts(now) {
  if (!S.price || !S.candles["1h"]) return;
  // migrate older state shapes
  for (const key of ["15m", "24h"]) if (!Array.isArray(S.lb[key].pending)) S.lb[key].pending = S.lb[key].pending ? [S.lb[key].pending] : [];
  for (const key of ["15m", "1h", "4h", "24h"]) if (!Array.isArray(S.hz.pending[key])) S.hz.pending[key] = S.hz.pending[key] ? [S.hz.pending[key]] : [];
  for (const key of ["15m", "24h"]) {
    const w = key === "15m" ? M.window15(now) : M.windowDaily(now);
    const L = S.lb[key];
    if (L.pending.some((p) => p.start === w.start) || L.log.some((p) => p.start === w.start)) continue;
    const late = now - w.start > 90000;
    // 15-minute: only record at the window start. Daily: if the logger starts mid-window, record once and mark it late.
    if (late && key === "15m") { if (L.skipped !== w.start) { L.skipped = w.start; log("skip late start", key, new Date(w.start).toISOString()); } continue; }
    const { preds, calls } = snapshot(); if (!preds) continue;
    const model = key === "15m" ? preds["15m"] : preds["24h"];
    L.pending.push({ start: w.start, end: w.end, recordedAt: now, price: S.price, calls, model, late });
    S.dirty = true;
    log("recorded", key, "window", new Date(w.start).toISOString(), "model", model.dir, model.conf + "%");
  }
  for (const H of M.HORIZONS) {
    const w = hzWindow(H.key, now);
    const arr = S.hz.pending[H.key];
    if (arr.some((p) => p.start === w.start) || S.hz.log.some((p) => p.h === H.key && p.start === w.start)) continue;
    const late = now - w.start > 90000;
    if (late && H.key !== "24h") continue;
    const { preds } = snapshot(); if (!preds) continue;
    const pr = preds[H.key];
    arr.push({ h: H.key, late, start: w.start, end: w.end, recordedAt: now, startPrice: S.price, dir: pr.dir, conf: pr.conf, target: r2(pr.target), lo: r2(pr.lo), hi: r2(pr.hi), reasons: pr.reasons });
    S.dirty = true;
    log("recorded prediction", H.key, pr.dir, pr.conf + "%");
  }
}

function gradeCalls(calls, result) {
  const out = {};
  for (const [k, c] of Object.entries(calls)) out[k] = c.dir === result ? "win" : "loss";
  return out;
}

async function gradeClosed(now) {
  const L15 = S.lb["15m"];
  for (const p of [...L15.pending]) {
    if (now < p.end + 60000) continue;
    let k = await kalshi15(p.end);
    if (!k && now < p.end + 45 * 60000) continue;
    if (!k) { const e = await coinbasePriceAt(p.end); if (e) k = { result: e >= p.price ? "UP" : "DOWN", settle: e, source: "price-graded (Kalshi fallback)" }; }
    if (!k) continue;
    L15.log.push({ start: p.start, end: p.end, price: p.price, result: k.result, strike: k.strike ?? null, settle: k.settle, ticker: k.ticker || null, source: k.source, calls: p.calls, grades: gradeCalls(p.calls, k.result), model: { dir: p.model.dir, conf: p.model.conf } });
    if (L15.log.length > 3000) L15.log = L15.log.slice(-3000);
    L15.pending = L15.pending.filter((x) => x !== p); S.dirty = true; log("graded 15m", new Date(p.end).toISOString(), k.result, k.source);
  }
  const LD = S.lb["24h"];
  for (const p of [...LD.pending]) {
    if (now < p.end + 120000) continue;
    const cur = await kalshiDailySettle(p.end);
    const prev = await kalshiDailySettle(p.start);
    let g = null;
    if (cur && prev) g = { result: cur.value >= prev.value ? "UP" : "DOWN", settle: cur.value, prevSettle: prev.value, source: "Kalshi KXBTCD 5 PM ET settlement vs previous day", event: cur.event };
    else if (now >= p.end + 3 * 3600000) {
      const e = await coinbasePriceAt(p.end), s0 = await coinbasePriceAt(p.start);
      if (e && s0) g = { result: e >= s0 ? "UP" : "DOWN", settle: e, prevSettle: s0, source: "price-graded (Kalshi fallback)" };
    }
    if (!g) continue;
    LD.log.push({ start: p.start, end: p.end, price: p.price, result: g.result, settle: g.settle, prevSettle: g.prevSettle, source: g.source, event: g.event || null, calls: p.calls, grades: gradeCalls(p.calls, g.result), model: { dir: p.model.dir, conf: p.model.conf } });
    LD.pending = LD.pending.filter((x) => x !== p); S.dirty = true; log("graded daily", g.result, g.source);
  }
  for (const H of M.HORIZONS) {
    for (const p of [...S.hz.pending[H.key]]) {
      if (now < p.end + 60000) continue;
      let g = null;
      if (H.key === "15m") {
        const k = await kalshi15(p.end);
        if (k) g = { result: k.result, endPrice: k.settle, source: k.source };
        else if (now < p.end + 45 * 60000) continue;
      } else if (H.key === "24h") {
        const cur = await kalshiDailySettle(p.end), prev = await kalshiDailySettle(p.start);
        if (cur && prev) g = { result: cur.value >= prev.value ? "UP" : "DOWN", endPrice: cur.value, startRef: prev.value, source: "Kalshi KXBTCD 5 PM ET settlement vs previous day" };
        else if (now < p.end + 3 * 3600000) continue;
      }
      if (!g) {
        const e = await coinbasePriceAt(p.end);
        if (!e) continue;
        g = { result: e >= p.startPrice ? "UP" : "DOWN", endPrice: e, source: H.key === "15m" || H.key === "24h" ? "price-graded (Kalshi fallback)" : "price-graded (Coinbase price at window close)" };
      }
      const outcome = g.result === p.dir ? "win" : "loss";
      S.hz.log.push(Object.assign({}, p, { endPrice: g.endPrice, result: g.result, outcome, source: g.source, startRef: g.startRef ?? null }));
      if (S.hz.log.length > 4000) S.hz.log = S.hz.log.slice(-4000);
      S.hz.pending[H.key] = S.hz.pending[H.key].filter((x) => x !== p); S.dirty = true;
      log("graded prediction", H.key, p.dir, "->", g.result, outcome, g.source);
    }
  }
}

/* ---------- output ---------- */
function tally(key) {
  const rows = {};
  for (const ind of M.INDICATORS) rows[ind.key] = { key: ind.key, name: ind.name, wins: 0, losses: 0 };
  for (const e of S.lb[key].log) for (const [k, g] of Object.entries(e.grades)) { if (!rows[k]) rows[k] = { key: k, name: k, wins: 0, losses: 0 }; rows[k][g === "win" ? "wins" : "losses"]++; }
  return Object.values(rows).map((r) => Object.assign(r, { n: r.wins + r.losses, hit: r.wins + r.losses ? +(100 * r.wins / (r.wins + r.losses)).toFixed(1) : null }))
    .sort((a, b) => (b.hit ?? -1) - (a.hit ?? -1) || b.n - a.n);
}
function writeOutputs(now) {
  const live = S.price && S.candles["1h"] ? snapshot() : null;
  const acc = {};
  for (const H of M.HORIZONS) { const g = S.hz.log.filter((x) => x.h === H.key); acc[H.key] = { wins: g.filter((x) => x.outcome === "win").length, losses: g.filter((x) => x.outcome === "loss").length }; }
  const out = {
    generatedAt: now, generatedAtIso: new Date(now).toISOString(), price: S.price, source: S.source,
    live: live ? { at: now, price: S.price, predictions: live.preds, calls: live.calls } : null,
    windows: {
      "15m": S.lb["15m"].pending.length ? (({ start, end, price, model, calls }) => ({ start, end, price, model, calls }))(S.lb["15m"].pending[S.lb["15m"].pending.length - 1]) : null,
      "24h": S.lb["24h"].pending.length ? (({ start, end, price, model, calls }) => ({ start, end, price, model, calls }))(S.lb["24h"].pending[S.lb["24h"].pending.length - 1]) : null,
    },
    horizons: { pending: Object.fromEntries(Object.entries(S.hz.pending).map(([k, v]) => [k, Array.isArray(v) && v.length ? v[v.length - 1] : null])), accuracy: acc, recent: S.hz.log.slice(-60).reverse() },
    leaderboard: {
      "15m": { rows: tally("15m"), graded: S.lb["15m"].log.length, recent: S.lb["15m"].log.slice(-24).reverse().map(slim) },
      "24h": { rows: tally("24h"), graded: S.lb["24h"].log.length, recent: S.lb["24h"].log.slice(-30).reverse().map(slim) },
    },
    notes: {
      "15m": "Graded against Kalshi KXBTC15M settlement (Yes = UP: 60-second BRTI average at close >= average at open).",
      "24h": "Daily window is 5 PM ET to 5 PM ET. UP if Kalshi's KXBTCD settlement value (60-second BRTI average before 5 PM ET) is at or above the previous day's 5 PM ET value.",
    },
  };
  fs.writeFileSync(path.join(DATA, "predictions.json"), JSON.stringify(out));
}
function slim(e) { return { start: e.start, end: e.end, price: e.price, result: e.result, settle: e.settle, prevSettle: e.prevSettle ?? null, strike: e.strike ?? null, source: e.source, model: e.model, grades: e.grades }; }

function git(...args) { return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
function publish(now, force = false) {
  if (!PUSH) return;
  if (!force && now - S.lastPush < 14 * 60000) return;
  S.lastPush = now;
  try {
    git("add", "data");
    const changed = git("status", "--porcelain", "data").trim();
    if (!changed) return;
    git("-c", "user.name=ryDawg2026", "-c", "user.email=rydawg2026@users.noreply.github.com", "commit", "-qm", "Update predictions, accuracy and leaderboard data");
    try { git("push", "-q", "origin", "main"); } catch (e) { git("pull", "-q", "--rebase", "origin", "main"); git("push", "-q", "origin", "main"); }
    log("published data");
  } catch (e) { log("publish failed", String(e.message).slice(0, 300)); }
}

/* ---------- main loop ---------- */
let busy = false;
async function loop() {
  if (busy) return; busy = true;
  try {
    const now = Date.now();
    recordStarts(now);
    await gradeClosed(now);
    writeOutputs(now);
    publish(now);
    saveState();
  } catch (e) { log("loop error", e.stack || e.message); }
  busy = false;
}

(async function main() {
  log("logger starting");
  await refreshCandles(); await refreshBook(); await refreshSentiment(); await seedTrades();
  connect("coinbase");
  setInterval(refreshCandles, 60000);
  setInterval(refreshBook, 5000);
  setInterval(refreshSentiment, 5 * 60000);
  setInterval(loop, 15000);
  setTimeout(loop, 8000);
  process.on("SIGTERM", () => { saveState(); publish(Date.now(), true); process.exit(0); });
})();
