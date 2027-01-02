const test = require("node:test");
const assert = require("node:assert/strict");
const plugin = require("../script.js");

const GB = 1024 ** 3;
const pt = (iso, value) => ({ time: iso, value, count: 1 });

// 北京时间 2026-12-27 09:00 = UTC 01:00（周日）
const SUN_0900_BJ = Date.UTC(2026, 11, 27, 1, 0, 0);
// 北京时间 2026-12-28 09:00（周一）
const MON_0900_BJ = Date.UTC(2026, 11, 28, 1, 0, 0);

test("统计周期边界按 UTC 0 点（北京时间 08:00），发送仍按北京时间", () => {
  const daily = plugin.periodRange("daily", SUN_0900_BJ);
  // 昨天 = UTC 12-26 00:00 ~ 12-27 00:00（北京时间 12-26 08:00 ~ 12-27 08:00）
  assert.equal(daily.startMs, Date.UTC(2026, 11, 26, 0, 0, 0));
  assert.equal(daily.endMs, Date.UTC(2026, 11, 27, 0, 0, 0));

  const weekly = plugin.periodRange("weekly", SUN_0900_BJ);
  // 本周一 UTC 12-21 00:00 ~ 当前时刻
  assert.equal(weekly.startMs, Date.UTC(2026, 11, 21, 0, 0, 0));
  assert.equal(weekly.endMs, SUN_0900_BJ);

  const monthly = plugin.periodRange("monthly", SUN_0900_BJ);
  assert.equal(monthly.startMs, Date.UTC(2026, 11, 1, 0, 0, 0)); // 12-01 00:00 UTC
  assert.equal(monthly.endMs, SUN_0900_BJ);
});

test("勾选多分组与多节点排除（按分组名+uuid，大小写不敏感）", () => {
  const nodes = [
    { uuid: "a", name: "node-a", group: "game" },
    { uuid: "b", name: "node-b", group: "Game" },
    { uuid: "c", name: "node-c", group: "aws" },
    { uuid: "d", name: "node-d", group: "aws" },
    { uuid: "e", name: "node-e", group: "" },
  ];
  const { included, skipped } = plugin.filterNodes(nodes, {
    excludeGroupsChecked: ["game"],
    excludeUuids: ["D"],
  });
  assert.deepEqual(included.map((n) => n.uuid), ["c", "e"]);
  assert.deepEqual(skipped.map((n) => n.uuid), ["a", "b", "d"]);

  // 勾了具体节点 a（game），game 整组排除失效：同组 b 保留；
  // aws 没勾具体节点，整组排除照常；e 单独勾选排除
  const multi = plugin.filterNodes(nodes, {
    excludeGroupsChecked: ["game", "aws"],
    excludeUuids: ["e", "A"],
  });
  assert.deepEqual(multi.included.map((n) => n.uuid), ["b"]);
  assert.deepEqual(multi.skipped.map((n) => n.uuid), ["a", "c", "d", "e"]);

  const none = plugin.filterNodes(nodes, {});
  assert.equal(none.included.length, 5);
});

test("排除规则举例：game 4台勾分组+具体3台=排除3保留1，新加不自动排除", () => {
  const game = [1, 2, 3, 4].map((i) => ({ uuid: "g" + i, name: "game-" + i, group: "game" }));
  const onlyGroup = plugin.filterNodes(game, { excludeGroupsChecked: ["game"], excludeUuids: [] });
  assert.equal(onlyGroup.skipped.length, 4);
  const withSpecific = plugin.filterNodes(
    [...game, { uuid: "g5", name: "game-5", group: "game" }],
    { excludeGroupsChecked: ["game"], excludeUuids: ["g1", "g2", "g3"] },
  );
  assert.deepEqual(withSpecific.skipped.map((n) => n.uuid), ["g1", "g2", "g3"]);
  assert.deepEqual(withSpecific.included.map((n) => n.uuid), ["g4", "g5"]);
});

test("周报累积聚合也按具体节点失效规则（没勾的同组节点计入）", () => {
  const dayStart = plugin.utcDayStartMs(SUN_0900_BJ) - 24 * 3600 * 1000;
  const nodes = [1, 2, 3, 4].map((i) => ({ uuid: "g" + i, name: "game-" + i, group: "game" }));
  const config = { excludeGroupsChecked: ["game"], excludeUuids: ["g1", "g2", "g3"] };
  const { included } = plugin.filterNodes(nodes, config);
  const saved = {};
  for (const n of nodes) saved[n.uuid] = { ...n, up: 10, down: 20, total: 30, samples: 5, complete: true };
  const all = { [plugin.dateKey(dayStart)]: { startMs: dayStart, nodes: saved } };
  const { stats } = plugin.aggregateStoredDays(all, { startMs: dayStart, endMs: dayStart + 24 * 3600 * 1000 }, included, config);
  assert.deepEqual(stats.map((s) => s.uuid), ["g4"]);
  assert.equal(stats[0].total, 30);
});

test("计数器跳变不虚增（guog 双计数器场景）", () => {
  const start = Date.UTC(2026, 11, 25, 16, 0, 0);
  const end = start + 24 * 3600 * 1000;
  // 基线在高套 4.00GB，周期内在 38MB 与 4.01GB 之间反复跳
  const points = [
    pt(new Date(start - 300000).toISOString(), 4.0 * GB),
    pt(new Date(start + 3600000).toISOString(), 38 * 1024 * 1024),
    pt(new Date(start + 7200000).toISOString(), 4.01 * GB),
    pt(new Date(start + 10800000).toISOString(), 40 * 1024 * 1024),
    pt(new Date(start + 14400000).toISOString(), 4.02 * GB),
  ];
  const { delta } = plugin.counterDelta(points, start, end);
  assert.ok(Math.abs(delta - 0.02 * GB) < 1024, "delta=" + delta);
});

test("正常增长与重启回落", () => {
  const start = 0;
  const end = 24 * 3600 * 1000;
  const points = [
    pt(new Date(-300000).toISOString(), 1 * GB),
    pt(new Date(3600000).toISOString(), 3 * GB),
    pt(new Date(7200000).toISOString(), 0.1 * GB), // 重启清零
    pt(new Date(10800000).toISOString(), 2 * GB), // 涨回但未超旧最大值，不重复计
    pt(new Date(14400000).toISOString(), 3.5 * GB),
  ];
  const { delta } = plugin.counterDelta(points, start, end);
  assert.ok(Math.abs(delta - 2.5 * GB) < 1024, "delta=" + delta);
});

test("无基线时首个采样只作基线；无数据为 0", () => {
  const points = [pt(new Date(3600000).toISOString(), 5 * GB), pt(new Date(7200000).toISOString(), 6 * GB)];
  assert.equal(plugin.counterDelta(points, 0, 24 * 3600 * 1000).delta, 1 * GB);
  assert.deepEqual(plugin.counterDelta([], 0, 1), { delta: 0, samples: 0, hasBaseline: false, firstMs: null });
  assert.equal(plugin.counterDelta([pt(new Date(0).toISOString(), null)], 0, 1).delta, 0);
});

function mockServer(config) {
  const calls = [];
  const daily = plugin.periodRange("daily", SUN_0900_BJ);
  const seriesFor = (uuid, base) => [
    {
      entity_id: uuid, metric_key: "net.total.up",
      points: [pt(new Date(daily.startMs - 300000).toISOString(), base), pt(new Date(daily.startMs + 3600000).toISOString(), base + 1 * GB)],
    },
    {
      entity_id: uuid, metric_key: "net.total.down",
      points: [pt(new Date(daily.startMs - 300000).toISOString(), base), pt(new Date(daily.startMs + 3600000).toISOString(), base + 2 * GB)],
    },
  ];
  return {
    calls,
    async getConfig() { return config; },
    cron(expr, fn) { calls.push(["cron", expr]); this._tick = fn; },
    registerRPC(name) { calls.push(["rpc", name]); },
    async call(method, params) {
      calls.push([method, params]);
      if (method === "common:getNodes") {
        return {
          a: { uuid: "a", name: "game-godhost-guog", group: "game" },
          b: { uuid: "b", name: "node-b", group: "aws" },
          c: { uuid: "c", name: "node-c", group: "aws" },
        };
      }
      if (method === "public:queryMetrics") {
        return { series: params.entity_ids.flatMap((id) => seriesFor(id, 10 * GB)) };
      }
      if (method === "admin:sendNotification") return { ok: true };
      throw new Error("unexpected " + method);
    },
  };
}

