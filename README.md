# 流量定期报告（自用）

Komari 插件：定时发送流量日报 / 周报 / 月报，替代官方「流量定期报告」。

## 为什么自写

- 官方插件用后端增量求和，共享宿主节点（如 game-godhost-guog）累计计数器
  在两套值之间跳变时，每次跳变都把整段累计重复计入，日报虚增到几十 TB。
- 本插件与主题 v1.0.51 同口径：查累计计数器 `net.total.up/down`
  （`last` 聚合），只计「超过已见最大值」的增量，跳变/重启不重复计。
- 可按**分组**或**单个节点**排除，默认排除 `game` 分组。

## 配置项（面板插件设置里改）

| 配置 | 默认 | 说明 |
|---|---|---|
| 启用日报 | 开 | 每天发昨天 |
| 启用周报 | 开 | 每周一发上周（周一~周日） |
| 启用月报 | 关 | 每月 1 号发上个自然月 |
| 发送时间 | 9 | 北京时间整点；错过整点当天补发，同周期不重复 |
| 排除分组 | `game` | 逗号/换行分隔，大小写不敏感；清空=全计入 |
| 排除节点 | 空 | 节点名或 uuid，逗号/换行分隔 |
| 发送渠道 | `system` | `system`=复用面板现有通知渠道；`telegram`=Bot 直发 |
| Telegram Bot Token / Chat ID | 空 | 直发或 system 失败回退时用 |
| system 失败回退直发 | 开 | 需填好 Token + Chat ID |

周期边界按北京时间算，不依赖服务器时区（插件 cron 实测按 UTC 跑，
故内部每小时检查一次北京时间是否到点）。

防重复：已发送周期标记存插件持久目录 `sent.json`，重载/重启不重发。

周报/月报与指标保留期：面板指标只保留约 4 天，直接查 7/30 天必缺数据。
插件每天计算日报时把当日各节点流量存入持久目录 `daily.json` 按日期累积
（保留 70 天）；每小时 tick 还会把最近 4 个完整日里缺失/不完整的补齐存入，
赶在指标过期前攒下（日报禁用、未到发送时间也照样攒）。周报/月报优先用
累积日数据求和，缺失日期再逐日查指标补并存入累积；补不到的日期会在
报告里明示「缺失/不完整」，不静默少算。刚装插件的头一周，安装前的日期
只能靠指标补（约 4 天内），更早的会标注缺失，攒满一周后周报即完整。

## 安装

1. 面板 → 插件 → 上传 `komari-plugin-traffic-report-v0.1.4.zip`。
2. 启用时批准权限（`allowSystemRPC` 管理员级 RPC + Node 兼容模块）。
3. 打开插件配置，确认排除分组/节点与发送时间，保存（保存会自动重载）。
4. **停用旧的官方「流量定期报告」插件**，避免双发。
5. 手动验证（可选）：管理员调用 RPC `plugin:trafficReportNow`，
   params `{"kind":"daily","dryRun":true}`，报告文本打在插件日志里；
   去掉 `dryRun` 即真发一期（带防重标记，`force:true` 可强制重发）。

流量清零：管理端左侧导航打开插件页面「流量报告」，点「流量清零」按钮，
弹出 confirm 确认框，点「确定清零」才清掉累积数据 `daily.json`，取消不清；
周报/月报从清零当天重新累积（清零前的日期不再回补，报告里按缺失标注）；
防重复发送标记 `sent.json` 保留。也可以管理员调用 RPC
`plugin:trafficReportReset` 并带 params `{"confirm":true}` 清零，
不带 confirm 不清。

注意：`system` 渠道走 `admin:sendNotification`，消息会套面板通知模板，
首次真发请确认 TG 里格式可接受；不满意就切 `telegram` 直发并填 Token/Chat ID。

## 开发

```sh
node --test test/traffic-report.test.js
zip -r komari-plugin-traffic-report-v0.1.4.zip komari-plugin.json script.js README.md pages/admin.html
```
