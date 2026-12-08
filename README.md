# 周转坡道测量与无障碍通行受理

旧楼大门分段施工期间，用可挪踏板组成过渡坡道。本仓库在既有设备联调台架（`lab/`）之上提供一个 Node.js 标准库服务：接入倾角计、前后支点压力点与可移动通行计数器，供值班员登记可变摆位、受理轮椅/卸货预约、安排并回读检查、完成两个值守点的在途交接与下班交班。

- Node.js 22.23.4，仅用标准库，无第三方依赖。
- `npm test`：运行全部 `node:test` 用例（含既有 TCP 传输测试与本服务的领域/API/真实子进程端到端/持久化测试，共 17 项）。
- `npm run scenario`：运行 `scripts/scenario.mjs`，用真实 TCP 设备连接与台架模块演完整班故事（44 项断言），结束时打印交班结论。
- `npm start`：启动常驻服务（HTTP 默认 `127.0.0.1:8788`，设备 TCP 默认 `127.0.0.1:8787`，账目录 `data/`）。

## 快速联调

```bash
# 终端 1：启动接收端（HTTP API + 设备 TCP 接入端）
node src/server.mjs                       # 或 npm start
# 可选参数：--http-port 8788 --device-port 8787 --data data \
#          --inventory fixtures/inventory.json --ops fixtures/ops.json

# 终端 2：回放项目自带设备记录（倾角 P31 + 压力点，含断线重连、旧角度补报、抬板、换摆位）
node lab/replay.mjs 8787 fixtures/device-events.jsonl

# 终端 3：单独连接现场台架，等服务下发 {"action":"verify-plate","request":...} 后回读
node lab/bench.mjs 8787 fixtures/bench.json
```

也可以一键看完整叙事（自动起服务、接设备、接台架、跑业务、出交班包，最后还会用 `lab/replay.mjs` 真实子进程做兼容回放）：

```bash
npm run scenario                         # 临时账目录，结束打印路径
node scripts/scenario.mjs --data ./data/demo   # 保留事件账以便回查
```

## 现场参数（`fixtures/inventory.json` + `fixtures/ops.json`）

- `plates`：踏板实物参数。P31 短板（净宽 920mm、长 1800），P44 宽板（净宽 1220mm、长 2400）。板 id 随实物不变；换向后压力点（`front_n/rear_n`）与测量编号随板走。
- `platforms`：转角平台转向空间。L1=1230mm，L2=1500mm。
- `profiles`：通行参数。`chair-a`（净宽≥820、转向 1440，只能走 L2+P44 宽路径）、`cart`（净宽≥880、转向 950）。值班员还可用 `POST /api/profiles` 按当时不同轮椅转向半径录入新画像（演练中录入 `chair-compact`：760/1120，可走已验证窄路径）。
- `layouts`：可变摆位。`rack-a` = `front–P31–L1` + `L1–P44–shop`；`rack-b` = `front–P44–L2` + `L2–P31–shop`。
- `ops.json`：受力确认阈值（两端均 ≥100N）、坡度限值（1:12，按毫度换算 tan）、倾角/载荷配对窗口（2000 tick_ms）、时段网格、两个值守点（`front-post` 起点、`corner-L1/L2` 转角）、绕行线 `bypass-east-L1`（860/1180）。

## 判定规则（服务如何回答“这条路径当班能不能受理”）

1. **倾角必须有支点受力背书**：一块板只有同一摆位下前后压力点都 ≥ 阈值、且倾角帧与载荷帧时点配对，倾角才支持通行判断。抬一头临时挪放时（如 `front_n=12N`），即使倾角仍上报上一档 `4220mdeg`，该摆位立即判受限；带 `delayed/stale` 标记的旧角度补报只入账、不参与最新测量。
2. **一条完整路径联合核查**：`局部坡度（每块板有效倾角）+ 板净宽 ≥ profile.min_clear_mm + 转角平台转向空间 ≥ profile.turn_mm`，全部通过才 `qualified`；有实测但不满足为 `blocked`；根本缺观测为 `unverified`。三类业务路径：
   - `wheelchair-exit`：门口 `front` → 转角平台（轮椅离楼，转角值守点确认出来）；
   - `shop-side`：转角 → `shop`（店铺一侧坡台卸货）；
   - `door-through`：`front` → 转角 → `shop`（只能从门口过的临时卸货，两段板都查）。
