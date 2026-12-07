const frames = {
  M15: { interval: "15m", label: "M15" },
  H1: { interval: "1h", label: "H1" },
  H4: { interval: "4h", label: "H4" },
  D1: { interval: "1d", label: "D1" },
};

const modes = {
  DEFAULT: ["H1", "H4", "D1"],
  SCALP: ["M15", "H1"],
  SWING: ["H4", "D1"],
  M15: ["M15", "H1"],
  H1: ["H1", "H4"],
  H4: ["H4", "D1"],
  D1: ["D1"],
};

const timeframeAliases = new Map([
  ["m15", "M15"], ["15m", "M15"],
  ["h1", "H1"], ["1h", "H1"],
  ["h4", "H4"], ["4h", "H4"],
  ["d1", "D1"], ["1d", "D1"],
]);
const styleWord = /^(?:scalp(?:ing)?|swing|lướt|luot)$/iu;

export function explicitTradeMode(words) {
  const timeframe = words.map((word) => timeframeAliases.get(word.toLowerCase())).find(Boolean);
  if (timeframe) return timeframe;

  const phrase = words.join(" ").toLowerCase();
  if (words.some((word) => /^(?:scalp(?:ing)?|lướt|luot)$/iu.test(word)) ||
      /(?:^| )(?:đánh nhanh|danh nhanh)(?: |$)/u.test(phrase)) return "SCALP";
  if (words.some((word) => word.toLowerCase() === "swing") ||
      /(?:^| )(?:trung hạn|trung han|giữ lệnh|giu lenh)(?: |$)/u.test(phrase)) return "SWING";

  return null;
}

export function isTradeModifier(word) {
  return timeframeAliases.has(word.toLowerCase()) || styleWord.test(word);
}

export function detectTradeMode(requestedMode, savedMode, replyMode) {
  if (requestedMode) return requestedMode;
  if (replyMode && Object.hasOwn(modes, replyMode)) return replyMode;
  return savedMode === "SCALP" || savedMode === "SWING" ? savedMode : "DEFAULT";
}

export function getModeConfig(mode) {
  const labels = Object.hasOwn(modes, mode) ? modes[mode] : modes.DEFAULT;
  const [primaryTf, trendTf = null] = labels;
  return {
    intervals: labels.map((label) => frames[label]),
    primaryTf,
    trendTf,
    rule: trendTf
      ? "Khung chính " + primaryTf + ", xác nhận xu hướng trên " + trendTf + "."
      : "Dùng D1 để đánh giá cấu trúc và các vùng giá.",
  };
}