test("runReport：勾选排除 game，走 system 渠道，防重复", async () => {
  plugin._resetSent();
  plugin._resetDaily();
  const server = mockServer({});
  plugin._resetExclusions(); plugin.setExclusions({groups:["game"],uuids:[]}); plugin._setServer(server);

  const r1 = await plugin.runReport("daily", { nowMs: SUN_0900_BJ });
  assert.equal(r1.sent, true);
  assert.equal(r1.via, "system");
  assert.match(r1.text, /node-b/);
  assert.doesNotMatch(r1.text, /guog/);
  assert.match(r1.text, /已排除 1 台/);
  assert.match(r1.text, /3\.00 GB/); // 每台 ↑1 ↓2

  const query = server.calls.find((c) => c[0] === "public:queryMetrics");
  assert.deepEqual(query[1].entity_ids, ["b", "c"]); // game 节点根本不查
  assert.equal(query[1].aggregation_by_metric["net.total.up"], "last");

  const r2 = await plugin.runReport("daily", { nowMs: SUN_0900_BJ });
  assert.equal(r2.skipped, true);
  const sends = server.calls.filter((c) => c[0] === "admin:sendNotification");
  assert.equal(sends.length, 1);
  // 参数必须是 { event: EventMessage }，event 是对象不是字符串
  assert.equal(typeof sends[0][1].event, "object");
  assert.equal(sends[0][1].event.event, "DReport"); // 日报 event 适配现有 TG 模板
  assert.match(sends[0][1].event.message, /流量/);
  assert.doesNotMatch(sends[0][1].event.message, /服务器日报/); // system 渠道面板脚本拼表头，插件不重复拼
});

test("runReport：默认什么都不排除，game 节点也计入", async () => {
  plugin._resetExclusions();
  plugin._resetSent();
  plugin._resetDaily();
  const server = mockServer({});
  plugin._setServer(server);
  const r = await plugin.runReport("daily", { nowMs: SUN_0900_BJ, dryRun: true });
  assert.match(r.text, /guog/);
  assert.doesNotMatch(r.text, /排除/);
  const query = server.calls.find((c) => c[0] === "public:queryMetrics");
  assert.deepEqual(query[1].entity_ids, ["a", "b", "c"]);
});

test("tick：北京时间到点才发，周一带周报", async () => {
  plugin._resetSent();
  plugin._resetDaily();
  const server = mockServer({});
  plugin._setServer(server);

  // 北京时间 08:00，未到 9 点
  assert.deepEqual(await plugin.tick(Date.UTC(2026, 11, 28, 0, 0, 0)), []);
  // 周一 09:00：日报 + 周报
  const results = await plugin.tick(MON_0900_BJ);
  assert.equal(results.length, 2);
  // mock 采样不在周一周期内：全零按防丢规则延迟，不发空报告
  assert.ok(results.every((r) => r.deferred));
  const again = await plugin.tick(MON_0900_BJ + 3600000);
  assert.ok(again.every((r) => r.deferred));
});

test("system 失败回退 Telegram 直发（mock fetch）", async () => {
  plugin._resetSent();
  plugin._resetDaily();
  const server = mockServer({
    channel: "system", fallbackToTelegram: true,
    telegramBotToken: "TESTTOKEN", telegramChatId: "123",
  });
  const origCall = server.call.bind(server);
  server.call = async (method, params) => {
    if (method === "admin:sendNotification") throw new Error("channel down");
    return origCall(method, params);
  };
  plugin._setServer(server);
  const fetched = [];
  global.fetch = async (url, opts) => { fetched.push([url, opts]); return { ok: true, status: 200 }; };
  try {
    const r = await plugin.runReport("daily", { nowMs: SUN_0900_BJ });
    assert.equal(r.via, "telegram-fallback");
    assert.match(fetched[0][0], /api\.telegram\.org\/botTESTTOKEN\/sendMessage/);
    assert.equal(JSON.parse(fetched[0][1].body).chat_id, "123");
    // 回退直发也要拼表头（没有面板脚本拼）
    const sentText = JSON.parse(fetched[0][1].body).text;
    assert.ok(sentText.startsWith("📊 服务器日报 | Komari 通知\n\n📡 状态：日报\n⏰ 时间：2026-12-27 09:00:00\n\n💬 详细信息：\n📊 流量日报"), sentText.slice(0, 120));
  } finally {
    delete global.fetch;
  }
});

test("load 注册每分钟 cron 与手动 RPC", () => {
  const server = mockServer({});
  plugin._setServer(server);
  plugin.load();
  assert.deepEqual(server.calls[0], ["cron", "* * * * *"]);
  assert.deepEqual(server.calls[1], ["rpc", "plugin:trafficReportReset"]);
  assert.deepEqual(server.calls[2], ["rpc", "plugin:trafficReportGetExclusions"]);
  assert.deepEqual(server.calls[3], ["rpc", "plugin:trafficReportSetExclusions"]);
  assert.deepEqual(server.calls[4], ["rpc", "plugin:trafficReportNow"]);
});

// UTC 某日 00:00 的 epoch ms（累积按 UTC 日存）
const utcDay = (y, m, d) => Date.UTC(y, m - 1, d);
const savedNode = (uuid, name, group, upGB, downGB) => ({
  uuid, name, group, up: upGB * GB, down: downGB * GB,
  total: (upGB + downGB) * GB, samples: 288, complete: true,
});

test("日报计算时存入累积 daily 数据", async () => {
  plugin._resetSent();
  plugin._resetDaily();
  plugin._resetExclusions(); plugin.setExclusions({groups:["game"],uuids:[]}); plugin._setServer(mockServer({}));
  await plugin.runReport("daily", { nowMs: SUN_0900_BJ });
  const daily = plugin._getDaily();
  // 昨天 = UTC 2026-12-26
  assert.ok(daily["2026-12-26"], JSON.stringify(Object.keys(daily)));
  assert.equal(daily["2026-12-26"].nodes.b.up, 1 * GB);
  assert.equal(daily["2026-12-26"].nodes.b.down, 2 * GB);
  assert.equal(daily["2026-12-26"].nodes.b.complete, true);
  assert.equal(daily["2026-12-26"].nodes.a, undefined); // game 不查不存
});

test("周报本周完整日用累积求和，今天实时查合并", async () => {
  plugin._resetSent();
  plugin._resetDaily();
  const server = mockServer({});
  plugin._resetExclusions(); plugin.setExclusions({groups:["game"],uuids:[]}); plugin._setServer(server);
  // 本周 UTC 12-21 ~ 12-26 完整日存好（今天 UTC 12-27 实时查，mock 无今日增量）：node-b 每天 ↑1 ↓2，另混入 game 记录
  const daily = {};
  for (let d = 21; d <= 26; d += 1) {
    daily["2026-12-" + d] = {
      startMs: utcDay(2026, 12, d),
      nodes: {
        b: savedNode("b", "node-b", "aws", 1, 2),
        c: savedNode("c", "node-c", "aws", 0.5, 0.5),
        a: savedNode("a", "game-godhost-guog", "game", 100, 100),
      },
    };
  }
  plugin._setDaily(daily);
  const r = await plugin.runReport("weekly", { nowMs: SUN_0900_BJ });
  assert.equal(r.sent, true);
  assert.match(r.text, /node-b \[aws\]：↑ 6\.00 GB ↓ 12\.00 GB = 18\.00 GB/);
  assert.match(r.text, /node-c \[aws\]：↑ 3\.00 GB ↓ 3\.00 GB = 6\.00 GB/);
  assert.doesNotMatch(r.text, /guog/); // 累积里的 game 按当前配置排除
  assert.doesNotMatch(r.text, /缺失/);
  assert.equal(server.calls.filter((c) => c[0] === "public:queryMetrics").length, 1); // 只查今天未完日
  assert.equal(server.calls.find((c) => c[0] === "admin:sendNotification")[1].event.event, "WReport");
  assert.equal(plugin._getDaily()["2026-12-27"], undefined); // 今天半天不存入累积
});

