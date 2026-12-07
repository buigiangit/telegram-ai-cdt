import assert from "node:assert/strict";
import test from "node:test";
import { hasBotName, marketWords, needsContractList, resolveMarket } from "../lib/symbols.js";
import { detectTradeMode, explicitTradeMode, getModeConfig, isTradeModifier } from "../lib/trade-mode.js";

test("recognizes the group's compact analysis requests", () => {
  const cases = [
    ["btc thư", "BTCUSDT", "H1"],
    ["btc h1 thư", "BTCUSDT", "H1"],
    ["btc m15 thư", "BTCUSDT", "M15"],
    ["btc 15m thu", "BTCUSDT", "M15"],
    ["btc 1d thư", "BTCUSDT", "D1"],
    ["btc scalp thư", "BTCUSDT", "M15"],
    ["btc swing thư", "BTCUSDT", "H4"],
    ["eth scalp thư", "ETHUSDT", "M15"],
    ["Thư Ký, eth 4h", "ETHUSDT", "H4"],
  ];
  for (const [message, symbol, timeframe] of cases) {
    assert.equal(hasBotName(message), true, message);
    const words = marketWords(message);
    const requested = explicitTradeMode(words);
    const tickers = words.filter((word) => !isTradeModifier(word));
    assert.equal(needsContractList(tickers), true, message);
    assert.deepEqual(resolveMarket(message, tickers, ["BTCUSDT", "ETHUSDT"]).symbols, [symbol], message);
    assert.equal(getModeConfig(detectTradeMode(requested)).primaryTf, timeframe, message);
  }
});

test("preserves normal greetings and distinguishes them from market requests", () => {
  for (const message of ["hi thư", "thư ơi", "Cảm ơn thư!", "hello Thư Ký"]) {
    assert.equal(hasBotName(message), true, message);
    assert.equal(explicitTradeMode(marketWords(message)), null, message);
  }
  assert.equal(hasBotName("mùa thu"), false);
  assert.equal(hasBotName("mình gửi thư rồi"), false);
});

test("applies an explicit timeframe before reply context or saved style", () => {
  assert.equal(detectTradeMode(explicitTradeMode(["btc", "scalp", "h1"]), "SWING", "M15"), "H1");
  assert.equal(detectTradeMode(null, "SCALP", "D1"), "D1");
  assert.equal(detectTradeMode(null, "SCALP"), "SCALP");
  assert.equal(detectTradeMode(null, "D1"), "DEFAULT");
  assert.deepEqual(getModeConfig("D1").intervals.map(({ interval }) => interval), ["1d"]);
  assert.equal(getModeConfig("D1").trendTf, null);
});

test("accepts Vietnamese spelling variants as calls and removes them before parsing the market", () => {
  for (const alias of ["thu", "thư", "thú", "thù", "thủ", "thũ", "thụ", "thứ", "thừ", "thử", "thữ", "thự"]) {
    for (const message of [alias, "Hi " + alias.toUpperCase() + "!"]) {
      assert.equal(hasBotName(message), true, message);
      assert.deepEqual(marketWords(message), [], message);
    }
    const market = ("BTC H1 " + alias + "!").normalize("NFD");
    assert.equal(hasBotName(market), true, market);
    assert.deepEqual(marketWords(market), ["BTC", "H1"], market);
  }
  assert.equal(hasBotName("thủng hỗ trợ"), false);
  assert.equal(hasBotName("bình thường mà"), false);
});
