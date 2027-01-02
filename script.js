// 流量定期报告（Doraemon版）
// 口径与主题 v1.0.51 一致：查累计计数器 net.total.up/down（last 聚合），
// 只计「超过已见最大值」的增量。共享宿主节点计数器在两套值之间跳变、
// 或重启回落再涨回旧值，都不会重复计入，避免日报虚增到 TB 级。
// 统计周期边界按 UTC 0 点（北京时间 08:00）算；发送时间仍按北京时间判断。
// 面板指标只保留约 4 天，周报/月报不能直接查 7/30 天指标：每天把当日
// 各节点流量存入插件持久目录 daily.json 按日期累积，周/月报优先用累积
// 日数据求和，缺失日期再逐日查指标补（补到的数据同样存入累积）。

let server = null;
try {
  server = require("server");
} catch (e) {
  server = (typeof globalThis !== "undefined" && globalThis.__KOMARI_SERVER__) || null;
}

const UP = "net.total.up";
const DOWN = "net.total.down";
const BEIJING_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

const DEFAULTS = {
  dailyEnabled: true,
  weeklyEnabled: true,
  monthlyEnabled: false,
  dailyTime: "09:00", // 日报北京时间几点几分发送（每分钟检查，错过当天补发）
  weeklyDay: "周一", // 周报星期几发送（周一~周日）
  weeklyTime: "09:00", // 周报几点几分发送
  monthlyDay: 1, // 月报每月几号发送（1-31，超过当月天数按月末）
  monthlyTime: "09:00", // 月报几点几分发送
  showGroupInDetail: true, // 详细行节点名后显示 [分组]；关=只显示节点名。默认开，老配置无此字段也按开
  channel: "system", // system=复用面板通知渠道；telegram=直发 Bot API
  telegramBotToken: "",
  telegramChatId: "",
  fallbackToTelegram: true, // system 发送失败且填了 token 时改直发
  resetAccumulated: false, // 流量清零开关1：与确认开关都打开保存才清掉累积
  resetConfirm: false, // 流量清零开关2（二次确认）：两个都开才清，清完都关掉重新待命
};

// ---------- 纯函数（可测） ----------

function parseList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return String(value == null ? "" : value)
    .split(/[,\n;，；]/)
    .map((v) => v.trim())
    .filter(Boolean);
}

// 排除规则：勾分组=整组排除（新加节点也排除）；但勾了具体节点后，
// 该节点所属分组的整组排除失效，改由具体节点控制——同组没勾的节点
// 保留、新加节点不自动排除。其他没勾具体节点的分组照常整组排除。
// nodes 是判定具体节点所属分组的依据（当前节点列表）。
function exclusionSets(nodes, config) {
  const groups = new Set(parseList(config.excludeGroupsChecked).map((g) => g.trim().toLowerCase()));
  const excludedUuids = new Set(parseList(config.excludeUuids).map((u) => u.trim().toLowerCase()));
  const voidedGroups = new Set();
  for (const node of nodes || []) {
    const uuid = String(node.uuid == null ? "" : node.uuid).trim().toLowerCase();
    if (!excludedUuids.has(uuid)) continue;
    const group = String(node.group == null ? "" : node.group).trim().toLowerCase();
    if (groups.has(group)) voidedGroups.add(group);
  }
  for (const g of voidedGroups) groups.delete(g);
  return { groups, excludedUuids, voidedGroups };
}

function filterNodes(nodes, config) {
  // 只认页面勾选排除（存 exclusions.json，getConfig 合并进来）
  // 节点按 uuid 排除：重名也稳，改名不失效
  const { groups, excludedUuids } = exclusionSets(nodes, config);
  const included = [];
  const skipped = [];
  for (const node of nodes || []) {
    const group = String(node.group == null ? "" : node.group).trim().toLowerCase();
    const uuid = String(node.uuid == null ? "" : node.uuid).trim().toLowerCase();
    if (groups.has(group) || excludedUuids.has(uuid)) skipped.push(node);
    else included.push(node);
  }
  return { included, skipped };
}

// 发送时刻按北京时间判断（统计边界按 UTC，见 utcDayStartMs）
function beijingParts(nowMs) {
  const d = new Date(nowMs + BEIJING_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(), // 0-11
    date: d.getUTCDate(),
    dow: d.getUTCDay(), // 0=周日
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
}

// UTC 某时刻所在日的 00:00（统计日边界，= 北京时间 08:00）
function utcDayStartMs(nowMs) {
  return Math.floor(nowMs / DAY_MS) * DAY_MS;
}

function utcParts(nowMs) {
  const d = new Date(nowMs);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(), // 0-11
    date: d.getUTCDate(),
    dow: d.getUTCDay(), // 0=周日
  };
}

// "HH:MM" -> 当天分钟数；也兼容旧版整点数字 9 / "9"。无效回退 09:00
function timeToMinutes(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(23, Math.max(0, Math.floor(value))) * 60;
  }
  const m = /^\s*(\d{1,2})(?:\s*[:：]\s*(\d{1,2}))?\s*$/.exec(String(value == null ? "" : value));
  if (!m) return 9 * 60;
  const hour = Math.min(23, Math.max(0, Number(m[1])));
  const minute = Math.min(59, Math.max(0, Number(m[2] || 0)));
  return hour * 60 + minute;
}

// 星期配置 -> 周一=1 ... 周日=7；兼容中文与数字，无效回退周一
function weekdayOf(value) {
  const map = { "周一": 1, "周二": 2, "周三": 3, "周四": 4, "周五": 5, "周六": 6, "周日": 7, "周天": 7,
    mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 };
  const key = String(value == null ? "" : value).trim().toLowerCase();
  if (map[key]) return map[key];
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 && n <= 7 ? Math.floor(n) : 1;
}

// 统计周期（UTC 边界）：日报=昨天 UTC 日，周报=本周一 UTC 00:00 到当前时刻，
// 月报=本月 1 号 UTC 00:00 到当前时刻。发送时刻仍按北京时间配置判断（见 tick）。
function periodRange(kind, nowMs) {
  const todayStart = utcDayStartMs(nowMs);
  if (kind === "daily") return { startMs: todayStart - DAY_MS, endMs: todayStart };
  if (kind === "weekly") {
    const dow = utcParts(nowMs).dow;
    const daysSinceMonday = (dow + 6) % 7;
    const thisMonday = todayStart - daysSinceMonday * DAY_MS;
    return { startMs: thisMonday, endMs: nowMs };
  }
  if (kind === "monthly") {
    const p = utcParts(nowMs);
    const thisMonth = Date.UTC(p.year, p.month, 1);
    return { startMs: thisMonth, endMs: nowMs };
  }
  throw new Error("unknown report kind: " + kind);
}