test("月报 event 为 MReport，适配现有 TG 模板", async () => {
  plugin._resetSent(); plugin._resetDaily(); plugin._resetState(); plugin._resetExclusions();
  const server = mockServer({});
  plugin._setServer(server);
  const r = await plugin.runReport("monthly", { nowMs: SUN_0900_BJ, force: true });
  assert.equal(r.sent, true);
  assert.equal(server.calls.find((c) => c[0] === "admin:sendNotification")[1].event.event, "MReport");
});

test("周报缺失日期逐日查指标补并存入累积，报告不列缺失日期", async () => {
  plugin._resetSent();
  plugin._resetDaily();
  const server = mockServer({});
  plugin._setServer(server);
  // 只存了 12-26 一天（mock 指标也只有这一天有数据）
  plugin._setDaily({
    "2026-12-26": {
      startMs: utcDay(2026, 12, 26),
      nodes: { b: savedNode("b", "node-b", "aws", 1, 2), c: savedNode("c", "node-c", "aws", 1, 2) },
    },
  });
  const r = await plugin.runReport("weekly", { nowMs: SUN_0900_BJ, dryRun: true });
  // 缺 5 个完整日逐日补查 + 今天实时查 1 次
  const queries = server.calls.filter((c) => c[0] === "public:queryMetrics");
  assert.equal(queries.length, 6);
  // 补查结果存入累积（哪怕无数据也留记录，标注不完整）；今天不存
  const daily = plugin._getDaily();
  for (const d of [21, 22, 23, 24, 25]) assert.ok(daily["2026-12-" + d], "missing 12-" + d);
  assert.equal(daily["2026-12-27"], undefined);
  // 有数据的 12-26 计入，缺失日期不在报告里列出
  assert.match(r.text, /node-b \[aws\]：↑ 1\.00 GB ↓ 2\.00 GB/);
  assert.doesNotMatch(r.text, /缺失/);
});

test("tick 在发送时间前也补齐最近日数据（日报禁用时同样）", async () => {
  plugin._resetSent();
  plugin._resetDaily();
  const server = mockServer({ dailyEnabled: false, weeklyEnabled: true });
  plugin._setServer(server);
  // 周一北京时间 08:00，未到发送时间：不发，但应把昨天等最近 4 天攒进累积
  const results = await plugin.tick(Date.UTC(2026, 11, 28, 0, 0, 0));
  assert.deepEqual(results, []);
  assert.equal(server.calls.filter((c) => c[0] === "admin:sendNotification").length, 0);
  const daily = plugin._getDaily();
  assert.ok(daily["2026-12-27"]); // 昨天
  assert.ok(daily["2026-12-26"]);
  assert.equal(daily["2026-12-26"].nodes.b.up, 1 * GB);
});

test("累积清理 70 天前旧数据", () => {
  plugin._resetDaily();
  plugin._setDaily({
    "2026-09-01": { startMs: utcDay(2026, 9, 1), nodes: {} },
    "2026-12-25": { startMs: utcDay(2026, 12, 25), nodes: {} },
  });
  plugin.storeDay(utcDay(2026, 12, 26), [], SUN_0900_BJ);
  const daily = plugin._getDaily();
  assert.equal(daily["2026-09-01"], undefined);
  assert.ok(daily["2026-12-25"]);
  assert.ok(daily["2026-12-26"]);
});

test("流量清零：只清累积保留防重，旧日期不回补", async () => {
  plugin._resetSent();
  plugin._resetDaily();
  plugin._resetState();
  const server = mockServer({});
  plugin._setServer(server);
  await plugin.runReport("daily", { nowMs: SUN_0900_BJ }); // 存入 12-26 并写防重
  assert.ok(plugin._getDaily()["2026-12-26"]);
  assert.equal(Object.keys(plugin._getSent()).length, 1);

  // 北京时间 12-27 清零
  const r = plugin.resetAccumulated(SUN_0900_BJ);
  assert.equal(r.reset, true);
  assert.equal(r.clearedDays, 1);
  assert.equal(r.cutoff, "2026-12-27");
  assert.equal(plugin.resetAtMs(), SUN_0900_BJ); // 记住精确清零时刻，不只是当天
  assert.equal(r.resetAtBeijing, "2026-12-27 09:00");
  assert.deepEqual(plugin._getDaily(), {});
  assert.equal(Object.keys(plugin._getSent()).length, 1); // 防重保留

  // 清零前日期不再存入累积；清零当天起可存
  plugin.storeDay(utcDay(2026, 12, 26), [], SUN_0900_BJ);
  assert.equal(plugin._getDaily()["2026-12-26"], undefined);
  plugin.storeDay(utcDay(2026, 12, 27), [], SUN_0900_BJ);
  assert.ok(plugin._getDaily()["2026-12-27"]);

  // tick 不回补清零前最近 4 天
  plugin._resetDaily();
  await plugin.tick(Date.UTC(2026, 11, 28, 0, 0, 0)); // 周一 08:00 BJ
  assert.equal(plugin._getDaily()["2026-12-26"], undefined);
  assert.ok(plugin._getDaily()["2026-12-27"]); // 清零当天之后正常攒
  plugin._resetState();
  plugin._resetDaily();
});

test("清零双开关：两个都开才清，只开一个不清，关掉重新待命", () => {
  plugin._resetDaily();
  plugin._resetState();
  plugin._setDaily({ "2026-12-26": { startMs: utcDay(2026, 12, 26), nodes: {} } });
  const both = { resetAccumulated: true, resetConfirm: true };
  const onlyFirst = { resetAccumulated: true, resetConfirm: false };
  const onlySecond = { resetAccumulated: false, resetConfirm: true };
  const off = { resetAccumulated: false, resetConfirm: false };
  // 二次确认：只开任一个都不清
  assert.equal(plugin.maybeResetFromConfig(onlyFirst, SUN_0900_BJ), null);
  assert.ok(plugin._getDaily()["2026-12-26"]);
  assert.equal(plugin.maybeResetFromConfig(onlySecond, SUN_0900_BJ), null);
  assert.ok(plugin._getDaily()["2026-12-26"]);
  // 两个都开才清
  assert.ok(plugin.maybeResetFromConfig(both, SUN_0900_BJ));
  assert.deepEqual(plugin._getDaily(), {});
  plugin._setDaily({ "2026-12-27": { startMs: utcDay(2026, 12, 27), nodes: {} } });
  assert.equal(plugin.maybeResetFromConfig(both, SUN_0900_BJ), null); // 一直开着不重复清
  assert.ok(plugin._getDaily()["2026-12-27"]);
  assert.equal(plugin.maybeResetFromConfig(onlyFirst, SUN_0900_BJ), null); // 关掉任一解除待命
  assert.ok(plugin.maybeResetFromConfig(both, SUN_0900_BJ)); // 再都打开再次清零
  assert.deepEqual(plugin._getDaily(), {});
  assert.equal(plugin.maybeResetFromConfig(off, SUN_0900_BJ), null);
  plugin._resetState();
});

