# Bitcoin Live Charts — prediction logger

The predictions, accuracy tallies and Indicator Leaderboard are recorded by a server-side logger on the box,
so they keep running when nobody has the page open. The page reads `data/predictions.json`.

- Code: `logger/logger.mjs` (model shared with the page in `model.js`)
- Keeper: `logger/run-forever.sh` restarts the logger 10 s after any crash (same pattern as the sage-paper-bets logger)
- State: `logger/state.json` (not committed), log: `/workspace/bitcoin-live-charts-run/logger.log`
- Output: `data/predictions.json`, committed and pushed to `main` about every 15 minutes when it changed

What it does:
- Streams Coinbase BTC-USD trades (falls back to Binance public market data), refreshes candles every minute, the order book every 5 s, Fear & Greed and dominance every 5 min.
- At the start of each Kalshi 15-minute window (:00/:15/:30/:45), records the four predictions and every indicator's UP/DOWN call. Also records 1-hour and 4-hour windows at their starts.
- Daily window runs 5 PM ET to 5 PM ET. Records at 5 PM ET.
- Grades 15-minute windows against Kalshi KXBTC15M settlement (Yes = UP).
- Grades daily windows against Kalshi KXBTCD: UP if the 5 PM ET settlement value is at or above the previous day's 5 PM ET value.
- 1-hour and 4-hour predictions are graded on the Coinbase price at window close.
- If Kalshi can't be reached for a long time, falls back to price grading and labels it "price-graded (Kalshi fallback)".

Restart if the box was replaced or rebooted:
    cd /workspace/bitcoin-live-charts && git pull -q && mkdir -p /workspace/bitcoin-live-charts-run && setsid nohup logger/run-forever.sh >> /workspace/bitcoin-live-charts-run/logger.log 2>&1 < /dev/null &

Check: pgrep -af "logger/logger.mjs|run-forever.sh"; tail /workspace/bitcoin-live-charts-run/logger.log
Stop: pkill -f "bitcoin-live-charts.*run-forever|logger/run-forever.sh"; pkill -f "logger/logger.mjs"

Paper only. Read-only public data. No bets are placed.
