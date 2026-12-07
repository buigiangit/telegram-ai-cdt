const aliases = new Map([
  ["XAU", "XAUUSD"], ["XAUUSD", "XAUUSD"], ["GOLD", "XAUUSD"], ["VANG", "XAUUSD"], ["VÀNG", "XAUUSD"],
  ["OIL", "USOIL"], ["DAU", "USOIL"], ["DẦU", "USOIL"], ["WTI", "USOIL"], ["USOIL", "USOIL"],
]);

const marketIntent = /phân tích|phan tich|chart|scalp|swing|kèo|xem|\b(?:long|short|entry)\b/iu;
const ignored = new Set("AI BOT LONG SHORT BUY SELL ENTRY TP TP1 TP2 SL STL STOP LOSS ROI SAO HOM NAY PHAN TICH CO DUOC KHONG GIUP XEM SCALP SCALPING SWING EMA SONIC FUNDING OI CALL LENH THU KY THUKY KI".split(" "));

const fullBotName = /(?:^|[^\p{L}\p{N}_])(?:thư\s+k[ýí]|thu\s+k[yi]|thuky)(?=$|[^\p{L}\p{N}_])/iu;
const shortBotName = /^\s*(?:(?:hi|hello|chào|chao|alo|ê|ơi)[\s,!]+)?th[uúùủũụưứừửữự](?=$|[^\p{L}\p{N}_])/iu;

const shortBotNameAtEnd = /(?:^|[^\p{L}\p{N}_])th[úùủũụưứừửữự](?:\s+ơi)?[\s.!?,…]*$/iu;
const asciiBotNameAtEnd = /^(?:\s*[$#]?[a-z0-9/-]+){1,3}\s+thu[\s.!?,…]*$/iu;

export function hasBotName(text) {
  const normalized = text.normalize("NFC");
  return fullBotName.test(normalized) || shortBotName.test(normalized) ||
    shortBotNameAtEnd.test(normalized) || asciiBotNameAtEnd.test(normalized);
}

export function marketWords(text) {
  const body = text.normalize("NFC")
    .replace(/@[a-z0-9_]+\b/giu, " ")
    .replace(fullBotName, " ")
    .replace(shortBotName, " ")
    .replace(shortBotNameAtEnd, " ")
    .replace(asciiBotNameAtEnd, (match) => match.replace(/\s+thu[\s.!?,…]*$/iu, " "))
    .trim();
  return body.match(/[$#]?[\p{L}\p{N}]+(?:[-/][\p{L}\p{N}]+)?/gu) ?? [];
}

function isNamedTicker(words, index) {
  return /^(?:xem|tích|tich|chart|coin|mã|long|short|scalp|swing)$/iu.test(words[index - 1] ?? "");
}

export function needsContractList(words) {
  return words.some((word, index) => {
    if (!/^[$#]?[a-z0-9]+(?:[-/]usdt)?$/i.test(word) || aliases.has(word.toUpperCase())) return false;
    return /usdt$|^[$#]/i.test(word) || words.length === 1 ||
      isNamedTicker(words, index) || /^[A-Z0-9]+$/.test(word);
  });
}

export function resolveMarket(text, words, supported = []) {
  const known = new Set(supported);
  const symbols = new Set();
  const unsupported = new Set();
  const hasIntent = marketIntent.test(text);
  for (const [index, word] of words.entries()) {
    const upper = word.replace(/^[$#]/, "").toUpperCase();
    const pair = /^([A-Z0-9]{1,24})[-/]?USDT$/.exec(upper);
    if (pair) {
      const symbol = pair[1] + "USDT";
      if (known.has(symbol)) symbols.add(symbol);
      else unsupported.add(symbol);
      continue;
    }
    const alias = aliases.get(upper);
    if (alias) {
      if (words.length === 1 || hasIntent || word === upper || /^[$#]/.test(word)) symbols.add(alias);
      continue;
    }
    if (ignored.has(upper) || !/^[A-Z0-9]{1,24}$/.test(upper)) continue;
    if ((words.length === 1 || /^[$#]/.test(word) || (hasIntent && (word === upper || isNamedTicker(words, index)))) &&
        known.has(upper + "USDT")) symbols.add(upper + "USDT");
  }
  return { symbols: [...symbols], unsupported: [...unsupported], hasIntent };
}