test("本周内清零：周报从清零时刻起算，清零前不回补不标缺失，清零后当前为 0", async () => {
  plugin._resetSent();
  plugin._resetDaily();
  plugin._resetState();
  const server = mockServer({});
  plugin._setServer(server);
  plugin.resetAccumulated(SUN_0900_BJ); // 本周日 UTC 12-27 01:00（北京时间 09:00）清零
  const r = await plugin.runReport("weekly", { nowMs: SUN_0900_BJ, dryRun: true });
  // 清零时刻即当前：连指标都不用查，更不补查清零前完整日
  assert.equal(server.calls.filter((c) => c[0] === "public:queryMetrics").length, 0);
  assert.match(r.text, /流量周报 2026-12-27 01:00 ~ 2026-12-27 01:00（UTC）/);
  assert.match(r.text, /总计 ↑ 0\.00 B ↓ 0\.00 B = 0\.00 B/);
  assert.doesNotMatch(r.text, /缺失/);
  assert.doesNotMatch(r.text, /2026-12-21/);
  // 月报同理：本月内清零从清零时刻起算
  const m = await plugin.runReport("monthly", { nowMs: SUN_0900_BJ, dryRun: true });
  assert.match(m.text, /流量月报 2026-12-27 01:00 ~ 2026-12-27 01:00（UTC）/);
  assert.match(m.text, /总计 ↑ 0\.00 B/);
  plugin._resetState();
  plugin._resetDaily();
});

// 自定义指标 mock：单节点 b，up/down 同一串累计值（GB）
function counterServer(pointsGB) {
  return {
    calls: [],
    async getConfig() { return {}; },
    cron() {}, registerRPC() {},
    async call(method, params) {
      this.calls.push([method, params]);
      if (method === "common:getNodes") return { b: { uuid: "b", name: "node-b", group: "aws" } };
      if (method === "public:queryMetrics") {
        const points = pointsGB.map(([ms, gb]) => pt(new Date(ms).toISOString(), gb * GB));
        return { series: params.entity_ids.flatMap((id) => [
          { entity_id: id, metric_key: "net.total.up", points },
          { entity_id: id, metric_key: "net.total.down", points },
        ]) };
      }
      if (method === "admin:sendNotification") return { ok: true };
      throw new Error("unexpected " + method);
    },
  };
}
const utcTime = (y, m, d, h, min) => Date.UTC(y, m - 1, d, h, min || 0);

test("清零当天清零前的流量不算进周报/月报，只算清零时刻之后", async () => {
  plugin._resetSent(); plugin._resetDaily(); plugin._resetState(); plugin._resetExclusions();
  // UTC 12-27 00:00 累计 10GB，08:00 涨到 11（清零前），09:00 清零，10:00 涨到 11.5（清零后）
  plugin._setServer(counterServer([
    [utcTime(2026, 12, 27, 0), 10], [utcTime(2026, 12, 27, 8), 11], [utcTime(2026, 12, 27, 10), 11.5],
  ]));
  plugin.resetAccumulated(utcTime(2026, 12, 27, 9));
  const now = utcTime(2026, 12, 27, 11);
  const w = await plugin.runReport("weekly", { nowMs: now, dryRun: true });
  assert.match(w.text, /node-b \[aws\]：↑ 512\.00 MB ↓ 512\.00 MB = 1\.00 GB/); // 不是含清零前的 1.50
  const m = await plugin.runReport("monthly", { nowMs: now, dryRun: true });
  assert.match(m.text, /node-b \[aws\]：↑ 512\.00 MB ↓ 512\.00 MB = 1\.00 GB/);
  plugin._resetState(); plugin._resetDaily();
});

test("清零当天过后累积只存清零后那一段，次日周报不把清零前加回来", async () => {
  plugin._resetSent(); plugin._resetDaily(); plugin._resetState(); plugin._resetExclusions();
  // UTC 12-26：11:00=11（清零前），12:00 清零，13:00=11.25；12-27 00:30=11.5
  plugin._setServer(counterServer([
    [utcTime(2026, 12, 25, 23), 10], [utcTime(2026, 12, 26, 11), 11],
    [utcTime(2026, 12, 26, 13), 11.25], [utcTime(2026, 12, 27, 0, 30), 11.5],
  ]));
  const resetAt = utcTime(2026, 12, 26, 12);
  plugin.resetAccumulated(resetAt);
  // 次日日报发昨天 UTC 整日（↑1.25），但存入累积的只有清零后那段（↑0.25）
  const d = await plugin.runReport("daily", { nowMs: SUN_0900_BJ, dryRun: true });
  assert.match(d.text, /node-b \[aws\]：↑ 1\.25 GB/);
  const stored = plugin._getDaily()["2026-12-26"];
  assert.equal(stored.partialFromMs, resetAt);
  assert.equal(stored.nodes.b.up, 0.25 * GB);
  // 周报：清零后那段 0.25 + 今天 0.25 = 0.50，清零前的 1GB 不回来
  const w = await plugin.runReport("weekly", { nowMs: SUN_0900_BJ, dryRun: true });
  assert.match(w.text, /流量周报 2026-12-26 12:00 ~ .*（UTC）/);
  assert.match(w.text, /node-b \[aws\]：↑ 512\.00 MB ↓ 512\.00 MB = 1\.00 GB/);
  assert.doesNotMatch(w.text, /2026-12-21/);
  plugin._resetState(); plugin._resetDaily();
});

test("勾选排除按 uuid（重名只排除勾的那台）+ 勾选分组", () => {
  const nodes = [
    { uuid: "u1", name: "same", group: "aws" },
    { uuid: "u2", name: "same", group: "aws" },
    { uuid: "u3", name: "node-c", group: "game" },
    { uuid: "u4", name: "node-d", group: "aws" },
  ];
  plugin._resetExclusions();
  const saved = plugin.setExclusions({ uuids: ["u1", "u1"], groups: ["game"] });
  assert.deepEqual(saved.uuids, ["u1"]);
  assert.deepEqual(plugin.getExclusions(), { uuids: ["u1"], groups: ["game"] });
  const { included, skipped } = plugin.filterNodes(nodes, {
    excludeUuids: plugin.getExclusions().uuids,
    excludeGroupsChecked: plugin.getExclusions().groups,
  });
  assert.deepEqual(included.map((n) => n.uuid), ["u2", "u4"]);
  assert.deepEqual(skipped.map((n) => n.uuid), ["u1", "u3"]);
  // 旧文本配置已失效：传了也不排除
  const legacy = plugin.filterNodes(nodes, {
    excludeGroups: "game", excludeNodes: "node-d", excludeUuids: [], excludeGroupsChecked: [],
  });
  assert.equal(legacy.included.length, 4);
  plugin._resetExclusions();
});

test("tick：日报/周报独立时间，旧整点迁移", async () => {
  plugin._resetSent(); plugin._resetDaily(); plugin._resetExclusions();
  // 旧 dailyHour=8/weeklyHour=10 迁移为 08:00/10:00：周一 09:00 只发日报，10:00 发周报
  let server = mockServer({ dailyHour: 8, weeklyHour: 10, monthlyHour: 9 });
  plugin._setServer(server);
  let results = await plugin.tick(MON_0900_BJ);
  assert.equal(results.length, 1);
  assert.match(results[0].marker, /daily/);
  results = await plugin.tick(MON_0900_BJ + 3600000);
  assert.equal(results.length, 2);
  assert.ok(results.some((r) => /weekly/.test(r.marker) && r.deferred));
  // 更早的统一 sendHour=8 迁移到三项：08:00 即发日报+周报
  plugin._resetSent(); plugin._resetDaily();
  server = mockServer({ sendHour: 8 });
  plugin._setServer(server);
  results = await plugin.tick(Date.UTC(2026, 11, 28, 0, 0, 0)); // 周一 08:00 BJ
  assert.equal(results.length, 2);
  assert.ok(results.every((r) => r.deferred)); // mock 全零延迟
});

