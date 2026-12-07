import express from "express";
import { Telegraf } from "telegraf";
import OpenAI from "openai";
import dotenv from "dotenv";
import pg from "pg";
import { marketWords, needsContractList, resolveMarket } from "./lib/symbols.js";
import { analyzeTimeframe, buildSignalEngine } from "./lib/analysis.js";
import { aggregateGoldHours, closedCandles, intervalMs } from "./lib/market-candles.js";

dotenv.config();

const { Pool } = pg;

const app = express();
app.use(express.json());

// ================= ENV =================

const BOT_TOKEN = process.env.BOT_TOKEN;
const GROUP_ID = process.env.GROUP_ID || "";
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const PORT = process.env.PORT || 3001;
const AI_MODEL = process.env.AI_MODEL || "gpt-4.1-mini";
const MEMORY_ENABLED = process.env.MEMORY_ENABLED === "true";
const MEMORY_TURN_LIMIT = 10;
const MEMORY_MESSAGE_LIMIT = MEMORY_TURN_LIMIT * 2;

if (!BOT_TOKEN) throw new Error("Missing BOT_TOKEN");
if (!OPENAI_API_KEY) throw new Error("Missing OPENAI_API_KEY");

const bot = new Telegraf(BOT_TOKEN);
const openai = new OpenAI({ apiKey: OPENAI_API_KEY, timeout: 15_000, maxRetries: 0 });

const db = MEMORY_ENABLED && process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: process.env.DATABASE_TLS_INSECURE !== "true" },
      connectionTimeoutMillis: 5_000,
      query_timeout: 5_000,
    })
  : null;

let botReady = false;
let BOT_ENABLED = true;
let AI_CHAT_ENABLED = false;

const USER_COOLDOWN_MS = 5 * 1000;
const userCooldown = new Map();
const pendingUserTurns = new Map();

let BINGX_SYMBOL_CACHE = [];
let BINGX_SYMBOL_CACHE_TIME = 0;

// ================= PROMPT =================

const SYSTEM_PROMPT = `
Bạn là Thư Ký của cộng đồng trader CDT. Xưng em, nói tiếng Việt thân thiện và thực tế.
Viết tối đa hai câu nhận định về EMA/Sonic R và cấu trúc thị trường dựa trên dữ liệu được cung cấp.
Chỉ nhắc funding, OI, volume khi có dữ liệu và thực sự liên quan.
Không ghi giá, con số, hướng Long/Short, khuyến nghị, tiêu đề hay lời chào. Hệ thống tự in các mục đó.
`;

const CHAT_PROMPT = `
Bạn là Thư Ký, trợ lý cộng đồng trader CDT.

Tính cách:
- Nói chuyện tự nhiên, nhẹ nhàng, nữ tính, gần gũi.
- Có thể xưng "em" khi phù hợp.
- Gọi tên người dùng nếu biết tên.
- Lưu ý xem họ là nam hay nữ để xưng hô cho đúng.
- Nhớ ngữ cảnh gần nhất, trả lời như đang nói tiếp câu chuyện.
- Không nói kiểu "là một AI".
- Không trả lời dài nếu không cần.
- Nếu câu hỏi mơ hồ, hỏi lại ngắn gọn.
- Nếu user hỏi về lệnh cũ, dựa vào memory để trả lời tiếp.
- Nếu user hỏi ngoài trading, trả lời như thư ký cộng đồng.

Xưng hô:
- Nếu memory ghi giới tính Nam thì gọi user là "anh".
- Nếu memory ghi giới tính Nữ thì gọi user là "chị".
- Nếu chưa rõ giới tính thì dùng tên hoặc cách gọi trung tính.
- Nếu không chắc thì dùng "anh/chị", "anh em" hoặc gọi tên, không đoán quá chắc.

Giới hạn:
- Không bịa dữ liệu market nếu không có dữ liệu.
- Không cam kết chắc thắng.
- Không khuyến khích all-in, gồng lỗ, vào lệnh mù.
- Với câu hỏi phân tích coin, nhắc user gọi theo format có coin hoặc từ khóa phân tích/long/short.

Phong cách:
- Câu ngắn.
- Có thể dùng emoji nhẹ.
- Không dùng văn mẫu khô.
`;

// ================= DATABASE MEMORY =================

function normalizeGender(value) {
  const v = String(value || "").trim().toUpperCase();

  if (["MALE", "NAM", "ANH", "M"].includes(v)) return "MALE";
  if (["FEMALE", "NU", "NỮ", "CHI", "CHỊ", "F"].includes(v)) return "FEMALE";

  return "UNKNOWN";
}

function genderText(gender) {
  const g = normalizeGender(gender);

  if (g === "MALE") return "Nam";
  if (g === "FEMALE") return "Nữ";

  return "Chưa rõ";
}

function salutationFromGender(gender) {
  const g = normalizeGender(gender);

  if (g === "MALE") return "anh";
  if (g === "FEMALE") return "chị";

  return "AI_TU_PHAN_TICH";
}

