const MIN_REWARD_RISK = 1.5;
const MAX_STOP_ATR = 2;
const MAX_ENTRY_DISTANCE = 0.012;

export function buildTradePlan(frame, bias) {
  const { price, atr14: atr, support, resistance } = frame;
  const wait = (reason) => ({ side: "CHỜ", reason });
  if (bias === "CHỜ") return wait("Tín hiệu xu hướng chưa đủ rõ.");
  if (![price, atr, support, resistance].every(Number.isFinite) ||
      price <= 0 || atr <= 0 || support <= 0 || support >= price || resistance <= price) {
    return wait("Chưa xác nhận được ATR hoặc vùng hỗ trợ và kháng cự.");
  }

  const long = bias === "LONG";
  const anchor = long ? support : resistance;
  if (Math.abs(price - anchor) / price > MAX_ENTRY_DISTANCE) {
    return wait("Giá hiện tại cách xa vùng có thể canh vào.");
  }

  const buffer = Math.max(atr * 0.15, price * 0.001);
  const entryLow = long ? support + buffer * 0.2 : Math.max(price, resistance - buffer * 1.5);
  const entryHigh = long ? Math.min(price, support + buffer * 1.5) : resistance - buffer * 0.2;
  const sl = long ? support - buffer : resistance + buffer;
  const target = long ? resistance - buffer : support + buffer;
  const worstEntry = long ? entryHigh : entryLow;
  const risk = long ? worstEntry - sl : sl - worstEntry;
  const reward = long ? target - worstEntry : worstEntry - target;
  if (entryLow >= entryHigh || sl <= 0 || risk <= 0 || risk > MAX_STOP_ATR * atr) {
    return wait("Vùng vào lệnh hoặc khoảng cách tới SL nằm ngoài giới hạn.");
  }

  const rr = reward / risk;
  if (rr < MIN_REWARD_RISK) return wait("Mục tiêu theo cấu trúc giá chưa đạt R:R tối thiểu 1,5.");

  return { side: bias, entryLow, entryHigh, sl, target, rr };
}