test("发送时间精确到分：日报 HH:MM、周报星期几、月报几号", async () => {
  assert.equal(plugin.timeToMinutes("09:05"), 545);
  assert.equal(plugin.timeToMinutes("9:5"), 545);
  assert.equal(plugin.timeToMinutes(8), 480);
  assert.equal(plugin.timeToMinutes("乱填"), 540);
  assert.equal(plugin.weekdayOf("周三"), 3);
  assert.equal(plugin.weekdayOf("周日"), 7);
  assert.equal(plugin.weekdayOf(""), 1);

  // 日报 09:05：09:04 不发，09:05 发
  plugin._resetSent(); plugin._resetDaily(); plugin._resetExclusions();
  plugin._setServer(mockServer({ dailyTime: "09:05", weeklyEnabled: false }));
  assert.deepEqual(await plugin.tick(MON_0900_BJ + 4 * 60000), []);
  let results = await plugin.tick(MON_0900_BJ + 5 * 60000);
  assert.equal(results.length, 1);
  assert.ok(results[0].deferred); // 到点触发（mock 全零延迟发送）

  // 周报周三 10:30：周一/周三 10:29 不发，周三 10:30 发本周
  plugin._resetSent(); plugin._resetDaily();
  plugin._setServer(mockServer({ dailyEnabled: false, weeklyDay: "周三", weeklyTime: "10:30" }));
  assert.deepEqual(await plugin.tick(MON_0900_BJ), []);
  const wed1029 = Date.UTC(2026, 11, 30, 2, 29, 0); // 周三 10:29 BJ
  assert.deepEqual(await plugin.tick(wed1029), []);
  results = await plugin.tick(wed1029 + 60000);
  assert.equal(results.length, 1);
  assert.match(results[0].marker, /weekly/);
  assert.ok(results[0].deferred); // 到点触发（mock 全零延迟发送）
  results = await plugin.tick(wed1029 + 24 * 3600000);
  assert.ok(results.every((r) => r.deferred));

  // 月报 5 号 08:15：1 月 4 号不发，5 号 08:14 不发，08:15 发上月
  plugin._resetSent(); plugin._resetDaily();
  plugin._setServer(mockServer({
    dailyEnabled: false, weeklyEnabled: false,
    monthlyEnabled: true, monthlyDay: 5, monthlyTime: "08:15",
  }));
  assert.deepEqual(await plugin.tick(Date.UTC(2027, 0, 4, 1, 0, 0)), []); // 1-04 09:00 BJ
  assert.deepEqual(await plugin.tick(Date.UTC(2027, 0, 5, 0, 14, 0)), []); // 1-05 08:14 BJ
  results = await plugin.tick(Date.UTC(2027, 0, 5, 0, 15, 0)); // 1-05 08:15 BJ
  assert.equal(results.length, 1);
  assert.match(results[0].marker, /monthly/);
  assert.ok(results[0].deferred); // 到点触发（mock 全零延迟发送）

  // 月报 31 号遇到 2 月（28 天）：2-27 不发，2-28 09:00 按月末发
  plugin._resetSent(); plugin._resetDaily();
  plugin._setServer(mockServer({
    dailyEnabled: false, weeklyEnabled: false,
    monthlyEnabled: true, monthlyDay: 31, monthlyTime: "09:00",
  }));
  assert.deepEqual(await plugin.tick(Date.UTC(2027, 1, 27, 1, 0, 0)), []); // 2-27 09:00 BJ
  results = await plugin.tick(Date.UTC(2027, 1, 28, 1, 0, 0)); // 2-28 09:00 BJ
  assert.equal(results.length, 1);
  assert.ok(results[0].deferred); // 到点触发（mock 全零延迟发送）
});

test("手动发送 force 不写 sent 标记，定时照常发", async () => {
  plugin._resetSent(); plugin._resetDaily(); plugin._resetExclusions();
  const server = mockServer({});
  plugin._setServer(server);
  const m = await plugin.runReport("daily", { nowMs: SUN_0900_BJ, force: true });
  assert.equal(m.sent, true);
  const r = await plugin.runReport("daily", { nowMs: SUN_0900_BJ });
  assert.equal(r.sent, true);
  const r2 = await plugin.runReport("daily", { nowMs: SUN_0900_BJ });
  assert.equal(r2.skipped, true);
});

test("TG 报告清零时间行：只在清零时刻落在报告范围内显示", async () => {
  plugin._resetSent(); plugin._resetDaily(); plugin._resetState(); plugin._resetExclusions();
  plugin._setServer(mockServer({}));
  for (const kind of ["daily", "weekly", "monthly"]) {
    const r = await plugin.runReport(kind, { nowMs: SUN_0900_BJ, dryRun: true });
    assert.doesNotMatch(r.text, /清零时间/);
  }
  // UTC 2026-12-27 01:00 清零：日报范围是昨天（12-26）不含清零时刻，不显示；
  // 周报（本周）/月报（本月）范围内含清零时刻，显示
  plugin.resetAccumulated(SUN_0900_BJ);
  const daily = await plugin.runReport("daily", { nowMs: SUN_0900_BJ, dryRun: true });
  assert.doesNotMatch(daily.text, /清零时间/);
  for (const kind of ["weekly", "monthly"]) {
    // 周/月报范围终点是当前时刻，清零后 1 小时发，清零时刻落在范围内
    const r = await plugin.runReport(kind, { nowMs: SUN_0900_BJ + 60 * 60 * 1000, dryRun: true });
    assert.match(r.text, /清零时间：2026-12-27 01:00（UTC）/);
  }
  plugin._resetState(); plugin._resetDaily();
});

test("清零时间行范围判定：半开区间，起点在内、终点不在内", () => {
  const stats = [{ uuid: "a", name: "node-a", group: "g", up: GB, down: GB, total: 2 * GB, samples: 5 }];
  // 日报 2027-01-01，清零 2026-12-26 在范围前：不显示（用户实报的例子）
  const dailyRange = { startMs: Date.UTC(2027, 0, 1), endMs: Date.UTC(2027, 0, 2) };
  assert.doesNotMatch(plugin.buildReport("daily", dailyRange, stats, 0, null, Date.UTC(2026, 11, 26, 15, 20)), /清零时间/);
  // 清零在昨天内：显示
  assert.match(plugin.buildReport("daily", dailyRange, stats, 0, null, Date.UTC(2027, 0, 1, 12)), /清零时间：2027-01-01 12:00（UTC）/);
  // 边界：恰在起点显示，恰在终点不显示
  assert.match(plugin.buildReport("daily", dailyRange, stats, 0, null, dailyRange.startMs), /清零时间/);
  assert.doesNotMatch(plugin.buildReport("daily", dailyRange, stats, 0, null, dailyRange.endMs), /清零时间/);
  // 周报本周内显示、上周不显示；月报本月内显示、上月不显示
  const weekRange = { startMs: Date.UTC(2026, 11, 28), endMs: Date.UTC(2027, 0, 2) };
  assert.match(plugin.buildReport("weekly", weekRange, stats, 0, null, Date.UTC(2026, 11, 30)), /清零时间/);
  assert.doesNotMatch(plugin.buildReport("weekly", weekRange, stats, 0, null, Date.UTC(2026, 11, 26, 15, 20)), /清零时间/);
  const monthRange = { startMs: Date.UTC(2027, 0, 1), endMs: Date.UTC(2027, 0, 2) };
  assert.match(plugin.buildReport("monthly", monthRange, stats, 0, null, Date.UTC(2027, 0, 1, 6)), /清零时间/);
  assert.doesNotMatch(plugin.buildReport("monthly", monthRange, stats, 0, null, Date.UTC(2026, 11, 26, 15, 20)), /清零时间/);
});