// 旧版北京时间统计周期的起始时刻：仅用于升级过渡防重——本周期已按旧口径
// 定时发过时，换 UTC 口径后同一周期不再重复发；下一周期起始不同，不受影响。
function legacyBeijingPeriodStartMs(kind, nowMs) {
  const shifted = nowMs + BEIJING_OFFSET_MS;
  const todayStart = Math.floor(shifted / DAY_MS) * DAY_MS - BEIJING_OFFSET_MS;
  if (kind === "daily") return todayStart - DAY_MS;
  if (kind === "weekly") return todayStart - ((beijingParts(nowMs).dow + 6) % 7) * DAY_MS;
  if (kind === "monthly") {
    const p = beijingParts(nowMs);
    return Date.UTC(p.year, p.month, 1) - BEIJING_OFFSET_MS;
  }
  return null;
}

function fmtBeijing(ms) {
  const d = new Date(ms + BEIJING_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate()) +
    " " + pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes())
  );
}

// 带秒的北京时间（直发 TG 表头的时间行用）
function fmtBeijingSec(ms) {
  const d = new Date(ms + BEIJING_OFFSET_MS);
  return fmtBeijing(ms) + ":" + String(d.getUTCSeconds()).padStart(2, "0");
}

function fmtUtc(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate()) +
    " " + pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes())
  );
}

// UTC 日期键 YYYY-MM-DD（入参为该 UTC 日 00:00 的 epoch ms，累积按 UTC 日存）
function dateKey(dayStartMs) {
  return fmtUtc(dayStartMs).slice(0, 10);
}

// [startMs,endMs) 内每个 UTC 日的 00:00
function eachDayStart(startMs, endMs) {
  const days = [];
  for (let t = utcDayStartMs(startMs); t < endMs; t += DAY_MS) days.push(t);
  return days;
}

// 单个计数器序列在 [startMs,endMs) 内的增量：
// 周期前采样取最大值作基线；周期内只计超过已见最大值的部分；
// 无基线时周期内首个采样只作基线。
function counterDelta(points, startMs, endMs) {
  const sorted = (points || [])
    .map((p) => ({
      timeMs: typeof p.time === "number" ? (p.time > 1e12 ? p.time : p.time * 1000) : Date.parse(p.time),
      value: p.value,
      count: p.count,
    }))
    .filter((p) => Number.isFinite(p.timeMs) && p.value != null && Number.isFinite(p.value) && p.value >= 0 && p.count !== 0)
    .sort((a, b) => a.timeMs - b.timeMs);
  let maxSeen = null;
  let delta = 0;
  let samples = 0;
  let hasBaseline = false;
  let firstMs = null;
  for (const p of sorted) {
    if (p.timeMs >= endMs) break;
    if (p.timeMs < startMs) {
      hasBaseline = true;
      maxSeen = maxSeen == null ? p.value : Math.max(maxSeen, p.value);
      continue;
    }
    samples += 1;
    if (firstMs == null) firstMs = p.timeMs;
    if (maxSeen == null) maxSeen = p.value;
    else if (p.value > maxSeen) {
      delta += p.value - maxSeen;
      maxSeen = p.value;
    }
  }
  return { delta, samples, hasBaseline, firstMs };
}

// series: public:queryMetrics 返回的 series 数组
function summarize(series, nodes, startMs, endMs) {
  const byKey = new Map();
  for (const item of series || []) {
    byKey.set(item.entity_id + "|" + item.metric_key, item.points || []);
  }
  // 数据完整：有周期前基线，或周期内首个采样在开始后 65 分钟内
  // （指标已过期被截断时首个采样会明显晚于周期开始，据此标记不完整）
  const completeOf = (r) =>
    r.samples > 0 && (r.hasBaseline || (r.firstMs != null && r.firstMs - startMs <= 65 * 60 * 1000));
  return nodes.map((node) => {
    const up = counterDelta(byKey.get(node.uuid + "|" + UP), startMs, endMs);
    const down = counterDelta(byKey.get(node.uuid + "|" + DOWN), startMs, endMs);
    return {
      uuid: node.uuid,
      name: node.name || node.uuid,
      group: node.group || "",
      up: up.delta,
      down: down.delta,
      total: up.delta + down.delta,
      samples: Math.max(up.samples, down.samples),
      complete: completeOf(up) && completeOf(down),
    };
  });
}

function formatBytes(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let value = Math.max(0, bytes || 0);
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return value.toFixed(2) + " " + units[i];
}

const KIND_LABEL = { daily: "日报", weekly: "周报", monthly: "月报" };

// resetAtMsValue：最近一次清零时刻；清零过才在报告里显示一行清零时间，没清零不显示
// showGroupValue：详细行是否在节点名后加 [分组]（配置 showGroupInDetail）；
// 缺省/未传按开处理，只有明确为 false（或字符串 "false"）才关
function buildReport(kind, range, stats, skippedCount, incompleteDays, resetAtMsValue, showGroupValue) {
  const showGroup = showGroupValue !== false && showGroupValue !== "false";
  const sorted = [...stats].sort((a, b) => b.total - a.total);
  const sumUp = sorted.reduce((s, x) => s + x.up, 0);
  const sumDown = sorted.reduce((s, x) => s + x.down, 0);
  const lines = [
    "📊 流量" + KIND_LABEL[kind] + " " + fmtUtc(range.startMs) + " ~ " + fmtUtc(range.endMs) + "（UTC）",
    "总计 ↑ " + formatBytes(sumUp) + " ↓ " + formatBytes(sumDown) + " = " + formatBytes(sumUp + sumDown) +
      "（" + sorted.length + " 台" + (skippedCount ? "，已排除 " + skippedCount + " 台" : "") + "）",
  ];
  if (resetAtMsValue != null && Number.isFinite(resetAtMsValue)) {
    lines.push("清零时间：" + fmtUtc(resetAtMsValue) + "（UTC）");
  }
  // 指标不完整不静默算 0：加一行完整性警告（按既有要求不逐日列日期）。
  // incompleteDays 旧版为日期数组；新版为 { days, nodeCount }，
  // nodeCount 是本期指标不完整的节点数（去重），日报按台数说清。
  const badDays = [...new Set(Array.isArray(incompleteDays) ? incompleteDays : ((incompleteDays && incompleteDays.days) || []))];
  const badNodes = (!Array.isArray(incompleteDays) && incompleteDays && Number.isFinite(incompleteDays.nodeCount))
    ? incompleteDays.nodeCount : null;
  if (badNodes != null && badNodes > 0) {
    if (kind === "daily") {
      lines.push("⚠️ 数据不完整：" + sorted.length + " 台中有 " + badNodes + " 台指标不完整，总计可能偏低");
    } else {
      lines.push("⚠️ 数据不完整：本期有 " + Math.max(badDays.length, 1) + " 天数据不完整，涉及 " + badNodes + " 台，总计可能偏低");
    }
  } else if (badDays.length) {
    lines.push("⚠️ 数据不完整：本期有 " + badDays.length + " 天数据不完整，总计可能偏低");
  }
  lines.push("");
  for (const s of sorted) {
    // 详细行节点名后带分组：节点名 [分组]；分组为空不加空括号；
    // 配置关掉时只显示节点名（与 v0.4.4 格式一致）
    const group = String(s.group == null ? "" : s.group).trim();
    const displayName = showGroup && group ? s.name + " [" + group + "]" : s.name;
    lines.push(
      displayName + "：↑ " + formatBytes(s.up) + " ↓ " + formatBytes(s.down) + " = " + formatBytes(s.total) +
        (s.samples === 0 ? "（无数据）" : ""),
    );
  }
  return lines.join("\n");
}

