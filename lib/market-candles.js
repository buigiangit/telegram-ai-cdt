export const intervalMs = {
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "4h": 4 * 60 * 60_000,
  "1d": 24 * 60 * 60_000,
};

export function closedCandles(candles, interval, now = Date.now()) {
  const duration = intervalMs[interval];
  const byTime = new Map();
  for (const candle of candles) {
    const { openTime, open, high, low, close, volume } = candle;
    if (![openTime, open, high, low, close, volume].every(Number.isFinite) ||
        openTime <= 0 || openTime + duration > now || low <= 0 || volume < 0 ||
        low > Math.min(open, close) || high < Math.max(open, close)) continue;
    byTime.set(openTime, candle);
  }
  return [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
}

export function aggregateGoldHours(candles) {
  const buckets = new Map();
  for (const candle of candles) {
    const openTime = Math.floor(candle.openTime / intervalMs["4h"]) * intervalMs["4h"];
    const bucket = buckets.get(openTime);
    if (!bucket) {
      buckets.set(openTime, { ...candle, openTime });
      continue;
    }
    bucket.high = Math.max(bucket.high, candle.high);
    bucket.low = Math.min(bucket.low, candle.low);
    bucket.close = candle.close;
    bucket.volume += candle.volume;
  }
  return [...buckets.values()];
}
