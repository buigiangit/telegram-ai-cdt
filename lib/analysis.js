import { buildTradePlan } from "./trade-plan.js";

// ================= INDICATORS =================

function ema(values, period) {
  if (!values || values.length < period) return null;

  const k = 2 / (period + 1);
  let result = values[0];

  for (let i = 1; i < values.length; i++) {
    result = values[i] * k + result * (1 - k);
  }

  return result;
}

function rsi(values, period = 14) {
  if (!values || values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = values.length - period; i < values.length; i++) {
    const diff = values[i] - values[i - 1];

    if (diff >= 0) gains += diff;
    else losses -= diff;
  }

  if (losses === 0) return 100;

  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

function macd(values) {
  if (!values || values.length < 35) {
    return { macdLine: null, signalLine: null, histogram: null };
  }

  const ema12 = [];
  const ema26 = [];

  for (let i = 26; i <= values.length; i++) {
    ema12.push(ema(values.slice(0, i), 12));
    ema26.push(ema(values.slice(0, i), 26));
  }

  const macdLineArr = ema12.map((v, i) => v - ema26[i]);
  const signalLine = ema(macdLineArr, 9);
  const macdLine = macdLineArr[macdLineArr.length - 1];
  const histogram = macdLine - signalLine;

  return { macdLine, signalLine, histogram };
}

function atr(candles, period = 14) {
  if (!candles || candles.length <= period) return null;

  const trs = [];

  for (let i = 1; i < candles.length; i++) {
    const high = candles[i].high;
    const low = candles[i].low;
    const prevClose = candles[i - 1].close;

    const tr = Math.max(
      high - low,
      Math.abs(high - prevClose),
      Math.abs(low - prevClose)
    );

    trs.push(tr);
  }

  const recent = trs.slice(-period);
  return recent.reduce((sum, v) => sum + v, 0) / recent.length;
}

function avgVolume(candles, period = 20) {
  const recent = candles.slice(-period);
  if (!recent.length) return null;
  const sum = recent.reduce((acc, c) => acc + c.volume, 0);
  return sum / recent.length;
}

function findSwingLevels(candles, lookback = 120, pivot = 2) {
  const recent = candles.slice(-lookback);
  const supports = [];
  const resistances = [];

  for (let i = pivot; i < recent.length - pivot; i++) {
    const c = recent[i];

    let isSwingLow = true;
    let isSwingHigh = true;

    for (let j = i - pivot; j <= i + pivot; j++) {
      if (j === i) continue;
      if (recent[j].low <= c.low) isSwingLow = false;
      if (recent[j].high >= c.high) isSwingHigh = false;
    }

    if (isSwingLow) supports.push(c.low);
    if (isSwingHigh) resistances.push(c.high);
  }

  return { supports, resistances };
}

function nearestLevels(candles, price) {
  const { supports, resistances } = findSwingLevels(candles);

  const below = supports
    .filter((x) => x < price)
    .sort((a, b) => Math.abs(price - a) - Math.abs(price - b));

  const above = resistances
    .filter((x) => x > price)
    .sort((a, b) => Math.abs(price - a) - Math.abs(price - b));

  const fallbackRecent = candles.slice(-80);

  const fallbackSupport = Math.min(...fallbackRecent.map((c) => c.low));
  const fallbackResistance = Math.max(...fallbackRecent.map((c) => c.high));

  return {
    support: below[0] || fallbackSupport,
    resistance: above[0] || fallbackResistance,
  };
}

function detectWave(candles) {
  const recent = candles.slice(-40);
  if (recent.length < 20) return "NEUTRAL";

  const firstHalf = recent.slice(0, 20);
  const secondHalf = recent.slice(20);

  const firstHigh = Math.max(...firstHalf.map((c) => c.high));
  const firstLow = Math.min(...firstHalf.map((c) => c.low));
  const secondHigh = Math.max(...secondHalf.map((c) => c.high));
  const secondLow = Math.min(...secondHalf.map((c) => c.low));

  if (secondHigh > firstHigh && secondLow > firstLow) return "HH_HL";
  if (secondHigh < firstHigh && secondLow < firstLow) return "LH_LL";

  return "RANGE";
}

export function analyzeTimeframe(candles, label, symbol = null) {
  const closes = candles.map((c) => c.close);
  const last = candles[candles.length - 1];

  const ema34 = ema(closes, 34);
  const ema89 = ema(closes, 89);
  const ema200 = ema(closes, 200);
  const ema610 =
    symbol === "XAUUSD"
      ? null
      : ema(closes, 610);
  const rsi14 = rsi(closes, 14);
  const macdData = macd(closes);
  const atr14 = atr(candles, 14);
  const avgVol20 = avgVolume(candles, 20);
  const { support, resistance } = nearestLevels(candles, last.close);
  const wave = detectWave(candles);

  return {
    tf: label,
    openTime: last.openTime,
    price: last.close,
    ema34,
    ema89,
    ema200,
    ema610,
    rsi14,
    macdLine: macdData.macdLine,
    macdSignal: macdData.signalLine,
    macdHist: macdData.histogram,
    volume: last.volume,
    avgVol20,
    atr14,
    support,
    resistance,
    wave,
  };
}

// ================= SIGNAL ENGINE =================

function pctDiff(a, b) {
  if (!a || !b) return null;
  return ((a - b) / b) * 100;
}

function getEmaStructure(f) {
  const { price, ema34, ema89, ema200, ema610 } = f;

  if (!ema34 || !ema89 || !ema200) {
    return "UNKNOWN";
  }

  if (ema610) {
    if (
      price > ema34 &&
      ema34 > ema89 &&
      ema89 > ema200 &&
      ema200 > ema610
    ) {
      return "SUPER_BULL";
    }

    if (
      price < ema34 &&
      ema34 < ema89 &&
      ema89 < ema200 &&
      ema200 < ema610
    ) {
      return "SUPER_BEAR";
    }
  }

  if (
    price > ema34 &&
    ema34 > ema89 &&
    price > ema200
  ) {
    return "BULL";
  }

  if (
    price < ema34 &&
    ema34 < ema89 &&
    price < ema200
  ) {
    return "BEAR";
  }

  if (
    (price > ema89 && price < ema200) ||
    (price < ema89 && price > ema200)
  ) {
    return "MIXED_BETWEEN_EMA89_200";
  }

  return "NEUTRAL";
}

function getMarketCondition(f) {
  const structure = getEmaStructure(f);
  const nearSupportPct = Math.abs(pctDiff(f.price, f.support) || 999);
  const nearResistancePct = Math.abs(pctDiff(f.resistance, f.price) || 999);

  if (structure === "SUPER_BULL" || structure === "BULL") {
    if (f.price <= f.ema34 * 1.01 || nearSupportPct <= 0.6) {
      return "PULLBACK_UPTREND";
    }
    return "UPTREND";
  }

  if (structure === "SUPER_BEAR" || structure === "BEAR") {
    if (f.price >= f.ema34 * 0.99 || nearResistancePct <= 0.6) {
      return "PULLBACK_DOWNTREND";
    }
    return "DOWNTREND";
  }

  return "SIDEWAY";
}

function scoreSignal(primary, trend, fundingRate) {
  let longScore = 0;
  let shortScore = 0;
  const reasons = [];

  const structurePrimary = getEmaStructure(primary);
  const structureTrend = trend ? getEmaStructure(trend) : "UNKNOWN";

  if (["SUPER_BULL", "BULL"].includes(structurePrimary)) longScore += 2;
  if (["SUPER_BEAR", "BEAR"].includes(structurePrimary)) shortScore += 2;

  if (["SUPER_BULL", "BULL"].includes(structureTrend)) longScore += 2;
  if (["SUPER_BEAR", "BEAR"].includes(structureTrend)) shortScore += 2;

  if (primary.price > primary.ema34 && primary.ema34 > primary.ema89) longScore += 1.5;
  if (primary.price < primary.ema34 && primary.ema34 < primary.ema89) shortScore += 1.5;

  if (primary.price > primary.ema200) longScore += 0.8;
  if (primary.price < primary.ema200) shortScore += 0.8;

  if (primary.ema610) {
    if (primary.price > primary.ema610) longScore += 0.7;
    if (primary.price < primary.ema610) shortScore += 0.7;
  }

  if (primary.rsi14 >= 52 && primary.rsi14 <= 72) longScore += 0.8;
  if (primary.rsi14 <= 48 && primary.rsi14 >= 28) shortScore += 0.8;

  if (primary.macdHist > 0) longScore += 0.7;
  if (primary.macdHist < 0) shortScore += 0.7;

  if (primary.volume > primary.avgVol20) {
    if (primary.price > primary.ema34) longScore += 0.5;
    if (primary.price < primary.ema34) shortScore += 0.5;
  }

  if (primary.wave === "HH_HL") longScore += 0.8;
  if (primary.wave === "LH_LL") shortScore += 0.8;

  if (fundingRate !== null && fundingRate !== undefined) {
    const fundingPct = fundingRate * 100;

    if (fundingPct > 0.05) {
      longScore -= 0.4;
      reasons.push("Funding dương cao, cẩn thận long squeeze.");
    }

    if (fundingPct < -0.05) {
      shortScore -= 0.4;
      reasons.push("Funding âm sâu, cẩn thận short squeeze.");
    }
  }

  longScore = Math.max(0, Math.min(10, longScore));
  shortScore = Math.max(0, Math.min(10, shortScore));

  let bias = "CHỜ";

  if (longScore >= 5.5 && longScore - shortScore >= 1) bias = "LONG";
  if (shortScore >= 5.5 && shortScore - longScore >= 1) bias = "SHORT";

  return {
    longScore: Number(longScore.toFixed(1)),
    shortScore: Number(shortScore.toFixed(1)),
    bias,
    reasons,
  };
}

export function buildSignalEngine(data, modeConfig) {
  const primary =
    data.frames.find((f) => f.tf === modeConfig.primaryTf) || data.frames[0];

  const trend =
    data.frames.find((f) => f.tf === modeConfig.trendTf) ||
    data.frames[data.frames.length - 1];

  const signal = scoreSignal(
    primary,
    trend,
    data.fundingRate
  );

  const marketCondition = getMarketCondition(primary);
  const emaStructure = getEmaStructure(primary);
  const plan = buildTradePlan(primary, signal.bias);

  return {
    primaryTf: primary.tf,
    trendTf: trend?.tf || "N/A",
    emaStructure,
    marketCondition,
    longScore: signal.longScore,
    shortScore: signal.shortScore,
    bias: plan.side,
    reason: [plan.reason, ...signal.reasons].filter(Boolean).join(" "),
    plan,
  };
}