// 直发 TG（channel=telegram 或 system 失败回退）时插件自己拼表头，
// 与面板通知脚本拼的表头同款；system 渠道不拼，面板脚本会拼，避免重复。
function telegramHeader(kind, nowMs) {
  const label = KIND_LABEL[kind] || "日报";
  return [
    "📊 服务器" + label + " | Komari 通知",
    "",
    "📡 状态：" + label,
    "⏰ 时间：" + fmtBeijingSec(nowMs != null ? nowMs : Date.now()),
    "",
    "💬 详细信息：",
  ].join("\n") + "\n";
}

// Telegram 单条上限 4096 字符，按行切分
function splitMessage(text, limit) {
  const max = limit || 4000;
  if (text.length <= max) return [text];
  const chunks = [];
  let current = "";
  for (const line of text.split("\n")) {
    if (current && current.length + line.length + 1 > max) {
      chunks.push(current);
      current = line;
    } else {
      current = current ? current + "\n" + line : line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

// ---------- 持久存储（插件持久目录） ----------
// sent.json：防重复发送标记。daily.json：按日期累积的每日各节点流量，
// 供周报/月报求和（面板指标只保留约 4 天，直接查 7/30 天必缺数据）。

let memorySent = {};
let memoryDaily = {};
let memoryState = {};
let memoryExclusions = {};
function jsonStore(filename, getMemory, setMemory) {
  try {
    if (typeof __storageDir__ !== "undefined" && __storageDir__) {
      const fs = require("fs");
      const path = __storageDir__ + "/" + filename;
      return {
        read() {
          try { return JSON.parse(fs.readFileSync(path, "utf8")); } catch (e) { return {}; }
        },
        write(data) {
          try { fs.writeFileSync(path, JSON.stringify(data)); } catch (e) { /* 忽略 */ }
        },
      };
    }
  } catch (e) { /* 落到内存 */ }
  return { read: getMemory, write: setMemory };
}
function sentStore() {
  return jsonStore("sent.json", () => memorySent, (data) => { memorySent = data; });
}
function dailyStore() {
  return jsonStore("daily.json", () => memoryDaily, (data) => { memoryDaily = data; });
}
// state.json：清零状态（开关待命标记 + 最近一次清零时刻），与防重 sent.json 分开存
function stateStore() {
  return jsonStore("state.json", () => memoryState, (data) => { memoryState = data; });
}

// exclusions.json：管理页面勾选的排除项 {uuids:[], groups:[]}
function exclusionsStore() {
  return jsonStore("exclusions.json", () => memoryExclusions, (data) => { memoryExclusions = data; });
}
function getExclusions() {
  const data = exclusionsStore().read() || {};
  return { uuids: parseList(data.uuids), groups: parseList(data.groups) };
}
function setExclusions(params) {
  const data = {
    uuids: [...new Set(parseList(params && params.uuids))],
    groups: [...new Set(parseList(params && params.groups))],
    updatedAt: new Date().toISOString(),
  };
  exclusionsStore().write(data);
  console.log("[traffic-report] exclusions saved: " + data.uuids.length + " node(s), " + data.groups.length + " group(s)");
  return { saved: true, uuids: data.uuids, groups: data.groups };
}

// 流量清零：只清累积 daily.json，保留 sent.json 防重标记。
// 记住最近一次清零的精确时刻 resetAt（持久存 state.json，重启/升级不丢，
// 再次清零覆盖为最新时刻）：本周内清零，周报从清零时刻起算；本月内清零，
// 月报从清零时刻起算。清零时刻之前的流量不计入、不回补——否则 tick 补
// 最近 4 天、周/月报补缺日、今天实时查询都会把刚清掉的数据加回来，
// 清零后周报/月报当前也不会是 0。清零当天只累积清零时刻之后那一段。
function resetAccumulated(nowMs) {
  const now = nowMs != null ? nowMs : Date.now();
  const clearedDays = Object.keys(dailyStore().read() || {}).length;
  dailyStore().write({});
  const state = stateStore().read() || {};
  state.resetCutoffMs = utcDayStartMs(now); // 清零所在 UTC 日 00:00（兼容旧版字段）
  state.resetAtMs = now;
  state.resetAt = new Date(now).toISOString();
  stateStore().write(state);
  console.log("[traffic-report] accumulated traffic reset at " + fmtBeijing(now) + " (Beijing), cleared " + clearedDays + " day(s)");
  return { reset: true, clearedDays, cutoff: dateKey(state.resetCutoffMs), resetAt: state.resetAt, resetAtBeijing: fmtBeijing(now), resetAtUtc: fmtUtc(now) };
}

// 最近一次清零的精确时刻（epoch ms）；旧版只存了 resetAt ISO / 截止日时也能读
function resetAtMs() {
  const state = stateStore().read() || {};
  if (typeof state.resetAtMs === "number" && Number.isFinite(state.resetAtMs)) return state.resetAtMs;
  const parsed = state.resetAt ? Date.parse(state.resetAt) : NaN;
  if (Number.isFinite(parsed)) return parsed;
  return typeof state.resetCutoffMs === "number" ? state.resetCutoffMs : null;
}

function resetCutoffMs() {
  const at = resetAtMs();
  return at == null ? null : utcDayStartMs(at);
}

// 某日累积记录是否可信：清零当天只认「清零时刻之后那一段」的记录
// （partialFromMs 与最近清零时刻一致）；旧版存的清零当天整日记录含
// 清零前流量，不能用，要删掉按清零时刻重新查那一段。
function storedDayUsable(dayStartMs, record) {
  if (!record || !record.nodes) return false;
  // 旧版按北京时间日存的累积（startMs 是北京 00:00）与 UTC 日对不上，不能用，
  // 当缺失处理，逐日补查后按 UTC 日覆盖
  if (record.startMs != null && record.startMs !== dayStartMs) return false;
  const at = resetAtMs();
  if (at == null) return true;
  if (dayStartMs + DAY_MS <= at) return false; // 整日在清零前
  if (dayStartMs < at && record.partialFromMs !== at) return false; // 清零当天但不是清零后那段
  return true;
}

// 配置双开关触发清零（二次确认防误操作）：面板保存配置会自动重载插件，
// load/tick 时检查。「流量清零」与「确认清零」两个开关都打开且未触发过
// 才清零；只开一个不清（记日志提醒）。任一开关关掉 -> 解除待命，
// 下次两个都打开可再次清零。避免开关一直开着每次重载都清。
function maybeResetFromConfig(config, nowMs) {
  const state = stateStore().read() || {};
  const bothOn = !!(config.resetAccumulated && config.resetConfirm);
  if (!bothOn) {
    if (config.resetAccumulated || config.resetConfirm) {
      console.log("[traffic-report] reset not confirmed: both switches must be on, nothing cleared");
    }
    if (state.resetSwitchArmed) {
      state.resetSwitchArmed = false;
      stateStore().write(state);
    }
    return null;
  }
  if (state.resetSwitchArmed) return null;
  const result = resetAccumulated(nowMs);
  const next = stateStore().read() || {};
  next.resetSwitchArmed = true;
  stateStore().write(next);
  return result;
}

// 累积保留天数：月报要本月全月，留 70 天足够
const DAILY_KEEP_DAYS = 70;

function statsTotal(stats) {
  return (stats || []).reduce((sum, s) => sum + (s.total != null ? s.total : (s.up || 0) + (s.down || 0)), 0);
}
function recordTotal(record) {
  return record && record.nodes ? statsTotal(Object.values(record.nodes)) : 0;
}

// 把某日各节点流量存入累积（同日重复计算直接覆盖，以最新口径为准）。
// options.partialFromMs：清零当天只存清零时刻之后那一段时标明起始时刻。
// options.partialUntilMs：当日未完的每小时部分累积（防面板指标被清/容器重启
// 回滚后整日无数据）；部分累积与已有记录逐节点取最大值合并，只增不减。
// 防丢铁律：新查到全零/无采样时绝不覆盖已有有数据的累积记录。
function storeDay(dayStartMs, stats, nowMs, options) {
  // 整日在清零时刻之前的不存入累积（日报照常发送，只是不再累积旧数据）
  const resetAt = resetAtMs();
  if (resetAt != null && dayStartMs + DAY_MS <= resetAt) return dailyStore().read() || {};
  const store = dailyStore();
  const all = store.read() || {};
  const key = dateKey(dayStartMs);
  const existing = all[key];
  const isPartial = !!(options && options.partialUntilMs != null);
  if (existing && recordTotal(existing) > 0 &&
      (!(stats || []).some((s) => (s.samples || 0) > 0) || statsTotal(stats) === 0)) {
    return all; // 指标疑似被清：保留已有累积，不被空结果冲掉
  }
  const nodes = {};
  for (const s of stats || []) {
    nodes[s.uuid] = {
      uuid: s.uuid, name: s.name, group: s.group || "",
      up: s.up, down: s.down, total: s.total,
      samples: s.samples || 0, complete: isPartial ? false : !!s.complete,
    };
  }
  if (isPartial && existing && existing.nodes) {
    // 部分累积逐节点取最大值：重启后只能查到重启后那段时，
    // 不把重启前已攒下的当日流量冲小
    for (const old of Object.values(existing.nodes)) {
      const cur = nodes[old.uuid];
      if (!cur) { nodes[old.uuid] = { ...old, complete: false }; continue; }
      cur.up = Math.max(cur.up || 0, old.up || 0);
      cur.down = Math.max(cur.down || 0, old.down || 0);
      cur.total = cur.up + cur.down;
      cur.samples = Math.max(cur.samples || 0, old.samples || 0);
    }
  }
  all[key] = {
    startMs: dayStartMs,
    nodes,
    updatedAt: new Date(nowMs != null ? nowMs : Date.now()).toISOString(),
  };
  if (options && options.partialFromMs != null) {
    all[key].partialFromMs = options.partialFromMs;
  }
  if (isPartial) {
    all[key].partial = true;
    all[key].partialUntilMs = options.partialUntilMs;
  }
  // 清理过旧日期
  const cutoff = dateKey(utcDayStartMs(nowMs != null ? nowMs : Date.now()) - DAILY_KEEP_DAYS * DAY_MS);
  for (const key of Object.keys(all)) if (key < cutoff) delete all[key];
  store.write(all);
  return all;
}

// 用累积日数据聚合 [startMs,endMs)：返回已覆盖日期的 stats 与缺失日期列表。
// 存储里有、但当前已被排除配置命中的节点不计入；当前节点即使整周无记录
// 也保留一行（samples=0 显示无数据）。
function aggregateStoredDays(all, range, included, config) {
  const byUuid = new Map();
  for (const node of included) {
    byUuid.set(node.uuid, {
      uuid: node.uuid, name: node.name || node.uuid, group: node.group || "",
      up: 0, down: 0, total: 0, samples: 0, complete: true,
    });
  }
  const missingDays = [];
  const incompleteDays = [];
  const incompleteNodeUuids = new Set();
  // 判定「具体节点使所属分组失效」需要全部节点作依据，不能逐个 saved
  // 单独过滤（单看没勾的同组节点会误判分组仍生效）。用当前节点 +
  // 周期内全部累积记录作依据算一次生效分组。
  const universe = [...included];
  for (const dayStart of eachDayStart(range.startMs, range.endMs)) {
    const record = all && all[dateKey(dayStart)];
    if (record && record.nodes && (record.startMs == null || record.startMs === dayStart)) {
      universe.push(...Object.values(record.nodes));
    }
  }
  const { groups: effectiveGroups, excludedUuids } = exclusionSets(universe, config);
  for (const dayStart of eachDayStart(range.startMs, range.endMs)) {
    const key = dateKey(dayStart);
    const record = all && all[key];
    // 旧版北京时间日累积 startMs 对不上 UTC 日：当缺失，补查后覆盖
    if (!record || !record.nodes || (record.startMs != null && record.startMs !== dayStart)) {
      missingDays.push(dayStart);
      // 整日缺失：当前每台都算不完整，不静默算 0
      for (const node of included) {
        incompleteNodeUuids.add(node.uuid);
        const agg = byUuid.get(node.uuid);
        if (agg) agg.complete = false;
      }
      continue;
    }
    // 当天完整 = 计入的每台都完整；任一台不完整/缺记录都算不完整
    let dayComplete = true;
    const seenUuids = new Set();
    for (const saved of Object.values(record.nodes)) {
      // 按当前排除规则过滤（生效分组 / 具体勾选节点）
      const savedGroup = String(saved.group == null ? "" : saved.group).trim().toLowerCase();
      const savedUuid = String(saved.uuid == null ? "" : saved.uuid).trim().toLowerCase();
      if (effectiveGroups.has(savedGroup) || excludedUuids.has(savedUuid)) continue;
      let agg = byUuid.get(saved.uuid);
      if (!agg) {
        // 已删除/改名的节点：流量真实发生过，保留计入
        agg = { uuid: saved.uuid, name: saved.name || saved.uuid, group: saved.group || "", up: 0, down: 0, total: 0, samples: 0, complete: true };
        byUuid.set(saved.uuid, agg);
      }
      agg.up += saved.up || 0;
      agg.down += saved.down || 0;
      agg.total += saved.total != null ? saved.total : (saved.up || 0) + (saved.down || 0);
      agg.samples += saved.samples || 0;
      seenUuids.add(saved.uuid);
      if (!saved.complete) {
        // 无采样也算不完整：应有数据却没有，总计可能偏低
        dayComplete = false;
        agg.complete = false;
        incompleteNodeUuids.add(saved.uuid);
      }
    }
    // 当前节点当天没有累积记录（离线/新加/指标被清）：同样算不完整
    for (const node of included) {
      if (!seenUuids.has(node.uuid)) {
        dayComplete = false;
        incompleteNodeUuids.add(node.uuid);
        const agg = byUuid.get(node.uuid);
        if (agg) agg.complete = false;
      }
    }
    if (!dayComplete) incompleteDays.push(key);
  }
  return { stats: [...byUuid.values()], missingDays, incompleteDays, incompleteNodeUuids: [...incompleteNodeUuids] };
}

// ---------- 取数与发送 ----------

async function getConfig() {
  let saved = {};
  if (server && server.getConfig) {
    try { saved = (await server.getConfig()) || {}; } catch (e) { saved = {}; }
  }
  // 旧版整点迁移：dailyHour/weeklyHour/monthlyHour（及更早的统一 sendHour）
  // 没保存过新 HH:MM 时沿用旧整点，如 8 -> "08:00"
  for (const [timeKey, hourKey] of [["dailyTime", "dailyHour"], ["weeklyTime", "weeklyHour"], ["monthlyTime", "monthlyHour"]]) {
    if (saved[timeKey] == null) {
      const oldHour = saved[hourKey] != null ? saved[hourKey] : saved.sendHour;
      if (oldHour != null) {
        const mins = timeToMinutes(oldHour);
        saved[timeKey] = String(Math.floor(mins / 60)).padStart(2, "0") + ":" + String(mins % 60).padStart(2, "0");
      }
    }
    delete saved[hourKey];
  }
  delete saved.sendHour;
  const config = Object.assign({}, DEFAULTS, saved);
  const checked = getExclusions();
  config.excludeUuids = checked.uuids;
  config.excludeGroupsChecked = checked.groups;
  return config;
}

async function fetchNodes() {
  const result = await server.call("common:getNodes", {});
  if (Array.isArray(result)) return result;
  return Object.values(result || {});
}

const GRANULARITY_MS = { daily: 5 * 60 * 1000, weekly: 30 * 60 * 1000, monthly: 2 * 3600 * 1000 };

async function fetchSeries(kind, range, uuids) {
  const step = GRANULARITY_MS[kind];
  // 周期前多带 2 个粒度作基线窗口
  const queryStart = range.startMs - 2 * step;
  const maxPoints = Math.ceil((range.endMs - queryStart) / step) + 2;
  const all = [];
  for (let i = 0; i < uuids.length; i += 10) {
    const chunk = uuids.slice(i, i + 10);
    const payload = await server.call("public:queryMetrics", {
      start: new Date(queryStart).toISOString(),
      end: new Date(range.endMs).toISOString(),
      entity_ids: chunk,
      metric_keys: [UP, DOWN],
      max_points: maxPoints,
      aggregation_by_metric: { [UP]: "last", [DOWN]: "last" },
      fill_empty: false,
    });
    const series = (payload && payload.series) || [];
    for (const item of series) all.push(item);
  }
  return all;
}

// 查某一天（UTC 日）各节点流量
async function fetchDayStats(dayStartMs, included) {
  return fetchRangeStats(dayStartMs, dayStartMs + DAY_MS, included);
}

// 查任意区间各节点流量（清零当天查清零时刻到当天结束那一段）
async function fetchRangeStats(startMs, endMs, included) {
  const range = { startMs, endMs };
  const series = await fetchSeries("daily", range, included.map((n) => n.uuid));
  return summarize(series, included, range.startMs, range.endMs);
}

// 某日应累积的区间：清零当天从清零时刻起，其余整日；整日在清零前返回 null
function accumulateRangeForDay(dayStartMs) {
  const resetAt = resetAtMs();
  if (resetAt != null && dayStartMs + DAY_MS <= resetAt) return null;
  const startMs = resetAt != null && dayStartMs < resetAt ? resetAt : dayStartMs;
  return { startMs, endMs: dayStartMs + DAY_MS, partialFromMs: startMs > dayStartMs ? startMs : null };
}

// 某日最近一次补查时刻（内存）：发送前自检靠它避免与每小时 tick
// 刚跑完的回填重复查指标；进程重启后清零，最多多查一次
const lastDayCollectAttemptMs = {};

// 计算某日并存入累积；已有完整记录则跳过（除非 force 覆盖）
async function collectDay(dayStartMs, included, options) {
  const opts = options || {};
  const range = accumulateRangeForDay(dayStartMs);
  if (!range) return { day: dateKey(dayStartMs), skipped: true, reason: "before-reset" };
  const existing = (dailyStore().read() || {})[dateKey(dayStartMs)];
  if (existing && !existing.partial && storedDayUsable(dayStartMs, existing) && !opts.force &&
      Object.values(existing.nodes || {}).some((n) => n.complete)) {
    return { day: dateKey(dayStartMs), skipped: true };
  }
  // 清零当天只查清零时刻之后那一段，存入累积也只存这一段
  lastDayCollectAttemptMs[dateKey(dayStartMs)] = opts.nowMs != null ? opts.nowMs : Date.now();
  const stats = await fetchRangeStats(range.startMs, range.endMs, included);
  storeDay(dayStartMs, stats, opts.nowMs, { partialFromMs: range.partialFromMs });
  return { day: dateKey(dayStartMs), stats };
}

// 指标只保留约 4 天：每次 tick 把最近 4 个完整日里缺失/不完整的补齐存入，
// 插件停机一两天或中途安装也能在指标过期前把日数据攒下来。
const BACKFILL_DAYS = 4;
async function collectRecentDays(config, nowMs) {
  const todayStart = utcDayStartMs(nowMs);
  const all = dailyStore().read() || {};
  const wanted = [];
  const resetAt = resetAtMs();
  for (let i = 1; i <= BACKFILL_DAYS; i += 1) {
    const dayStart = todayStart - i * DAY_MS;
    if (resetAt != null && dayStart + DAY_MS <= resetAt) continue; // 整日在清零前不回补
    const record = all[dateKey(dayStart)];
    if (!storedDayUsable(dayStart, record) || record.partial ||
        !Object.values(record.nodes || {}).some((n) => n.complete)) wanted.push(dayStart);
  }
  if (!wanted.length) return [];
  const nodes = await fetchNodes();
  const { included } = filterNodes(nodes, config);
  const results = [];
  for (const dayStart of wanted) {
    try {
      results.push(await collectDay(dayStart, included, { nowMs, force: true }));
    } catch (err) {
      console.log("[traffic-report] collect " + dateKey(dayStart) + " failed: " + (err && err.message));
      results.push({ day: dateKey(dayStart), error: String(err && err.message) });
    }
  }
  return results;
}

// 每小时把今天（UTC 日）截至现在的流量存成部分累积。面板指标若在
// 日界后、日报发送前被清（容器重启/回滚），昨天完整日还没来得及
// collect，日报只能查到全零；有了每小时部分累积，日报可退而用
// 最后一次部分累积（最多缺最后一小时），周/月报同理兜底。
async function collectTodayPartial(config, nowMs) {
  const todayStart = utcDayStartMs(nowMs);
  const range = accumulateRangeForDay(todayStart);
  if (!range || nowMs - range.startMs < 5 * 60 * 1000) return null;
  const nodes = await fetchNodes();
  const { included } = filterNodes(nodes, config);
  const stats = await fetchRangeStats(range.startMs, nowMs, included);
  storeDay(todayStart, stats, nowMs, {
    partialFromMs: range.partialFromMs,
    partialUntilMs: nowMs,
  });
  return { day: dateKey(todayStart), partial: true };
}

// 把某日已存累积（完整日或每小时部分累积）逐节点取最大值并入 stats：
// 三报统一的防丢兜底——指标被清后实时查变小/全零时，已攒下的累积不丢。
// 只读 daily.json，不发任何查询。
function mergeStoredDayInto(stats, dayStartMs, included) {
  const record = (dailyStore().read() || {})[dateKey(dayStartMs)];
  if (!record || !record.nodes || (record.startMs != null && record.startMs !== dayStartMs)) return stats;
  if (!storedDayUsable(dayStartMs, record)) return stats;
  const includedUuids = new Set((included || []).map((n) => n.uuid));
  const byUuid = new Map(stats.map((x) => [x.uuid, x]));
  for (const saved of Object.values(record.nodes)) {
    if (includedUuids.size && !includedUuids.has(saved.uuid)) continue;
    const cur = byUuid.get(saved.uuid);
    if (!cur) continue;
    cur.up = Math.max(cur.up || 0, saved.up || 0);
    cur.down = Math.max(cur.down || 0, saved.down || 0);
    cur.total = cur.up + cur.down;
    cur.samples = Math.max(cur.samples || 0, saved.samples || 0);
    // 累积是完整日记录（非部分累积、非清零后片段）时，合并结果
    // 至少有完整日的量，恢复完整标记，避免指标被清后误报不完整；
    // 部分累积只兜底数值，不恢复标记
    if (saved.complete && !record.partial && record.partialFromMs == null) cur.complete = true;
  }
  return stats;
}

// 周报/月报取数：完整日优先累积日数据求和，缺失日期逐日查指标补并存入累积；
// 今天未完，实时查截至当前时刻合并，不存入累积（避免把半天当完整日）。
// 本周期内清过零的，从最近清零时刻起算：清零前完整日不查不补、也不标缺失，
// 清零当天只算清零时刻之后那一段（累积里存的也是这一段），今天实时查同样
// 从清零时刻起——清零后立刻发周报/月报，当前就是 0。
async function statsForRange(range, included, config, nowMs) {
  const todayStart = utcDayStartMs(nowMs);
  const resetAt = resetAtMs();
  const effectiveStartMs = resetAt != null ? Math.max(range.startMs, resetAt) : range.startMs;
  const effectiveRange = { startMs: effectiveStartMs, endMs: range.endMs };
  // 清零当天若存的是旧版整日记录（含清零前流量），先删掉，改为按清零时刻补查那一段
  if (resetAt != null && effectiveStartMs === resetAt && resetAt < todayStart) {
    const resetDayStart = utcDayStartMs(resetAt);
    const all = dailyStore().read() || {};
    const record = all[dateKey(resetDayStart)];
    if (record && !storedDayUsable(resetDayStart, record)) {
      delete all[dateKey(resetDayStart)];
      dailyStore().write(all);
    }
  }
  const completeRange = { startMs: effectiveStartMs, endMs: Math.min(range.endMs, todayStart) };
  let { stats, missingDays, incompleteDays, incompleteNodeUuids } = aggregateStoredDays(
    dailyStore().read() || {}, completeRange, included, config,
  );
  // 发送前自检（只在生成报告时跑，不进每分钟 tick）：缺失日 +
  // 最近 BACKFILL_DAYS 天内不完整日（全零/只有部分累积）各补查一次，
  // 指标还在就能补齐；每小时 tick 刚补查过的靠尝试时刻缓存跳过，
  // 不重复查。更旧的不完整日指标已过期，补查无用，只在报告里标注。
  const refillDays = new Set(missingDays);
  for (const key of incompleteDays) {
    const dayStart = Date.parse(key + "T00:00:00Z");
    if (!Number.isFinite(dayStart)) continue;
    if (dayStart < todayStart - BACKFILL_DAYS * DAY_MS) continue;
    const lastAttempt = lastDayCollectAttemptMs[key];
    if (lastAttempt != null && nowMs - lastAttempt < 65 * 60 * 1000) continue;
    refillDays.add(dayStart);
  }
  if (refillDays.size) {
    for (const dayStart of refillDays) {
      const dayRange = accumulateRangeForDay(dayStart);
      if (!dayRange) continue; // 整日在清零前：不回补
      lastDayCollectAttemptMs[dateKey(dayStart)] = nowMs;
      const dayStats = await fetchRangeStats(dayRange.startMs, dayRange.endMs, included);
      storeDay(dayStart, dayStats, nowMs, { partialFromMs: dayRange.partialFromMs });
    }
    ({ stats, missingDays, incompleteDays, incompleteNodeUuids } = aggregateStoredDays(
      dailyStore().read() || {}, completeRange, included, config,
    ));
    // 补查后仍缺失的日子（指标已清且无累积）同样标注，不静默算 0
    for (const dayStart of missingDays) {
      const key = dateKey(dayStart);
      if (!incompleteDays.includes(key)) incompleteDays.push(key);
    }
  }
  incompleteDays.sort();
  const incompleteUuidSet = new Set(incompleteNodeUuids || []);
  if (range.endMs > todayStart && effectiveStartMs < range.endMs) {
    const partialRange = { startMs: Math.max(effectiveStartMs, todayStart), endMs: range.endMs };
    const series = await fetchSeries("daily", partialRange, included.map((n) => n.uuid));
    const partial = summarize(series, included, partialRange.startMs, partialRange.endMs);
    // 今天指标若已被清/重启回滚，实时查只剩重启后那段甚至全零：
    // 与每小时存的今日部分累积逐节点取最大值兜底（只读累积，不加查询）
    mergeStoredDayInto(partial, todayStart, included);
    const byUuid = new Map(stats.map((x) => [x.uuid, x]));
    for (const item of partial) {
      let agg = byUuid.get(item.uuid);
      if (!agg) { agg = { ...item, up: 0, down: 0, total: 0, samples: 0 }; byUuid.set(item.uuid, agg); stats.push(agg); }
      agg.up += item.up; agg.down += item.down; agg.total += item.total; agg.samples += item.samples;
      if (!item.complete) {
        // 今日指标不完整（无基线/首采样太晚/无采样）同样计数警告
        agg.complete = false;
        incompleteUuidSet.add(item.uuid);
        const key = dateKey(todayStart);
        if (!incompleteDays.includes(key)) incompleteDays.push(key);
      }
    }
  }
  return {
    stats,
    incompleteDays,
    incomplete: { days: incompleteDays, nodeCount: incompleteUuidSet.size },
    effectiveRange,
  };
}

async function sendViaSystem(text, kind) {
  // 复用面板现有通知渠道（当前为 JavaScript TG 脚本），event 按报告类型
  // 传 DReport/WReport/MReport，适配现有 TG 模板脚本对三报的分别处理。
  // admin:sendNotification 参数是 { event: EventMessage }，event 字段要放对象不是字符串。
  const eventName = { daily: "DReport", weekly: "WReport", monthly: "MReport" }[kind] || "DReport";
  await server.call("admin:sendNotification", {
    event: {
      event: eventName,
      emoji: "📊",
      time: new Date().toISOString(),
      message: text,
      clients: [],
    },
  });
}

async function sendViaTelegram(text, config, kind, nowMs) {
  if (!config.telegramBotToken || !config.telegramChatId) {
    throw new Error("telegramBotToken / telegramChatId 未配置");
  }
  // 直发没有面板通知脚本拼表头，插件自己拼（日报/周报/月报对应状态）
  for (const chunk of splitMessage(telegramHeader(kind, nowMs) + text)) {
    const res = await fetch(
      "https://api.telegram.org/bot" + config.telegramBotToken + "/sendMessage",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: config.telegramChatId, text: chunk }),
      },
    );
    if (res && res.ok === false) throw new Error("Telegram API HTTP " + res.status);
  }
}