test("直发 TG 拼表头：周报/月报状态对应，system 不拼", async () => {
  // 表头函数本身
  assert.equal(
    plugin.telegramHeader("weekly", SUN_0900_BJ),
    "📊 服务器周报 | Komari 通知\n\n📡 状态：周报\n⏰ 时间：2026-12-27 09:00:00\n\n💬 详细信息：\n",
  );
  assert.match(plugin.telegramHeader("monthly", SUN_0900_BJ), /服务器月报 \| Komari 通知\n\n📡 状态：月报/);

  // channel=telegram 直发周报：fetch 到的文本带表头，后接流量周报正文
  plugin._resetSent(); plugin._resetDaily(); plugin._resetState(); plugin._resetExclusions();
  plugin._setServer(mockServer({
    channel: "telegram", telegramBotToken: "TESTTOKEN", telegramChatId: "123",
  }));
  const fetched = [];
  global.fetch = async (url, opts) => { fetched.push([url, opts]); return { ok: true, status: 200 }; };
  try {
    const r = await plugin.runReport("weekly", { nowMs: SUN_0900_BJ, force: true });
    assert.equal(r.via, "telegram");
    const sentText = JSON.parse(fetched[0][1].body).text;
    assert.ok(sentText.startsWith("📊 服务器周报 | Komari 通知\n\n📡 状态：周报\n⏰ 时间：2026-12-27 09:00:00\n\n💬 详细信息：\n📊 流量周报"), sentText.slice(0, 120));
    assert.doesNotMatch(r.text, /服务器周报/); // 报告正文本身不带表头，只在直发时拼
  } finally {
    delete global.fetch;
  }
});

test("旧版北京时间日累积与 UTC 日对不上：当缺失补查覆盖，不直接计入", async () => {
  plugin._resetSent(); plugin._resetDaily(); plugin._resetState(); plugin._resetExclusions();
  const server = mockServer({});
  plugin._setServer(server);
  // 旧版存的 12-26 是北京时间日（startMs=UTC 12-25 16:00），数值故意写大
  plugin._setDaily({
    "2026-12-26": {
      startMs: Date.UTC(2026, 11, 25, 16, 0, 0),
      nodes: { b: savedNode("b", "node-b", "aws", 100, 100) },
    },
  });
  const r = await plugin.runReport("weekly", { nowMs: SUN_0900_BJ, dryRun: true });
  assert.match(r.text, /流量周报 2026-12-21 00:00 ~ 2026-12-27 01:00（UTC）/);
  assert.match(r.text, /node-b \[aws\]：↑ 1\.00 GB ↓ 2\.00 GB/); // 按 UTC 日实查，不是旧累积的 100GB
  const stored = plugin._getDaily()["2026-12-26"];
  assert.equal(stored.startMs, Date.UTC(2026, 11, 26, 0, 0, 0)); // 覆盖为 UTC 日
  assert.equal(stored.nodes.b.up, 1 * GB);
});

test("升级过渡防重：本周期已按旧北京时间口径发过，换 UTC 口径不重复发", async () => {
  plugin._resetSent(); plugin._resetDaily(); plugin._resetState(); plugin._resetExclusions();
  const server = mockServer({});
  plugin._setServer(server);
  // 旧日报标记：昨天北京时间日起始 = UTC 12-25 16:00
  plugin._getSent()["daily:" + Date.UTC(2026, 11, 25, 16, 0, 0)] = new Date(SUN_0900_BJ).toISOString();
  const r = await plugin.runReport("daily", { nowMs: SUN_0900_BJ });
  assert.equal(r.skipped, true);
  assert.equal(server.calls.filter((c) => c[0] === "admin:sendNotification").length, 0);
  plugin._resetSent();
});

test("详细行带序号+分组：日报/周报/月报统一，带圈序号按流量从大到小从①开始，空分组不加括号", () => {
  const range = { startMs: Date.UTC(2026, 11, 26), endMs: Date.UTC(2026, 11, 27) };
  const stats = [
    { uuid: "x", name: "小叮当-日本东京🐢-arm", group: "dan", up: GB, down: 2 * GB, total: 3 * GB, samples: 5 },
    { uuid: "y", name: "无分组节点", group: "", up: GB, down: GB, total: 2 * GB, samples: 5 },
    { uuid: "z", name: "空格分组节点", group: "  ", up: 0, down: 0, total: 0, samples: 0 },
  ];
  for (const kind of ["daily", "weekly", "monthly"]) {
    const text = plugin.buildReport(kind, range, stats, 0, [], null);
    assert.match(text, /① 小叮当-日本东京🐢-arm \[dan\]：↑ 1\.00 GB ↓ 2\.00 GB = 3\.00 GB/);
    assert.match(text, /② 无分组节点：↑ 1\.00 GB/);
    assert.match(text, /③ 空格分组节点：/);
    assert.doesNotMatch(text, /\[\s*\]/); // 不出现空括号
    // 带圈序号边界：20=⑳、21=㉑、35=㉟、36=㊱、50=㊿、51 回退普通数字
    assert.equal(plugin.circledNumber(20), "⑳");
    assert.equal(plugin.circledNumber(21), "㉑");
    assert.equal(plugin.circledNumber(35), "㉟");
    assert.equal(plugin.circledNumber(36), "㊱");
    assert.equal(plugin.circledNumber(50), "㊿");
    assert.equal(plugin.circledNumber(51), "51.");
  }
});

test("详细行显示分组开关：开/缺省带 [分组]，关只显示节点名（三报统一）", () => {
  const range = { startMs: Date.UTC(2026, 11, 26), endMs: Date.UTC(2026, 11, 27) };
  const stats = [
    { uuid: "x", name: "小叮当-日本东京🐢-arm", group: "dan", up: GB, down: 2 * GB, total: 3 * GB, samples: 5 },
  ];
  assert.equal(plugin.DEFAULTS.showGroupInDetail, true); // 默认开
  for (const kind of ["daily", "weekly", "monthly"]) {
    // 开
    assert.match(
      plugin.buildReport(kind, range, stats, 0, [], null, true),
      /① 小叮当-日本东京🐢-arm \[dan\]：↑ 1\.00 GB ↓ 2\.00 GB = 3\.00 GB/,
    );
    // 缺省（老配置无此字段，未传）按开
    assert.match(
      plugin.buildReport(kind, range, stats, 0, [], null),
      /① 小叮当-日本东京🐢-arm \[dan\]：/,
    );
    assert.match(
      plugin.buildReport(kind, range, stats, 0, [], null, undefined),
      /① 小叮当-日本东京🐢-arm \[dan\]：/,
    );
    // 关：只显示节点名，序号保留
    const off = plugin.buildReport(kind, range, stats, 0, [], null, false);
    assert.match(off, /① 小叮当-日本东京🐢-arm：↑ 1\.00 GB ↓ 2\.00 GB = 3\.00 GB/);
    assert.doesNotMatch(off, /\[dan\]/);
  }
});

test("周/月聚合分组以最新节点列表为准，已删除节点用累积里存的分组", () => {
  const dayStart = plugin.utcDayStartMs(SUN_0900_BJ) - 24 * 3600 * 1000;
  // 当前列表里 b 已从 aws 改到 dan；gone 已不在当前列表
  const included = [{ uuid: "b", name: "node-b", group: "dan" }];
  const all = {
    [plugin.dateKey(dayStart)]: {
      startMs: dayStart,
      nodes: {
        b: savedNode("b", "node-b", "aws", 1, 2),
        gone: savedNode("gone", "gone-node", "oracle", 1, 1),
      },
    },
  };
  const { stats } = plugin.aggregateStoredDays(
    all, { startMs: dayStart, endMs: dayStart + 24 * 3600 * 1000 }, included, {},
  );
  const text = plugin.buildReport("weekly", { startMs: dayStart, endMs: dayStart + 24 * 3600 * 1000 }, stats, 0, [], null);
  assert.match(text, /① node-b \[dan\]：/);
  assert.match(text, /② gone-node \[oracle\]：/);
});