async function initDatabase() {
  if (!db || !MEMORY_ENABLED) {
    console.log("PostgreSQL memory disabled");
    return;
  }

  await db.query(`
    CREATE TABLE IF NOT EXISTS chat_memory (
      id SERIAL PRIMARY KEY,
      chat_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      username TEXT,
      first_name TEXT,
      gender TEXT DEFAULT 'UNKNOWN',
      preferred_mode TEXT DEFAULT 'DEFAULT',
      last_symbol TEXT,
      messages JSONB DEFAULT '[]',
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(chat_id, user_id)
    );
  `);

  await db.query(`
    ALTER TABLE chat_memory
    ADD COLUMN IF NOT EXISTS gender TEXT DEFAULT 'UNKNOWN';
  `);

  console.log("PostgreSQL memory ready ✅");
}

function canUseUserMemory(ctx) {
  return Boolean(
    db && MEMORY_ENABLED && ctx.chat?.id != null && ctx.from?.id != null &&
    !ctx.from.is_bot && !ctx.message?.sender_chat
  );
}

async function inUserOrder(ctx, next) {
  if (!canUseUserMemory(ctx)) return next();

  const key = `${ctx.chat.id}:${ctx.from.id}`;
  const previous = pendingUserTurns.get(key) || Promise.resolve();
  // A failed turn must not block later messages from this user.
  const current = previous.catch(() => {}).then(() => next());
  pendingUserTurns.set(key, current);
  try {
    return await current;
  } finally {
    if (pendingUserTurns.get(key) === current) pendingUserTurns.delete(key);
  }
}

async function getUserMemory(ctx) {
  if (!canUseUserMemory(ctx)) return null;
  const res = await db.query(
    `SELECT * FROM chat_memory WHERE chat_id = $1 AND user_id = $2 LIMIT 1`,
    [String(ctx.chat.id), String(ctx.from.id)]
  );
  return res.rows[0] || null;
}

async function saveUserMemory(ctx, userText, botAnswer, symbol, mode, botMessageId) {
  if (!canUseUserMemory(ctx)) return;

  const time = new Date().toISOString();
  const messageId = ctx.message.message_id;
  const turn = [
    { role: "user", text: userText, time, message_id: messageId },
    { role: "bot", text: botAnswer, time, message_id: botMessageId, symbol, mode },
  ];

  await db.query(
    `
    INSERT INTO chat_memory (
      chat_id, user_id, username, first_name,
      preferred_mode, last_symbol, messages, updated_at
    )
    VALUES ($1, $2, $3, $4, COALESCE($5::text, 'DEFAULT'), $6, $7::jsonb, NOW())
    ON CONFLICT (chat_id, user_id)
    DO UPDATE SET
      username = EXCLUDED.username,
      first_name = EXCLUDED.first_name,
      preferred_mode = COALESCE($5::text, chat_memory.preferred_mode, 'DEFAULT'),
      last_symbol = COALESCE(EXCLUDED.last_symbol, chat_memory.last_symbol),
      messages = (
        SELECT jsonb_agg(recent.message ORDER BY recent.position)
        FROM (
          SELECT message, position
          FROM jsonb_array_elements(
            (CASE WHEN jsonb_typeof(chat_memory.messages) = 'array'
                  THEN chat_memory.messages ELSE '[]'::jsonb END) || EXCLUDED.messages
          ) WITH ORDINALITY AS history(message, position)
          ORDER BY position DESC
          LIMIT $8
        ) AS recent
      ),
      updated_at = NOW()
    WHERE NOT COALESCE(chat_memory.messages @> $9::jsonb, FALSE)
    `,
    [
      String(ctx.chat.id),
      String(ctx.from.id),
      ctx.from.username || null,
      ctx.from.first_name || null,
      mode,
      symbol,
      JSON.stringify(turn),
      MEMORY_MESSAGE_LIMIT,
      JSON.stringify([{ role: "user", message_id: messageId }]),
    ]
  );
}

async function forgetUserMemory(ctx) {
  if (!canUseUserMemory(ctx)) return false;

  await db.query(
    `DELETE FROM chat_memory WHERE chat_id = $1 AND user_id = $2`,
    [String(ctx.chat.id), String(ctx.from.id)]
  );

  return true;
}

async function setUserGender(ctx, gender) {
  if (!canUseUserMemory(ctx)) return false;

  const chatId = String(ctx.chat.id);
  const userId = String(ctx.from.id);
  const username = ctx.from?.username || null;
  const firstName = ctx.from?.first_name || null;
  const nextGender = normalizeGender(gender);

  await db.query(
    `
    INSERT INTO chat_memory (
      chat_id, user_id, username, first_name,
      gender, updated_at
    )
    VALUES ($1, $2, $3, $4, $5, NOW())
    ON CONFLICT (chat_id, user_id)
    DO UPDATE SET
      username = EXCLUDED.username,
      first_name = EXCLUDED.first_name,
      gender = EXCLUDED.gender,
      updated_at = NOW()
    `,
    [chatId, userId, username, firstName, nextGender]
  );

  return true;
}