async function sendReport(text, config, kind, nowMs) {
  if (config.channel === "telegram") {
    await sendViaTelegram(text, config, kind, nowMs);
    return "telegram";
  }
  try {
    await sendViaSystem(text, kind);
    return "system";
  } catch (err) {
    if (config.fallbackToTelegram && config.telegramBotToken && config.telegramChatId) {
      console.log("[traffic-report] system channel failed, fallback to telegram: " + err.message);
      await sendViaTelegram(text, config, kind, nowMs);
      return "telegram-fallback";
    }
    throw err;
  }
}

// 生成并发送一期报告；force=true 手动触发：跳过防重且不写 sent 标记，定时照常发
async function runReport(kind, options) {
  const opts = options || {};
  const config = opts.config || (await getConfig());
  const nowMs = opts.nowMs != null ? opts.nowMs : Date.now();
  const range = periodRange(kind, nowMs);
  const marker = kind + ":" + range.startMs;

  const store = sentStore();
  const sent = store.read();
  const legacyMarker = kind + ":" + legacyBeijingPeriodStartMs(kind, nowMs);
  if (!opts.force && (sent[marker] || sent[legacyMarker])) {
    return { skipped: true, reason: "already-sent", marker };
  }

  const nodes = await fetchNodes();
  const { included, skipped } = filterNodes(nodes, config);
  let stats;
  let incomplete = { days: [], nodeCount: 0 };
  let displayRange = range;
  if (kind === "daily") {
    stats = await fetchDayStats(range.startMs, included);
    // 与周/月报同一防丢算法：指标被清/重启回滚后实时查变小或全零时，
    // 并入昨日已存累积（完整日或每小时部分累积）逐节点取最大值，
    // 不发全零/偏小日报（只读累积，不加查询）
    const beforeTotal = statsTotal(stats);
    mergeStoredDayInto(stats, range.startMs, included);
    if (statsTotal(stats) > beforeTotal) {
      console.log("[traffic-report] daily metrics shrunk/empty, merged accumulated " + dateKey(range.startMs));
    }
    // 日报计算时把当日各节点流量存入累积，供周报/月报求和
    // （dryRun 预览同样存，数据本身有效；发送失败也不影响累积）。
    // 若昨天正是清零当天，日报照常发整日，但存入累积的只能是清零时刻
    // 之后那一段，否则周报/月报会把清零前流量加回来。
    const dayRange = accumulateRangeForDay(range.startMs);
    if (dayRange && dayRange.partialFromMs != null) {
      const partialStats = await fetchRangeStats(dayRange.startMs, dayRange.endMs, included);
      storeDay(range.startMs, partialStats, nowMs, { partialFromMs: dayRange.partialFromMs });
    } else if (dayRange) {
      storeDay(range.startMs, stats, nowMs);
    }
    // 按不完整台数判定：任一台指标不完整（含无采样）就警告并写明台数，
    // 不再是全台都不完整才警告
    const badNodes = stats.filter((s) => !s.complete).length;
    if (badNodes > 0) incomplete = { days: [dateKey(range.startMs)], nodeCount: badNodes };
  } else {
    // 周报/月报：指标保留期约 4 天不够整周期，用累积日数据求和、缺日补查；
    // 本周期内清过零的从清零时刻起算，报告时间范围也从清零时刻显示
    let effectiveRange;
    ({ stats, incomplete, effectiveRange } = await statsForRange(range, included, config, nowMs));
    if (effectiveRange) displayRange = effectiveRange;
  }
  // 全台无采样 = 指标疑似被清/面板刚重启，定时报告先延迟不发、
  // 不写防重标记，后续 tick 自动重试（指标恢复或累积补齐后发正确版）；
  // 到北京时间 22:00 仍全零才发，并带异常警告，不静默发空报告。
  const allZero = stats.length > 0 && stats.every((s) => (s.samples || 0) === 0);
  if (allZero && !opts.force && !opts.dryRun && beijingParts(nowMs).hour < 22) {
    console.log("[traffic-report] " + marker + " deferred: all nodes have no data");
    return { deferred: true, reason: "all-zero-no-data", marker };
  }
  let text = buildReport(kind, displayRange, stats, skipped.length, incomplete, resetAtMs(), config.showGroupInDetail);
  if (allZero) {
    text = "⚠️ 数据异常：全台无数据，疑似面板指标丢失（重启/回滚），本期数字不可信\n" + text;
  }

  if (opts.dryRun) return { dryRun: true, marker, text, stats, skipped: skipped.length };

  const via = await sendReport(text, config, kind, nowMs);
  if (!opts.force) {
    sent[marker] = new Date(nowMs).toISOString();
    // 只保留最近 40 个标记
    const keys = Object.keys(sent).sort();
    while (keys.length > 40) delete sent[keys.shift()];
    store.write(sent);
  }
  console.log("[traffic-report] " + marker + " sent via " + via + ", nodes=" + included.length + " skipped=" + skipped.length);
  return { sent: true, via, marker, text };
}