test("插件页适配深色主题（双套变量+跟随面板信号，背景不透明）", () => {
  const fs = require("node:fs");
  const html = fs.readFileSync(require("node:path").join(__dirname, "../pages/admin.html"), "utf8");
  assert.match(html, /:root\[data-theme="dark"\]/);
  assert.match(html, /@media \(prefers-color-scheme:dark\)/);
  assert.match(html, /background:var\(--bg\)/);
  assert.doesNotMatch(html, /background:transparent/);
  assert.match(html, /window\.parent\.document/);
  assert.match(html, /button\.danger\{background:#dc2626/);
  assert.match(html, /v0\.4.14/);
});

test("插件页主题跟随：面板浅色不被 appearance_default/系统深色误导", () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const html = fs.readFileSync(require("node:path").join(__dirname, "../pages/admin.html"), "utf8");
  assert.match(html, /v0\.4.14/);
  const script = html.match(/<script>\n\/\* 跟随面板深\/浅[\s\S]*?<\/script>/)[0]
    .replace(/^<script>|<\/script>$/g, "");

  // 模拟父页面：html 深色才有 dark 类，Radix 根节点带 light/dark 类，
  // body 背景 oklch 格式（面板实际形态）
  function run({ appearance, appearanceDefault, systemDark, htmlDark, radixClass, bodyBg }) {
    const store = {};
    if (appearance != null) store.appearance = appearance;
    if (appearanceDefault != null) store.appearance_default = appearanceDefault;
    const mkEl = (classes = [], attrs = {}) => ({
      classList: { contains: (c) => classes.includes(c) },
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      parentElement: null,
    });
    const themeRoot = radixClass ? mkEl(["radix-themes", radixClass]) : null;
    const parentDoc = {
      documentElement: mkEl(htmlDark ? ["dark"] : []),
      body: mkEl([]),
      querySelector: () => themeRoot,
    };
    let applied = null;
    const sandbox = {
      localStorage: { getItem: (k) => (k in store ? store[k] : null) },
      document: { documentElement: { setAttribute: (k, v) => { if (k === "data-theme") applied = v; } } },
      setInterval: () => 0,
      MutationObserver: class { observe() {} },
    };
    sandbox.window = {
      parent: { document: parentDoc, getComputedStyle: () => ({ backgroundColor: bodyBg || "oklch(1 0 0)" }) },
      frameElement: null,
      matchMedia: () => ({ matches: !!systemDark, addEventListener: () => {} }),
      addEventListener: () => {},
      MutationObserver: sandbox.MutationObserver,
    };
    vm.runInNewContext(script, sandbox);
    return applied;
  }

  // 实测故障复现：面板切浅色（appearance=light、html 无 dark、Radix light、
  // body oklch 白），系统深色 + appearance_default=dark 也不许误判深色
  assert.equal(run({ appearance: "light", appearanceDefault: '"dark"', systemDark: true, radixClass: "light" }), "light");
  assert.equal(run({ appearance: '"light"', systemDark: true, radixClass: "light" }), "light");
  // 面板深色
  assert.equal(run({ appearance: "dark", systemDark: false, htmlDark: true, radixClass: "dark", bodyBg: "oklch(0.145 0 0)" }), "dark");
  // 面板跟随系统
  assert.equal(run({ appearance: "system", systemDark: true, htmlDark: true, radixClass: "dark" }), "dark");
  assert.equal(run({ appearance: '"system"', systemDark: false, radixClass: "light" }), "light");
  // 无 appearance 键：Radix 标记 / oklch 背景明度兜底
  assert.equal(run({ systemDark: true, radixClass: "light" }), "light");
  assert.equal(run({ systemDark: false, radixClass: null, bodyBg: "oklch(0.145 0 0)" }), "dark");
  assert.equal(run({ systemDark: true, radixClass: null, bodyBg: "oklch(1 0 0)" }), "light");
  // 全无信号：跟系统
  assert.equal(run({ systemDark: true, radixClass: null, bodyBg: "rgba(0, 0, 0, 0)" }), "dark");
  assert.equal(run({ systemDark: false, radixClass: null, bodyBg: "rgba(0, 0, 0, 0)" }), "light");
});

test("防丢：空结果不覆盖已有累积；部分累积逐节点取最大值", () => {
  plugin._resetDaily(); plugin._resetState();
  const day = Date.UTC(2026, 11, 28);
  plugin.storeDay(day, [{ uuid: "a", name: "a", group: "g", up: 10, down: 20, total: 30, samples: 100, complete: false }],
    day + 3600000, { partialUntilMs: day + 3600000 });
  // 指标被清后查到全零：不许冲掉
  plugin.storeDay(day, [{ uuid: "a", name: "a", group: "g", up: 0, down: 0, total: 0, samples: 0, complete: false }], day + 7200000);
  let rec = plugin._getDaily()["2026-12-28"];
  assert.equal(rec.nodes.a.total, 30);
  assert.equal(rec.partial, true);
  // 重启后部分累积只有重启后那段（更小）：取最大值不冲小
  plugin.storeDay(day, [{ uuid: "a", name: "a", group: "g", up: 1, down: 2, total: 3, samples: 10, complete: false }],
    day + 10800000, { partialUntilMs: day + 10800000 });
  rec = plugin._getDaily()["2026-12-28"];
  assert.equal(rec.nodes.a.up, 10);
  assert.equal(rec.nodes.a.down, 20);
});

test("防丢：日报指标全空时退用累积；无累积全零延迟不发不写防重", async () => {
  plugin._resetSent(); plugin._resetDaily(); plugin._resetState(); plugin._resetExclusions();
  const emptyServer = {
    async getConfig() { return {}; },
    async call(method, params) {
      if (method === "common:getNodes") return { a: { uuid: "a", name: "node-a", group: "aws" } };
      if (method === "public:queryMetrics") return { series: params.entity_ids.flatMap((id) => [
        { entity_id: id, metric_key: "net.total.up", points: [] },
        { entity_id: id, metric_key: "net.total.down", points: [] },
      ]) };
      if (method === "admin:sendNotification") return { ok: true };
      throw new Error("unexpected " + method);
    },
  };
  plugin._setServer(emptyServer);
  // 无累积：09:00 北京全零 -> 延迟，不发、不写防重
  const deferred = await plugin.runReport("daily", { nowMs: SUN_0900_BJ });
  assert.equal(deferred.deferred, true);
  assert.deepEqual(plugin._getSent(), {});
  // 有昨日部分累积：退用累积发送
  const yesterday = plugin.periodRange("daily", SUN_0900_BJ).startMs;
  plugin.storeDay(yesterday, [{ uuid: "a", name: "node-a", group: "aws", up: GB, down: 2 * GB, total: 3 * GB, samples: 200, complete: false }],
    yesterday + 3600000, { partialUntilMs: yesterday + 3600000 });
  const sent = await plugin.runReport("daily", { nowMs: SUN_0900_BJ });
  assert.equal(sent.sent, true);
  assert.ok(sent.text.includes("3.00 GB"), sent.text);
  assert.ok(!sent.text.includes("无数据"), sent.text);
});

test("三报都不带数据不完整警告行（统计保留，只是不进报告文本）", () => {
  const range = { startMs: Date.UTC(2026, 11, 21), endMs: Date.UTC(2026, 11, 28) };
  const stats = [{ uuid: "a", name: "node-a", group: "g", up: GB, down: GB, total: 2 * GB, samples: 5 }];
  // 即使传入不完整统计（新版对象/旧版日期数组），三报都不输出警告行
  for (const kind of ["daily", "weekly", "monthly"]) {
    assert.doesNotMatch(
      plugin.buildReport(kind, range, stats, 0, { days: ["2026-12-27", "2026-12-28"], nodeCount: 1 }, null),
      /数据不完整|总计可能偏低/,
    );
    assert.doesNotMatch(
      plugin.buildReport(kind, range, stats, 0, ["2026-12-28"], null),
      /数据不完整|总计可能偏低/,
    );
  }
});

test("不完整统计按台数：1 台完整 29 台不完整（含无采样），日报不带警告行", async () => {
  plugin._resetSent(); plugin._resetDaily(); plugin._resetState(); plugin._resetExclusions();
  const yesterday = plugin.periodRange("daily", SUN_0900_BJ).startMs;
  const nodes = {};
  for (let i = 0; i < 30; i++) nodes["n" + i] = { uuid: "n" + i, name: "node-" + i, group: "g" };
  const server = {
    async getConfig() { return {}; },
    async call(method, params) {
      if (method === "common:getNodes") return nodes;
      if (method === "public:queryMetrics") return { series: params.entity_ids.flatMap((id) => {
        // n0 有周期前基线（完整）；n1 无采样；其余首采样晚于开始 65 分钟（不完整）
        const points = id === "n0"
          ? [pt(new Date(yesterday - 300000).toISOString(), 10 * GB), pt(new Date(yesterday + 3600000).toISOString(), 10.1 * GB)]
          : id === "n1" ? []
          : [pt(new Date(yesterday + 3 * 3600000).toISOString(), 10 * GB), pt(new Date(yesterday + 4 * 3600000).toISOString(), 10.1 * GB)];
        return [
          { entity_id: id, metric_key: "net.total.up", points },
          { entity_id: id, metric_key: "net.total.down", points },
        ];
      }) };
      if (method === "admin:sendNotification") return { ok: true };
      throw new Error("unexpected " + method);
    },
  };
  plugin._setServer(server);
  const r = await plugin.runReport("daily", { nowMs: SUN_0900_BJ, force: true, dryRun: true });
  assert.doesNotMatch(r.text, /数据不完整|总计可能偏低/);
});

test("累积完整兜底不误报：完整累积恢复标记，部分累积不恢复", () => {
  plugin._resetDaily(); plugin._resetState();
  const day = Date.UTC(2026, 11, 26);
  const included = [{ uuid: "a", name: "node-a", group: "g" }];
  // 完整日累积 + 实时指标被清（不完整）：合并后恢复完整标记
  plugin.storeDay(day, [{ uuid: "a", name: "node-a", group: "g", up: GB, down: 2 * GB, total: 3 * GB, samples: 200, complete: true }], day + 86400000);
  const stats = [{ uuid: "a", name: "node-a", group: "g", up: 0, down: 0, total: 0, samples: 0, complete: false }];
  plugin.mergeStoredDayInto(stats, day, included);
  assert.equal(stats[0].total, 3 * GB);
  assert.equal(stats[0].complete, true);
  // 部分累积只兜底数值，不恢复完整标记
  plugin._resetDaily();
  plugin.storeDay(day, [{ uuid: "a", name: "node-a", group: "g", up: GB, down: 2 * GB, total: 3 * GB, samples: 60, complete: false }],
    day + 3600000, { partialUntilMs: day + 3600000 });
  const stats2 = [{ uuid: "a", name: "node-a", group: "g", up: 0, down: 0, total: 0, samples: 0, complete: false }];
  plugin.mergeStoredDayInto(stats2, day, included);
  assert.equal(stats2[0].total, 3 * GB);
  assert.equal(stats2[0].complete, false);
});

test("周/月聚合判定：任一台不完整当天就算不完整，并统计涉及台数", () => {
  const dayStart = Date.UTC(2026, 11, 26);
  const included = [
    { uuid: "a", name: "node-a", group: "g" },
    { uuid: "b", name: "node-b", group: "g" },
    { uuid: "c", name: "node-c", group: "g" },
  ];
  const all = { "2026-12-26": { startMs: dayStart, nodes: {
    a: { uuid: "a", name: "node-a", group: "g", up: 10, down: 20, total: 30, samples: 5, complete: true },
    b: { uuid: "b", name: "node-b", group: "g", up: 10, down: 20, total: 30, samples: 5, complete: false },
    // c 当天无记录：也算不完整
  } } };
  const r = plugin.aggregateStoredDays(all, { startMs: dayStart, endMs: dayStart + 86400000 }, included, {});
  assert.deepEqual(r.incompleteDays, ["2026-12-26"]);
  assert.deepEqual([...r.incompleteNodeUuids].sort(), ["b", "c"]);
});

test("防丢周报：今日指标被清时用今日部分累积兜底，不静默变小", async () => {
  plugin._resetSent(); plugin._resetDaily(); plugin._resetState(); plugin._resetExclusions();
  const emptyServer = {
    async getConfig() { return {}; },
    async call(method, params) {
      if (method === "common:getNodes") return { a: { uuid: "a", name: "node-a", group: "aws" } };
      if (method === "public:queryMetrics") return { series: params.entity_ids.flatMap((id) => [
        { entity_id: id, metric_key: "net.total.up", points: [] },
        { entity_id: id, metric_key: "net.total.down", points: [] },
      ]) };
      if (method === "admin:sendNotification") return { ok: true };
      throw new Error("unexpected " + method);
    },
  };
  plugin._setServer(emptyServer);
  // 周一 09:00 北京 = UTC 周一 01:00，本周完整日无、今天部分累积已有 3GB
  const todayStart = plugin.utcDayStartMs(MON_0900_BJ);
  plugin.storeDay(todayStart, [{ uuid: "a", name: "node-a", group: "aws", up: GB, down: 2 * GB, total: 3 * GB, samples: 60, complete: false }],
    MON_0900_BJ - 60000, { partialUntilMs: MON_0900_BJ - 60000 });
  const r = await plugin.runReport("weekly", { nowMs: MON_0900_BJ, force: true });
  assert.equal(r.sent, true);
  assert.ok(r.text.includes("3.00 GB"), r.text);
  assert.ok(!r.text.includes("无数据"), r.text);
});

test("防丢日报：实时查变小时并入昨日部分累积取最大值", async () => {
  plugin._resetSent(); plugin._resetDaily(); plugin._resetState(); plugin._resetExclusions();
  const yesterday = plugin.periodRange("daily", SUN_0900_BJ).startMs;
  // 指标只剩重启后一小段：↑0.1GB；累积里昨日已攒 ↑1 ↓2
  const server = {
    async getConfig() { return {}; },
    async call(method, params) {
      if (method === "common:getNodes") return { a: { uuid: "a", name: "node-a", group: "aws" } };
      if (method === "public:queryMetrics") return { series: params.entity_ids.flatMap((id) => [
        { entity_id: id, metric_key: "net.total.up", points: [
          pt(new Date(yesterday - 300000).toISOString(), 10 * GB),
          pt(new Date(yesterday + 3600000).toISOString(), 10.1 * GB)] },
        { entity_id: id, metric_key: "net.total.down", points: [
          pt(new Date(yesterday - 300000).toISOString(), 10 * GB),
          pt(new Date(yesterday + 3600000).toISOString(), 10.1 * GB)] },
      ]) };
      if (method === "admin:sendNotification") return { ok: true };
      throw new Error("unexpected " + method);
    },
  };
  plugin._setServer(server);
  plugin.storeDay(yesterday, [{ uuid: "a", name: "node-a", group: "aws", up: GB, down: 2 * GB, total: 3 * GB, samples: 200, complete: false }],
    yesterday + 3600000, { partialUntilMs: yesterday + 3600000 });
  const r = await plugin.runReport("daily", { nowMs: SUN_0900_BJ, force: true });
  assert.ok(r.text.includes("3.00 GB"), r.text);
});