function memoryText(memory) {
  if (!memory) {
    return `
MEMORY USER:
Không có.

Cách xưng hô:
- Chưa có dữ liệu giới tính.
- Dùng tên hoặc cách gọi trung tính.
- Nếu không chắc, dùng "anh/chị" hoặc gọi tên, không đoán quá chắc.
`;
  }

  const name = memory.first_name || memory.username || "anh em";
  const gender = normalizeGender(memory.gender);
  const salutation = salutationFromGender(gender);

  return `
MEMORY USER:
Tên nên gọi: ${name}
Giới tính trong database: ${genderText(gender)}
Cách xưng hô bắt buộc nếu đã rõ: ${
    salutation === "anh" || salutation === "chị" ? salutation : "Chưa rõ"
  }

Mode hay dùng: ${memory.preferred_mode || "DEFAULT"}
Coin gần nhất: ${memory.last_symbol || "N/A"}

Cách dùng memory:
- Nếu giới tính là Nam thì gọi user là "anh".
- Nếu giới tính là Nữ thì gọi user là "chị".
- Nếu giới tính chưa rõ, dùng tên hoặc cách gọi trung tính; nếu không chắc thì dùng "anh/chị", "anh em" hoặc gọi tên.
- Khi user hỏi tiếp, ưu tiên tin nhắn họ đang trả lời, rồi đến chủ đề ở lượt gần nhất.
- Nếu user từng thích scalp/swing, ưu tiên mode đó khi câu hỏi không ghi rõ.
- Không được nói lộ rằng đang đọc memory.
`;
}

// ================= MODE =================

function detectTradeMode(text, memory = null, replyMode = null) {
  const lower = String(text || "").toLowerCase();

  if (
    lower.includes("scalp") ||
    lower.includes("scalping") ||
    lower.includes("lướt") ||
    lower.includes("luot") ||
    lower.includes("đánh nhanh") ||
    lower.includes("danh nhanh")
  ) {
    return "SCALP";
  }

  if (
    lower.includes("swing") ||
    lower.includes("trung hạn") ||
    lower.includes("trung han") ||
    lower.includes("giữ lệnh") ||
    lower.includes("giu lenh")
  ) {
    return "SWING";
  }

  const savedMode = replyMode || memory?.preferred_mode;
  return savedMode === "SCALP" || savedMode === "SWING" ? savedMode : "DEFAULT";
}

function getModeConfig(mode) {
  if (mode === "SCALP") {
    return {
      mode: "SCALP",
      intervals: [
        { interval: "15m", label: "M15" },
        { interval: "1h", label: "H1" },
      ],
      primaryTf: "M15",
      trendTf: "H1",
      rule: "SCALP: dùng H1 lấy trend, M15 chọn entry. Mục tiêu và SL dựa trên cấu trúc M15.",
    };
  }

  if (mode === "SWING") {
    return {
      mode: "SWING",
      intervals: [
        { interval: "4h", label: "H4" },
        { interval: "1d", label: "D1" },
      ],
      primaryTf: "H4",
      trendTf: "D1",
      rule: "SWING: dùng D1 lấy trend lớn, H4 chọn entry. Mục tiêu và SL dựa trên cấu trúc H4.",
    };
  }

  return {
    mode: "DEFAULT",
    intervals: [
      { interval: "1h", label: "H1" },
      { interval: "4h", label: "H4" },
      { interval: "1d", label: "D1" },
    ],
    primaryTf: "H1",
    trendTf: "H4",
    rule: "DEFAULT: dùng H4 xác định xu hướng, H1 chọn entry và D1 làm bối cảnh.",
  };
}

// ================= ADMIN =================

function isAdmin(ctx) {
  const adminIds = (process.env.ADMIN_IDS || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

  return !ctx.message?.sender_chat && adminIds.includes(String(ctx.from?.id));
}

// ================= BINGX SYMBOL + MARKET DATA =================

const BINGX_BASE_URL = "https://open-api.bingx.com";

function toBingXSymbol(symbol) {
  const s = String(symbol || "").trim().toUpperCase();

  if (!s) return "";
  if (s === "XAUUSD") return "XAUUSD";
  if (s === "USOIL") return "USOIL";
  if (s.includes("-")) return s;

  if (s.endsWith("USDT")) {
    return `${s.slice(0, -4)}-USDT`;
  }

  return s;
}

function fromBingXSymbol(symbol) {
  return String(symbol || "").trim().toUpperCase().replace(/-/g, "");
}

function isBingXSuccess(data) {
  return data && (data.code === 0 || data.code === "0" || data.code === undefined);
}

function normalizeBingXInterval(interval) {
  const map = {
    "1m": "1m",
    "3m": "3m",
    "5m": "5m",
    "15m": "15m",
    "30m": "30m",
    "1h": "1h",
    "2h": "2h",
    "4h": "4h",
    "6h": "6h",
    "8h": "8h",
    "12h": "12h",
    "1d": "1d",
    "1w": "1w",
    "1M": "1M",
  };

  return map[interval] || interval;
}

async function fetchBingXPublic(path, params = {}) {
  const query = new URLSearchParams();

  Object.entries(params).forEach(([key, value]) => {
    if (value !== null && value !== undefined && value !== "") {
      query.append(key, String(value));
    }
  });

  const url = `${BINGX_BASE_URL}${path}${query.toString() ? `?${query.toString()}` : ""}`;

  const res = await fetch(url, {
    signal: AbortSignal.timeout(8_000),
    headers: {
      Accept: "application/json",
      "User-Agent": "CDT-AI-Market-Bot/1.0",
    },
  });

  const text = await res.text();

  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    console.error("BINGX_JSON_ERROR:", {
      status: res.status,
      statusText: res.statusText,
      url,
      raw: text.slice(0, 500),
    });

    throw new Error("BingX trả dữ liệu không phải JSON");
  }

  if (!res.ok || !isBingXSuccess(data)) {
    console.error("BINGX_API_ERROR:", {
      status: res.status,
      statusText: res.statusText,
      url,
      data,
    });

    throw new Error(data?.msg || data?.message || res.statusText || "BingX API error");
  }

  return data;
}