// 每分钟检查一次：北京时间到了各自发送时刻（日报 HH:MM、周报星期几+HH:MM、
// 月报几号+HH:MM）且本周期未发就发；错过时刻在同一周期内后续补发，
// 防重标记保证不重复。这样不依赖插件 cron 的时区（实测按 UTC 跑）。
let lastCollectHourBucket = null;
async function tick(nowMs) {
  const config = await getConfig();
  const now = nowMs != null ? nowMs : Date.now();
  const parts = beijingParts(now);
  // 不管日报是否启用、是否到发送时间，先把最近几天的日数据攒进累积，
  // 赶在指标过期（约 4 天）之前；已有完整记录时不查指标、无开销。
  // 每分钟 tick，但补齐累积每小时最多跑一次（已有完整记录时本来就无开销，
  // 数据不完整时避免每分钟反复查指标）
  const hourBucket = Math.floor(now / 3600000);
  if ((config.dailyEnabled || config.weeklyEnabled || config.monthlyEnabled) &&
      hourBucket !== lastCollectHourBucket) {
    lastCollectHourBucket = hourBucket;
    try {
      await collectRecentDays(config, now);
      await collectTodayPartial(config, now);
    } catch (err) {
      console.log("[traffic-report] collectRecentDays failed: " + (err && err.message));
    }
  }
  const nowMinutes = parts.hour * 60 + parts.minute;
  const due = [];
  if (config.dailyEnabled && nowMinutes >= timeToMinutes(config.dailyTime)) due.push("daily");
  // 周报：到配置星期几的时刻后发本周（周一至当前）；错过那天，本周（周一~周日）内后续补发
  const todayWeekday = ((parts.dow + 6) % 7) + 1; // 周一=1 ... 周日=7
  const weeklyWeekday = weekdayOf(config.weeklyDay);
  if (config.weeklyEnabled && (todayWeekday > weeklyWeekday ||
      (todayWeekday === weeklyWeekday && nowMinutes >= timeToMinutes(config.weeklyTime)))) due.push("weekly");
  // 月报：到配置几号的时刻后发本月（1号至当前）；错过那天，本月内后续补发。
  // 配置超过当月天数（如 31 号遇到 30 天的月）按当月最后一天。
  const lastDateOfMonth = new Date(Date.UTC(parts.year, parts.month + 1, 0)).getUTCDate();
  const monthlyDate = Math.min(lastDateOfMonth,
    Math.max(1, Math.floor(Number(config.monthlyDay)) || 1));
  if (config.monthlyEnabled && (parts.date > monthlyDate ||
      (parts.date === monthlyDate && nowMinutes >= timeToMinutes(config.monthlyTime)))) due.push("monthly");
  const results = [];
  for (const kind of due) {
    try {
      results.push(await runReport(kind, { config, nowMs: now }));
    } catch (err) {
      console.log("[traffic-report] " + kind + " failed: " + (err && err.message));
      results.push({ kind, error: String(err && err.message) });
    }
  }
  return results;
}