3. **台架结果不能替代移装后的现场验承**：台架连接（按 `boot` 区分，如 `pads-03`）的回读标记为 `bench` 证据；路径与切换范围的受力/倾角只认现场设备通道。`staff-inspection` 现场观察与值班员指认构成转角见证。
4. **切换时段与新确认范围真实影响答复**：`POST /api/switch` 登记 `from→to`、作业窗口与 `scope`（两段现场验承、倾角、`witness_points`）。范围未闭环时 `POST /api/switch/:id/activate` 返回 409 并列出缺项，两批预约的下一次答复都带 `switch-target` 候选与 `switch-scope` 阻断；闭环并启用后登记摆位切换，答复才翻为可受理。`mode:"early"` 表示值班员拿兼容短板提前替换。
5. **共享板段的作业冲突与绕行**：同一时段已受理/在途行程占用同一板段时，其他预约受理被 `segment-occupied` 拦截（受理接口 409）。现场报告 `aisle-encroachment` 可封锁路径或绕行线；绕行线按自身净宽/转向重新核查，被挪用后备选消失。
6. **两个值守点与在途交接**：受理后在 `front-post` 登记进入才生成通行单；`confirm-exit` 只接受 `role:"corner"` 且节点与路径转角一致的值守点（起点调用返回 `corner-only` 403）。承诺（预约+回执）通过 `transfer` 随行到转角点。在途期间板被挪动导致回程段证据失效时，`passageView.returnCut.cut=true` 并给出 `safeWait`（未到转角则落门口起点待避区）；停止新受理不替代交接，`GET /api/handover` / `POST /api/shifts/handover` 汇总在途单、安全落点、回程切断、等候承诺、改期车次、中断检查与**仍缺的现场见证**。
7. **预约调度**：重复报来用 `POST /api/bookings/:id/reports` 合并计数；临时陪护用 `POST /api/bookings/:id/party` 增加人数；已查实未进入的车次 `no-entry` 后可 `reschedule` 到时段网格下一格（在途单禁止改期/取消）。
8. **回执不可变 + 限制可回查**：受理/进入/出口各出一张回执，固化当时每条核查的数值与测量编号（device/boot/seq/tick）。之后的失压/恢复只追加 `path-transition` 时间线事件，不改写旧回执；`GET /api/plates/:id/history` 可按板回查跨摆位的全部测量与旧班次记录。

## HTTP API（JSON）

所有接口前缀 `/api`，错误体形如 `{"error":{"code","message","details"}}`（领域冲突 409，参数/路由错误 400/404）。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/health` `/api/site` `/api/state` `/api/events` | 健康、现场参数与当前摆位、完整状态、原始事件账 |
| `GET /api/devices` | TCP 设备连接（device/boot/channel/帧数/在线） |
| `GET /api/observations?plate=&placement=&source=` `/api/counters` | 归一化观测（测量编号、replayed 标记）、计数器读数 |
| `GET /api/plates` `/api/plates/:id/history` | 踏板参数与随板走的测量/布置/回执历史 |
| `GET|POST /api/layouts` | 登记/查询当班摆位（POST `{layout,officer,shift,note}`） |
| `POST /api/profiles` | 录入当时的轮椅/车次通行参数 `{id,min_clear_mm,turn_mm,label}` |
| `POST /api/paths/evaluate` | 对指定摆位+画像做三路径与绕行的完整核查矩阵 |
| `GET /api/paths/:routeId/timeline` | 某路径的受限/恢复事件时间线 |
| `GET|POST /api/bookings` | 预约列表（可 `?status=&slot=`）/ 创建 `{id?,kind,route,profileId|profile,slot,party,note}` |
| `GET /api/bookings/:id` | 预约详情 + 实时 `answer`（下一次答复：accept/wait/handover/done + 候选与阻断）+ 回执 + 在途单 |
| `POST /api/bookings/:id/reports` | 追加重复报来 |
| `POST /api/bookings/:id/party` | 临时加陪护/人数 |
| `POST /api/bookings/:id/evaluate` | 仅重算答复 |
| `POST /api/bookings/:id/accept` | 按当前证据受理（不合格 409，返回完整 answer） |
| `POST /api/bookings/:id/entry` | 起点值守点登记进入 `{post:"front-post",witness,counter_device}` |
| `POST /api/bookings/:id/no-entry` `/reschedule` `/cancel` | 查实未进入 / 改排下个时段 `{slot?}` / 取消 |
| `POST /api/passages/:id/transfer` | 承诺随行到另一值守点 `{to_post,witness}` |
| `POST /api/passages/:id/confirm-exit` | 仅转角点确认出来 `{post:"corner-L2"|"corner-L1",witness}` |
| `GET /api/posts/:id/board` | 某值守点当前在途看板 |
| `GET|POST /api/inspections` | 检查列表/创建 `{plate,action,target:{device,boot|connId},scope,expect_witness}`；创建即向台架下发 `{action,request:检查id}` |
| `POST /api/inspections/:id/complete` `/cancel` | 完成 / 复查中途停止（interrupted） |
| `GET|POST /api/field-reports` `/api/field-reports/:id/clear` | 过道挪用、绕行状态、`staff-witness` 现场见证等报告 |
| `GET|POST /api/switch` `/api/switch/:id` `/api/switch/:id/activate` | 切换决定、范围核查、闭环启用（缺项 409） |
| `GET /api/handover?shift=` `POST /api/shifts/handover` `GET /api/handovers` | 实时交班包 / 持久化交班记录 |
| `GET /api/receipts?booking=` `/api/receipts/:id` | 通行回执（当时所见快照） |

### 最小操作示例

```bash
curl -s -X POST localhost:8788/api/layouts -H 'content-type: application/json' \
  -d '{"layout":"rack-a","officer":"甲","shift":"A-早班"}'