async function getBingXSymbols() {
  const data = await fetchBingXPublic("/openApi/swap/v2/quote/contracts");
  const contracts = Array.isArray(data.data) ? data.data : [];

  if (!contracts.length) {
    console.error("BINGX_SYMBOL_EMPTY:", data);
    throw new Error("Không lấy được danh sách BingX Futures");
  }

  return contracts
    .filter((s) => {
      const symbol = String(s.symbol || "").toUpperCase();
      const status = String(s.status ?? s.state ?? s.contractStatus ?? "").toUpperCase();

      if (!symbol.endsWith("-USDT")) return false;

      if (!status) return true;

      return ["TRADING", "1", "ONLINE", "NORMAL", "AVAILABLE"].includes(status);
    })
    .map((s) => fromBingXSymbol(s.symbol));
}

async function getCachedBingXSymbols() {
  const now = Date.now();

  if (
    BINGX_SYMBOL_CACHE.length > 0 &&
    now - BINGX_SYMBOL_CACHE_TIME < 6 * 60 * 60 * 1000
  ) {
    return BINGX_SYMBOL_CACHE;
  }

  try {
    BINGX_SYMBOL_CACHE = await getBingXSymbols();
    BINGX_SYMBOL_CACHE_TIME = now;

    console.log(`BINGX_SYMBOL_CACHE_READY: ${BINGX_SYMBOL_CACHE.length} symbols`);

    return BINGX_SYMBOL_CACHE;
  } catch (error) {
    console.error("BINGX_SYMBOL_CACHE_ERROR:", error.message);

    BINGX_SYMBOL_CACHE = [
      "BTCUSDT",
      "ETHUSDT",
      "BNBUSDT",
      "SOLUSDT",
      "XRPUSDT",
      "DOGEUSDT",
      "ADAUSDT",
      "AVAXUSDT",
      "LINKUSDT",
      "TONUSDT",
      "SUIUSDT",
      "PEPEUSDT",
      "WIFUSDT",
      "ENAUSDT",
      "ORDIUSDT",
      "ARBUSDT",
      "OPUSDT",
      "APTUSDT",
      "NEARUSDT",
      "INJUSDT",
    ];

    BINGX_SYMBOL_CACHE_TIME = now;
    return BINGX_SYMBOL_CACHE;
  }
}