function load() {
  if (!server) throw new Error("server module unavailable");
  // 每分钟触发，内部按北京时间判断是否到点（精确到分）
  server.cron("* * * * *", () => {
    tick().catch((err) => console.log("[traffic-report] tick failed: " + (err && err.message)));
  });
  // 手动触发/预览（管理员 RPC）：params {kind:"daily"|"weekly"|"monthly", dryRun?:bool, force?:bool}
  // 插件 RPC handler 同步返回，异步任务在后台跑，结果看插件日志；dryRun 文本同步算不出，
  // 故预览也走日志输出。
  // 流量清零走管理页面按钮（pages/admin.html）：点击后 confirm 弹窗，
  // 确定才调用 plugin:trafficReportReset {confirm:true}。
  if (server.registerRPC) {
    // 流量清零（管理员 RPC）：二次确认，params 必须带 {"confirm":true} 才清
    server.registerRPC("plugin:trafficReportReset", (params) => {
      if (!params || params.confirm !== true) {
        return { reset: false, reason: "confirm required: pass {\"confirm\":true}" };
      }
      return resetAccumulated(Date.now());
    });
    server.registerRPC("plugin:trafficReportGetExclusions", () => getExclusions());
    server.registerRPC("plugin:trafficReportSetExclusions", (params) => setExclusions(params || {}));
    server.registerRPC("plugin:trafficReportNow", (params) => {
      const kind = (params && params.kind) || "daily";
      runReport(kind, { dryRun: !!(params && params.dryRun), force: !!(params && params.force) })
        .then((r) => console.log("[traffic-report] manual " + kind + ": " + JSON.stringify(r && (r.text || r))))
        .catch((err) => console.log("[traffic-report] manual " + kind + " failed: " + (err && err.message)));
      return { started: true, kind };
    });
  }
  console.log("[traffic-report] loaded");
}

function unload() {
  console.log("[traffic-report] unloaded");
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    DEFAULTS, parseList, filterNodes, exclusionSets, beijingParts, utcDayStartMs, utcParts, fmtUtc, periodRange,
    timeToMinutes, weekdayOf,
    dateKey, eachDayStart, counterDelta, summarize, formatBytes, buildReport, telegramHeader, splitMessage,
    storeDay, aggregateStoredDays, collectDay, collectRecentDays, collectTodayPartial, statsForRange, mergeStoredDayInto,
    resetAccumulated, maybeResetFromConfig, resetCutoffMs, resetAtMs, getExclusions, setExclusions,
    runReport, tick, load, unload,
    _setServer(s) { server = s; },
    _resetSent() { memorySent = {}; },
    _resetDaily() { memoryDaily = {}; lastCollectHourBucket = null; },
    _getDaily() { return memoryDaily; },
    _setDaily(data) { memoryDaily = data || {}; },
    _resetState() { memoryState = {}; },
    _getState() { return memoryState; },
    _getSent() { return memorySent; },
    _resetExclusions() { memoryExclusions = {}; },
  };
}
