import assert from "node:assert/strict";
import test from "node:test";
import { buildTradePlan } from "../lib/trade-plan.js";
import { aggregateGoldHours, closedCandles, intervalMs } from "../lib/market-candles.js";
import { hasBotName, marketWords, resolveMarket } from "../lib/symbols.js";

const bullish = { price: 100, atr14: 2, support: 99, resistance: 104 };
const bearish = { price: 100, atr14: 2, support: 96, resistance: 101 };

test("rejects inverted entry ranges and distant stops", () => {
  assert.equal(buildTradePlan({ ...bullish, support: 99.98 }, "LONG").side, "CHỜ");
  assert.equal(buildTradePlan({ ...bullish, support: 80 }, "LONG").side, "CHỜ");
  assert.equal(buildTradePlan({ ...bearish, resistance: 100.02 }, "SHORT").side, "CHỜ");
  assert.equal(buildTradePlan({ ...bearish, resistance: 120 }, "SHORT").side, "CHỜ");
});

test("calculates real R:R at the least favorable entry", () => {
  const long = buildTradePlan(bullish, "LONG");
  const short = buildTradePlan(bearish, "SHORT");
  assert.equal(long.side, "LONG");
  assert.equal(short.side, "SHORT");
  assert.ok(long.sl < long.entryLow && long.entryLow < long.entryHigh && long.entryHigh < long.target);
  assert.ok(short.target < short.entryLow && short.entryLow < short.entryHigh && short.entryHigh < short.sl);
  assert.equal(long.rr, (long.target - long.entryHigh) / (long.entryHigh - long.sl));
  assert.equal(short.rr, (short.entryLow - short.target) / (short.sl - short.entryLow));
  assert.equal(buildTradePlan({ ...bullish, resistance: 100.1 }, "LONG").side, "CHỜ");
  assert.equal(buildTradePlan({ ...bullish, atr14: null }, "LONG").side, "CHỜ");
});

test("filters open, invalid and duplicate candles", () => {
  const h = intervalMs["1h"];
  const candle = { openTime: h, open: 10, high: 12, low: 9, close: 11, volume: 1 };
  const newer = { ...candle, close: 10 };
  const forming = { ...candle, openTime: 2 * h };
  assert.deepEqual(closedCandles([candle, newer, forming, { ...candle, openTime: NaN }], "1h", 2 * h), [newer]);
});

test("aggregates gold candles by time and keeps gaps between sessions", () => {
  const h = intervalMs["1h"];
  const candle = { openTime: 3 * h, open: 10, high: 12, low: 9, close: 11, volume: 1 };
  const all = [candle, { ...candle, openTime: 4 * h }, { ...candle, openTime: 52 * h }];
  assert.deepEqual(aggregateGoldHours(all).map(({ openTime }) => openTime), [0, 4 * h, 52 * h]);
});

test("recognizes explicit tickers without picking symbols out of small talk", () => {
  const resolve = (text) => resolveMarket(text, marketWords(text), ["BTCUSDT", "ETHUSDT", "NEARUSDT"]);
  assert.deepEqual(resolve("Thư Ký xem BTC/USDT và $ETH").symbols, ["BTCUSDT", "ETHUSDT"]);
  assert.deepEqual(resolve("Thư Ký xem ABC-USDT").unsupported, ["ABCUSDT"]);
  assert.deepEqual(resolve("Thư Ký cảm ơn nhé, see you near the station").symbols, []);
  assert.deepEqual(resolve("Thư Ký, btc?").symbols, ["BTCUSDT"]);
  assert.deepEqual(resolve("Thư Ký phân tích btc giúp em").symbols, ["BTCUSDT"]);
  assert.deepEqual(resolve("Thư Ký xem vàng").symbols, ["XAUUSD"]);
});

test("accepts short Vietnamese calls at the start or after a greeting", () => {
  for (const message of ["thư", "hi thư", "Hi thu!", "thư ơi", "Chào Thư", "Thư xem BTC", "cho hỏi Thư Ký"]) {
    assert.equal(hasBotName(message), true, message);
  }
  for (const message of ["thương quá", "thuộc nhóm", "hôm nay thứ hai", "mình gửi thư rồi", "mùa thu đẹp"]) {
    assert.equal(hasBotName(message), false, message);
  }
  assert.deepEqual(marketWords("hi thư"), []);
  assert.deepEqual(marketWords("thư xem BTC"), ["xem", "BTC"]);
});