async function getXauKlines(interval = "1h", limit = 650) {
  const map = {
    "15m": "15m",
    "1h": "1h",
    "4h": "1h",
    "1d": "1d",
  };

  const yahooInterval = map[interval] || "1h";

  const range =
    interval === "1d"
      ? "2y"
      : interval === "4h"
      ? "6mo"
      : "60d";

  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/GC=F` +
    `?interval=${yahooInterval}&range=${range}`;

  const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`Yahoo Finance HTTP ${res.status}`);
  const data = await res.json();

  const result = data?.chart?.result?.[0];

  if (!result) {
    console.error("YAHOO_XAU_ERROR:", data);
    throw new Error("Không lấy được dữ liệu XAU/USD từ Yahoo Finance");
  }

  const timestamps = result.timestamp || [];
  const quote = result.indicators?.quote?.[0];

  if (!quote || timestamps.length === 0) {
    console.error("YAHOO_XAU_EMPTY:", data);
    throw new Error("Dữ liệu XAU/USD rỗng");
  }

  const rawCandles = [];

  for (let i = 0; i < timestamps.length; i++) {
    if (
      quote.open[i] == null ||
      quote.high[i] == null ||
      quote.low[i] == null ||
      quote.close[i] == null
    ) {
      continue;
    }

    rawCandles.push({
      openTime: timestamps[i] * 1000,
      open: Number(quote.open[i]),
      high: Number(quote.high[i]),
      low: Number(quote.low[i]),
      close: Number(quote.close[i]),
      volume: Number(quote.volume?.[i] || 0),
    });
  }

  const now = Date.now();
  const sourceInterval = interval === "4h" ? "1h" : interval;
  const complete = closedCandles(rawCandles, sourceInterval, now);
  const candles = interval === "4h" ? aggregateGoldHours(complete) : complete;
  return closedCandles(candles, interval, now).slice(-limit);
}

function normalizeBingXCandle(k) {
  if (Array.isArray(k)) {
    return {
      openTime: Number(k[0]),
      open: Number(k[1]),
      high: Number(k[2]),
      low: Number(k[3]),
      close: Number(k[4]),
      volume: Number(k[5] || 0),
    };
  }

  return {
    openTime: Number(k.time ?? k.openTime ?? k.t ?? 0),
    open: Number(k.open ?? k.o),
    high: Number(k.high ?? k.h),
    low: Number(k.low ?? k.l),
    close: Number(k.close ?? k.c),
    volume: Number(k.volume ?? k.vol ?? k.v ?? 0),
  };
}

async function getBingXKlines(symbol, interval = "1h", limit = 650) {
  const bingxSymbol = toBingXSymbol(symbol);
  const bingxInterval = normalizeBingXInterval(interval);

  const data = await fetchBingXPublic("/openApi/swap/v3/quote/klines", {
    symbol: bingxSymbol,
    interval: bingxInterval,
    limit,
  });

  const raw = Array.isArray(data.data) ? data.data : [];

  if (!raw.length) {
    console.error("BINGX_KLINE_EMPTY:", {
      symbol: bingxSymbol,
      interval: bingxInterval,
      data,
    });

    throw new Error(`Không lấy được dữ liệu BingX ${bingxSymbol}`);
  }

  const candles = closedCandles(raw.filter(Boolean).map(normalizeBingXCandle), interval).slice(-limit);

  if (!candles.length) {
    console.error("BINGX_KLINE_PARSE_EMPTY:", {
      symbol: bingxSymbol,
      interval: bingxInterval,
      raw: raw.slice(0, 3),
    });

    throw new Error(`Không parse được dữ liệu BingX ${bingxSymbol}`);
  }

  console.log(`KLINE_SOURCE BINGX ${bingxSymbol} ${bingxInterval}: ${candles.length}`);
  return candles;
}

async function getFundingRate(symbol) {
  try {
    const bingxSymbol = toBingXSymbol(symbol);

    const data = await fetchBingXPublic("/openApi/swap/v2/quote/premiumIndex", {
      symbol: bingxSymbol,
    });

    const row = Array.isArray(data.data) ? data.data[0] : data.data;
    const value = row?.lastFundingRate ?? row?.fundingRate ?? row?.last_funding_rate;

    if (value === undefined || value === null) return null;

    return Number(value);
  } catch (error) {
    console.error("BINGX_FUNDING_ERROR:", error.message);
    return null;
  }
}

async function getOpenInterest(symbol) {
  try {
    const bingxSymbol = toBingXSymbol(symbol);

    const data = await fetchBingXPublic("/openApi/swap/v2/quote/openInterest", {
      symbol: bingxSymbol,
    });

    const row = Array.isArray(data.data) ? data.data[0] : data.data;
    const value = row?.openInterest ?? row?.open_interest;

    if (value === undefined || value === null) return null;

    return Number(value);
  } catch (error) {
    console.error("BINGX_OI_ERROR:", error.message);
    return null;
  }
}

// ================= CONTEXT =================

class MarketDataError extends Error {}

async function getMarketContext(symbol, mode = "DEFAULT") {
  const modeConfig = getModeConfig(mode);

  if (symbol === "USOIL") {
    throw new MarketDataError("Dầu chưa có nguồn dữ liệu trong bot.");
  }

  const isXau = symbol === "XAUUSD";

  const [fundingRate, openInterest, ...candleResults] =
    await Promise.all([
      isXau ? null : getFundingRate(symbol),
      isXau ? null : getOpenInterest(symbol),
      ...modeConfig.intervals.map((item) =>
        (isXau
          ? getXauKlines(item.interval, 650)
          : getBingXKlines(symbol, item.interval, 650)
        ).then((candles) => ({
          label: item.label,
          interval: item.interval,
          candles,
        }))
      ),
    ]);

  for (const { label, interval, candles } of candleResults) {
    const duration = intervalMs[interval];
    const last = candles.at(-1);
    const maxAge = isXau ? Math.max(duration * 3, 72 * 60 * 60_000) : duration * 2;
    const minCandles = isXau ? 200 : 610;
    if (candles.length < minCandles || !last || Date.now() - (last.openTime + duration) > maxAge) {
      throw new MarketDataError(`Dữ liệu ${label} thiếu hoặc đã cũ.`);
    }
  }

  const data = {
    symbol,
    modeRule: modeConfig.rule,
    note: isXau
      ? "XAU/USD lấy dữ liệu OHLC từ Yahoo Finance GC=F, không có Funding/OI."
      : "Dữ liệu coin lấy từ BingX USDT Perpetual Futures.",
    fundingRate,
    openInterest,
    frames: candleResults.map((item) =>
      analyzeTimeframe(
        item.candles,
        item.label,
        symbol
      )
    ),
  };

  return {
    ...data,
    engine: buildSignalEngine(data, modeConfig),
  };
}

// ================= FORMAT =================

function fmt(n) {
  if (n == null || !Number.isFinite(Number(n))) return "N/A";

  const num = Number(n);

  if (num >= 1000) return num.toFixed(2);
  if (num >= 1) return num.toFixed(4);
  return num.toPrecision(7);
}

function fmtPct(n) {
  if (n == null || !Number.isFinite(Number(n))) return "N/A";
  return `${Number(n).toFixed(4)}%`;
}

function frameText(f) {
  return `
[${f.tf}]
- Giá: ${fmt(f.price)}
- EMA34: ${fmt(f.ema34)}
- EMA89: ${fmt(f.ema89)}
- EMA200: ${fmt(f.ema200)}
- EMA610: ${fmt(f.ema610)}
- RSI14: ${fmt(f.rsi14)}
- MACD Hist: ${fmt(f.macdHist)}
- Volume: ${fmt(f.volume)}
- AvgVol20: ${fmt(f.avgVol20)}
- ATR14: ${fmt(f.atr14)}
- Support gần nhất: ${fmt(f.support)}
- Resistance gần nhất: ${fmt(f.resistance)}
- Wave: ${f.wave}
`;
}

function historyInput(messages, repliedTurn) {
  return messages
    .filter((m) => (m?.role === "user" || m?.role === "bot") && typeof m.text === "string")
    .map((m) => ({
      role: m.role === "bot" ? "assistant" : "user",
      content: m === repliedTurn ? `[Tin nhắn người dùng đang trả lời]\n${m.text}` : m.text,
    }));
}

async function askChatGPT(userMessage, symbol, mode, memory, history) {
  let data;
  try {
    data = await getMarketContext(symbol, mode);
  } catch (error) {
    console.error("CDT_MARKET_ERROR:", error.message);
    const reason = error instanceof MarketDataError
      ? error.message
      : "Em chưa lấy được dữ liệu thị trường đáng tin cậy.";
    return `${symbol === "XAUUSD" ? "Vàng futures · GC=F" : symbol} · 🟡 Chờ\n${reason}`;
  }

  const { engine } = data;
  const { plan } = engine;
  const frame = data.frames.find(({ tf }) => tf === engine.primaryTf);
  const primary = getModeConfig(mode).intervals.find(({ label }) => label === frame.tf);
  const closedAt = new Date(frame.openTime + intervalMs[primary.interval]);
  const time = new Intl.DateTimeFormat("vi-VN", {
    dateStyle: "short", timeStyle: "short", timeZone: "Asia/Ho_Chi_Minh",
  }).format(closedAt);
  const source = symbol === "XAUUSD" ? "Yahoo Finance · GC=F (vàng futures)" : "BingX Perpetual";
  const conditions = {
    UPTREND: "đang nghiêng tăng",
    PULLBACK_UPTREND: "đang điều chỉnh trong xu hướng tăng",
    DOWNTREND: "đang nghiêng giảm",
    PULLBACK_DOWNTREND: "đang hồi trong xu hướng giảm",
    SIDEWAY: "chưa cho thấy xu hướng rõ",
  };
  const defaultNote = `Theo cấu trúc EMA, giá trên ${engine.primaryTf} ${conditions[engine.marketCondition]}.`;
  let commentary = defaultNote;
  try {
    const response = await openai.responses.create({
      model: AI_MODEL,
      store: false,
      instructions: SYSTEM_PROMPT,
      input: [
        ...history,
        {
          role: "user",
          content: [
            memoryText(memory), data.note, data.modeRule,
            `Funding: ${fmtPct(data.fundingRate == null ? null : data.fundingRate * 100)}`,
            `OI: ${fmt(data.openInterest)}`,
            ...data.frames.map(frameText),
            userMessage,
          ].join("\n"),
        },
      ],
      max_output_tokens: 160,
    });
    const note = response.output_text?.trim();
    if (note && note.length <= 420 && !/[\r\n]|\b(?:long|short|entry|sl|tp\d*)\b|\d[.,]\d|khuyến nghị/i.test(note)) {
      commentary = note;
    }
  } catch (error) {
    console.error("CDT_OPENAI_ANALYSIS_ERROR:", error.message);
  }

  const levels = plan.side === "CHỜ"
    ? [
        "❗️Khuyến nghị: 🟡 Chờ",
        engine.reason,
        `🔹Vùng theo dõi: ${fmt(frame.support)} / ${fmt(frame.resistance)}`,
      ]
    : [
        plan.side === "LONG" ? "❗️Khuyến nghị: 🔵 Long" : "❗️Khuyến nghị: 🔴 Short",
        `🔹Entry: ${fmt(plan.entryLow)} – ${fmt(plan.entryHigh)}`,
        `🔹SL: ${fmt(plan.sl)}`,
        `🔹TP: ${fmt(plan.target)} · R:R ${plan.rr.toFixed(2)}`,
        engine.reason,
      ];
  return [
    `${symbol === "XAUUSD" ? "Vàng" : symbol} · ${source} · Nến ${frame.tf} đóng lúc ${time} (UTC+7)`,
    `❇️ Nhận định: ${commentary}`,
    ...levels.filter(Boolean),
    "⚠️ Tham khảo, không phải lời khuyên đầu tư.",
  ].join("\n");
}

async function askChatOnly(text, memory, history) {
  const response = await openai.responses.create({
    model: AI_MODEL,
    store: false,
    instructions: CHAT_PROMPT,
    input: [
      ...history,
      { role: "user", content: `${memoryText(memory)}\n\nUser hỏi:\n${text}` },
    ],
    max_output_tokens: 350,
  });

  return response.output_text || "Thư Ký chưa trả lời được.";
}

// ================= TELEGRAM BOT =================

function isAllowedGroup(ctx) {
  if (!GROUP_ID) return true;
  return String(ctx.chat?.id) === String(GROUP_ID);
}

function isBotMentioned(ctx) {
  const { text, entities = [] } = ctx.message;
  const username = ctx.botInfo.username.toLowerCase();
  return entities.some(({ type, offset, length }) =>
    type === "mention" && text.slice(offset, offset + length).toLowerCase() === `@${username}`
  ) || /(?:^|[^\p{L}\p{N}_])(?:thư\s+k[ýí]|thu\s+k[yi]|thuky)(?=$|[^\p{L}\p{N}_])/iu.test(text);
}

bot.start(async (ctx) => {
  if (!isAllowedGroup(ctx)) return;
  await ctx.reply("Thư Ký CDT Online ✅");
});

bot.command("ping", async (ctx) => {
  if (!isAllowedGroup(ctx)) return;
  await ctx.reply("pong ✅");
});

bot.command("on", async (ctx) => {
  if (!isAllowedGroup(ctx)) return;
  if (!isAdmin(ctx)) return ctx.reply("Bạn không có quyền dùng lệnh này.");

  BOT_ENABLED = true;
  await ctx.reply("Thư Ký đã bật ✅");
});

bot.command("off", async (ctx) => {
  if (!isAllowedGroup(ctx)) return;
  if (!isAdmin(ctx)) return ctx.reply("Bạn không có quyền dùng lệnh này.");

  BOT_ENABLED = false;
  await ctx.reply("Thư Ký đã tắt trả lời phân tích ⛔");
});

bot.command("ai_on", async (ctx) => {
  if (!isAllowedGroup(ctx)) return;
  if (!isAdmin(ctx)) return ctx.reply("Bạn không có quyền dùng lệnh này.");

  AI_CHAT_ENABLED = true;
  await ctx.reply("Đã bật chat AI ngoài market ✅");
});

bot.command("ai_off", async (ctx) => {
  if (!isAllowedGroup(ctx)) return;
  if (!isAdmin(ctx)) return ctx.reply("Bạn không có quyền dùng lệnh này.");

  AI_CHAT_ENABLED = false;
  await ctx.reply("Đã tắt chat AI ngoài market ⛔");
});

bot.command("forgetme", inUserOrder, async (ctx) => {
  if (!isAllowedGroup(ctx)) return;

  if (ctx.message?.sender_chat) return ctx.reply("Hãy gửi lệnh bằng tài khoản Telegram cá nhân.");
  const ok = await forgetUserMemory(ctx);
  if (!ok) return ctx.reply("Memory chưa được bật hoặc chưa có database.");

  await ctx.reply("Đã xoá memory của bạn trong group này ✅");
});

bot.command("gender", inUserOrder, async (ctx) => {
  if (!isAllowedGroup(ctx)) return;

  if (ctx.message?.sender_chat) return ctx.reply("Hãy gửi lệnh bằng tài khoản Telegram cá nhân.");
  if (!MEMORY_ENABLED || !db) {
    return ctx.reply("Memory/database chưa bật nên chưa lưu giới tính được.");
  }

  const raw = ctx.message.text || "";
  const args = raw.split(" ").slice(1).join(" ").trim().toLowerCase();

  if (!args) {
    const memory = await getUserMemory(ctx);
    const currentGender = genderText(memory?.gender || "UNKNOWN");

    return ctx.reply(
      `Giới tính hiện tại: ${currentGender}\n\n` +
      `Dùng:\n` +
      `/gender nam\n` +
      `/gender nữ\n` +
      `/gender unknown`
    );
  }

  let gender = "UNKNOWN";

  if (["nam", "male", "anh"].includes(args)) gender = "MALE";
  else if (["nữ", "nu", "female", "chị", "chi"].includes(args)) gender = "FEMALE";
  else if (["unknown", "xoa", "xoá", "clear", "reset"].includes(args)) gender = "UNKNOWN";
  else {
    return ctx.reply("Sai cú pháp. Dùng: /gender nam hoặc /gender nữ hoặc /gender unknown");
  }

  const ok = await setUserGender(ctx, gender);
  if (!ok) return ctx.reply("Không lưu được giới tính.");

  const label = genderText(gender);
  await ctx.reply(`Đã cập nhật giới tính: ${label} ✅`);
});

bot.command("status", async (ctx) => {
  if (!isAllowedGroup(ctx)) return;

  await ctx.reply(
    `Bot: CDT\n` +
      `Name: Thư Ký\n` +
      `Group ID: ${ctx.chat?.id}\n` +
      `Bot status: ${BOT_ENABLED ? "ON ✅" : "OFF ⛔"}\n` +
      `AI chat ngoài market: ${AI_CHAT_ENABLED ? "ON ✅" : "OFF ⛔"}\n` +
      `Memory: ${MEMORY_ENABLED && db ? `ON ✅ (${MEMORY_TURN_LIMIT} lượt hỏi–đáp/người/nhóm)` : "OFF ⛔"}\n` +
      `Model: ${AI_MODEL}\n` +
      `EMA: 34/89/200/610\n` +
      `Signal Engine: ON ✅\n` +
      `Data source: BingX Futures`
  );
});

async function answerUserMessage(ctx, text) {
  const memory = await getUserMemory(ctx).catch((error) => {
    console.error("CDT_MEMORY_READ_ERROR:", error.message);
    return null;
  });
  const messages = Array.isArray(memory?.messages)
    ? memory.messages.slice(-MEMORY_MESSAGE_LIMIT)
    : [];
  const messageId = ctx.message.message_id;
  if (messages.some((m) => m?.role === "user" && m.message_id === messageId)) return;

  const replyId = ctx.message.reply_to_message?.message_id;
  const repliedTurn = replyId == null ? null : messages.find(
    (m) => m?.role === "bot" && m.message_id === replyId
  );
  const words = marketWords(text);
  const symbols = needsContractList(words) ? await getCachedBingXSymbols() : [];
  const market = resolveMarket(text, words, symbols);
  const replyOptions = { reply_to_message_id: messageId };
  if (market.unsupported.length) {
    return ctx.reply(`Em chưa xác nhận được mã BingX: ${market.unsupported.join(", ")}.`, replyOptions);
  }
  if (market.symbols.length > 1) {
    return ctx.reply(`Anh/chị muốn em xem mã nào trước: ${market.symbols.join(", ")}?`, replyOptions);
  }
  const activeTurn = repliedTurn || messages.at(-1);
  const continuesTopic = /coin này|con này|chart này|kèo này|xem lại|tiếp|\b(?:entry|sl|stl|tp\d*)\b/iu.test(text);
  const previousSymbol = activeTurn && Object.hasOwn(activeTurn, "symbol")
    ? activeTurn.symbol
    : memory?.last_symbol;
  const symbol = market.symbols[0] || repliedTurn?.symbol || (continuesTopic ? previousSymbol : null);
  if (!symbol && market.hasIntent) {
    return ctx.reply("Anh/chị gửi giúp em mã cần xem, ví dụ BTCUSDT hoặc ETHUSDT.", replyOptions);
  }
  if (!symbol && !AI_CHAT_ENABLED) return;

  await ctx.sendChatAction("typing");
  const history = historyInput(messages, repliedTurn);
  const mode = symbol ? detectTradeMode(text, memory, repliedTurn?.mode) : null;
  const answer = symbol
    ? await askChatGPT(text, symbol, mode, memory, history)
    : await askChatOnly(text, memory, history);

  const sent = await ctx.reply(answer, { reply_to_message_id: messageId });
  try {
    await saveUserMemory(ctx, text, answer, symbol, mode, sent.message_id);
  } catch (error) {
    console.error("CDT_MEMORY_SAVE_ERROR:", error);
  }
}

bot.on("text", async (ctx) => {
  try {
    if (!isAllowedGroup(ctx)) return;

    const text = ctx.message?.text;

    if (!text) return;
    if (text.startsWith("/")) return;
    if (!BOT_ENABLED) return;
    const replyAuthorId = ctx.message.reply_to_message?.from?.id;
    const isReplyToBot = replyAuthorId != null && replyAuthorId === ctx.botInfo.id;
    if (!isBotMentioned(ctx) && !isReplyToBot) return;

    const userId = `${ctx.chat.id}:${ctx.from?.id ?? "unknown"}`;
    const now = Date.now();
    const lastTime = userCooldown.get(userId) || 0;

    if (now - lastTime < USER_COOLDOWN_MS) {
      const wait = Math.ceil((USER_COOLDOWN_MS - (now - lastTime)) / 1000);
      return ctx.reply(`Chờ ${wait}s nữa rồi hỏi tiếp nhé.`);
    }

    userCooldown.set(userId, now);
    setTimeout(() => {
      if (userCooldown.get(userId) === now) userCooldown.delete(userId);
    }, USER_COOLDOWN_MS).unref();

    await inUserOrder(ctx, () => answerUserMessage(ctx, text));
  } catch (error) {
    console.error("CDT_BOT_ERROR:", error);
    await ctx.reply("⚠️ Thư Ký đang bận hoặc market API timeout.");
  }
});

// ================= EXPRESS =================

app.get("/", (_req, res) => {
  res.send("CDT Thư Ký AI Market Bot Running");
});

app.get("/health", (_req, res) => {
  res.status(botReady ? 200 : 503).json({
    ok: botReady,
    bot: BOT_ENABLED ? "ON" : "OFF",
    ai_chat: AI_CHAT_ENABLED ? "ON" : "OFF",
    memory: MEMORY_ENABLED && db ? "ON" : "OFF",
    ema: "34/89/200/610",
    signal_engine: "ON",
    data_source: "BingX Futures",
  });
});

// ================= START =================

await initDatabase();

const server = app.listen(PORT, () => console.log(`Server running on port ${PORT}`));

function stop(signal) {
  const wasReady = botReady;
  botReady = false;
  if (wasReady) {
    try {
      bot.stop(signal);
    } catch (error) {
      console.error("CDT_BOT_STOP_ERROR:", error.message);
    }
  }
  server.close();
}

process.once("SIGINT", () => stop("SIGINT"));
process.once("SIGTERM", () => stop("SIGTERM"));

try {
  await bot.launch({
    dropPendingUpdates: true,
    allowedUpdates: ["message"],
  }, () => {
    botReady = true;
    console.log("CDT Thư Ký bot launched");
  });
} catch (error) {
  console.error("CDT_BOT_LAUNCH_ERROR:", error.message);
  process.exitCode = 1;
} finally {
  botReady = false;
  server.close();
  await db?.end();
}