curl -s -X POST localhost:8788/api/bookings -H 'content-type: application/json' \
  -d '{"id":"W1","kind":"wheelchair","profileId":"chair-a","slot":"09:00",
       "party":{"wheelchairs":1,"companions":1},"note":"09:00 轮椅离楼"}'

curl -s localhost:8788/api/bookings/W1          # 看 answer.decision 与阻断原因
curl -s -X POST localhost:8788/api/paths/evaluate -H 'content-type: application/json' \
  -d '{"layout":"rack-b","profileId":"chair-a"}'
curl -s localhost:8788/api/handover            # 接班人视图
```

## 架构与持久化

```
src/
  domain.mjs   纯规则：坡度/受力配对、完整路径核查、绕行、切换范围、回程切断、安全落点
  store.mjs    JSONL 追加事件账（data/events.jsonl）+ 纯归约器；重启重放重建状态
  gateway.mjs 设备 TCP 行 JSON 接入端（多路连接、向台架下发指令）
  engine.mjs   业务编排：帧归一化、路径迁移事件、预约/受理/交接/检查/切换/交班/回执
  http.mjs     HTTP 路由与 JSON API
  server.mjs   启动入口与 startService()（测试/场景同进程复用）
fixtures/
  inventory.json  现场与轮椅参数（板/平台/画像/摆位）
  ops.json        阈值、时段、值守点、绕行线
  bench.json      台架动作模型（verify-plate 回读序列 + staff-inspection）
  device-events.jsonl 设备回放脚本（含断线重连、旧角度补报、抬板、rack-a→rack-b）
lab/              既有 TCP 传输/回放/台架工具与测试（未改动其协议）
test/             domain / api-rules / e2e-harness（真实 CLI 子进程）/ persistence
scripts/scenario.mjs  全流程演练脚本
```

所有设备帧与业务动作都先追加到 `data/events.jsonl` 再归约；回执、交班记录、路径限制事件均可在重启后回查（见 `test/persistence.test.mjs`）。

## 设备报文（沿用 `lab/` 约定）

压力点使用 N，倾角使用有符号毫度，净宽使用 mm。踏板 id 随实物不变；`placement` 标记设备上报时实物所处的架设编号。板的两端分别上报 `front_n/rear_n`；测量时点与 `staff-inspection` 现场观察各自带编号。报文共同字段为 `device、boot、seq、tick_ms`（设备、开机代号、序号、本机时钟）；`hello` 携带本次连接所知的时钟误差，不表示一次新的开机——同一 `boot` 断线重连后历史连续。`expect` 动作按 `match` 中的标量字段等待一条接收端发来的 JSON 回复；其余动作分别为 `open、send、close`，发送原始来件。

台架可用 `node lab/bench.mjs <端口> fixtures/bench.json` 单独连接。接收端下发含 `action` 与 `request` 的 JSON，台架按 bench 配置返回有动作关联（帧上带同一 `request`）的原始设备回读。可另写台架文件变更设备、输出片段、不同观测端和延时（`scripts/scenario.mjs` 内联了一个第二台架，演示 `recheck-p44` 第二帧见证延时未到即取消并掐断的“复查中途停止”）。台架不判定商业办理或现场许可。

## 测试与演练覆盖的关键场景

- 10 项纯领域规则：坡度换算、双支点受力、旧角度补报无效、换摆位证据重建、chair-a 在 L1 失败/L2 通过、cart 净宽余量、台架证据不冒充现场、绕行挪用、切换范围缺见证、时段顺延。
- 2 项 HTTP/TCP 全流程：重复报告+陪护、观测驱动答复翻转、切换范围门控与 409、受理占用冲突、转角专属确认、在途切板回程切断与安全落点、未进入改期、中断检查入交班缺项、回执快照不可变与时间线回查。
- 1 项真实子进程端到端：`lab/replay.mjs` + `lab/bench.mjs` 连真实服务，校验帧落账、限制原因（12N）、台架指令-回读编号关联与通道标记。
- 1 项持久化：同账目录重启后布置/预约/交班/事件可回查。
- `scripts/scenario.mjs`：44 项断言的当班叙事演练（可用 `npm run scenario` 复现）。
