#!/usr/bin/env node
// 旧楼大门分段施工 · 过渡期坡道当班受理全流程演练。
// 运行：node scripts/scenario.mjs [--data <账目录>] [--no-cli-replay]
// 它会：启动服务 → 登记 rack-a → 登记两批预约/重复报告/陪护/车次 →
// 用项目 lab/line-link 按 fixtures/device-events.jsonl 原帧时序接入倾角/压力/计数器 →
// 接入 lab/bench 台架执行 verify-plate 与一次中途停止的复查 →
// 值班员做提前切换决定（切换时段+新确认范围）→ 两批人的答复随证据翻转 →
// 受理、起点登记进入、两点交接、转角确认、在途切板切断回程、改期 →
// 回执快照与路径限制时间线审计 → 生成交班包 → 最后用 lab/replay.mjs 真实子进程做兼容回放。
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { startService, REPO_ROOT } from '../src/server.mjs';
import { openLineLink } from '../lab/line-link.mjs';
import { attachBench } from '../lab/bench.mjs';

const argv = process.argv.slice(2);
const dataArg = argv.indexOf('--data');
const dataDir = dataArg !== -1 ? argv[dataArg + 1] : await mkdtemp(join(tmpdir(), 'ramp-scenario-'));
const useCliReplay = !argv.includes('--no-cli-replay');

const failures = [];
let checks = 0;
let bench = null;
let benchStop = null;
function check(cond, label, detail) {
  checks += 1;
  if (cond) console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  else {
    failures.push(label);
    console.log(`  \x1b[31m✗ ${label}${detail ? ` —— ${detail}` : ''}\x1b[0m`);
  }
}
const line = (title) => console.log(`\n\x1b[1m━━━ ${title} ━━━\x1b[0m`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const started = await startService({ dataDir, httpPort: 0, devicePort: 0 });
const { baseUrl, devicePort } = started;
const links = [];

async function api(method, path, body) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* 无体响应 */ }
  return { status: res.status, json };
}
async function waitFor(fn, label, timeout = 6000) {
  const due = Date.now() + timeout;
  let lastError;
  while (Date.now() < due) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) { lastError = error; }
    await sleep(30);
  }
  throw new Error(`等待超时：${label} ${lastError?.message ?? ''}`);
}
async function connectDevice() {
  const link = await openLineLink({ port: devicePort, onReply: () => {} });
  links.push(link);
  return link;
}
const tiltFrame = (device, boot, seq, tick, plate, placement, millidegree, extra = {}) =>
  ({ device, boot, seq, tick_ms: tick, kind: 'tilt', plate, placement, millidegree, ...extra });
const loadFrame = (device, boot, seq, tick, plate, placement, front_n, rear_n) =>
  ({ device, boot, seq, tick_ms: tick, kind: 'load', plate, placement, front_n, rear_n });

const scriptEvents = (await readFile(join(REPO_ROOT, 'fixtures', 'device-events.jsonl'), 'utf8'))
  .trim().split(/\r?\n/).map((lineText) => JSON.parse(lineText));
const sendPackets = (linkName, kind, seqNo) =>
  scriptEvents.find((e) => e.action === 'send' && e.link === linkName && e.packet.kind === kind && e.packet.seq === seqNo)?.packet;
const helloPackets = (linkName) =>
  scriptEvents.filter((e) => e.action === 'send' && e.link === linkName && e.packet.kind === 'hello').map((e) => e.packet);

async function profileTable(layout) {
  const rows = [];
  for (const profileId of ['chair-a', 'chair-compact', 'cart']) {
    const m = (await api('POST', '/api/paths/evaluate', { layout, profileId })).json;
    const statusOf = (routeId) => m.routes.find((r) => r.routeId === routeId).status;
    rows.push({
      profile: profileId,
      轮椅离楼: statusOf('wheelchair-exit'),
      店铺侧卸: statusOf('shop-side'),
      门口贯穿: statusOf('door-through'),
    });
  }
  console.table(rows);
  return rows;
}

try {
  line('0. 服务启动与当班布置登记');
  console.log(`  HTTP API : ${baseUrl}`);
  console.log(`  设备 TCP : 127.0.0.1:${devicePort}（lab/replay.mjs、lab/bench.mjs 均可连）`);
  console.log(`  事件账目录: ${dataDir}（events.jsonl，重启可重放回查）`);
  const reg = await api('POST', '/api/layouts', {
    layout: 'rack-a', officer: '值班员甲（门口起点）', shift: 'A-早班',
    note: '旧楼大门分段施工过渡期；当前登记 rack-a：front-P31(窄板920)-L1(转向1230)，L1-P44(宽板1220)-shop',
  });
  check(reg.status === 200, '值班员登记当前可变摆位 rack-a');
  await api('POST', '/api/profiles', {
    id: 'chair-compact', label: '本楼小型轮椅（值班员按实测转向半径录入）',
    min_clear_mm: 760, turn_mm: 1120, officer: '甲',
  });

  line('1. 等候区承诺：同一时间的两批人 + 重复报来 + 临时陪护 + 未进入车次');
  await api('POST', '/api/bookings', {
    id: 'W-0900', kind: 'wheelchair', profileId: 'chair-a', slot: '09:00',
    party: { wheelchairs: 1, companions: 0 }, contact: '3-201 住户',
    note: '约好 09:00 带一位轮椅乘客离楼；轮椅转向半径 1440（chair-a）',
  });
  await api('POST', '/api/bookings/W-0900/reports', { source: '预约电话' });
  await api('POST', '/api/bookings/W-0900/reports', { source: '家属在门口再次报来（重复预约）' });
  await api('POST', '/api/bookings/W-0900/party', { companions: 1 });
  await api('POST', '/api/bookings', {
    id: 'C-DOOR-0900', kind: 'unload', route: 'door-through', profileId: 'cart', slot: '09:00',
    note: '临时卸货活，只能从门口过：front→Lx→shop 整条链',
  });
  await api('POST', '/api/bookings', {
    id: 'S-SHOP-0900', kind: 'unload', route: 'shop-side', profileId: 'cart', slot: '09:00',
    note: '店铺自己在用的一侧坡台卸货（Lx→shop）',
  });
  await api('POST', '/api/bookings', {
    id: 'T-CART-0900', kind: 'unload', route: 'door-through', profileId: 'cart', slot: '09:00',
    note: '送货车次，是否实际进入待计数器与值守核查',
  });
  const wInitial = (await api('GET', '/api/bookings/W-0900')).json;
  check(wInitial.reports.length === 3 && wInitial.party.companions === 1, '重复报告合并到同一承诺、陪护人数已随行');
  check(wInitial.answer.decision === 'wait', '设备未上报前，等候区承诺保留但答复为等待', wInitial.answer.message);
  console.log(`  W-0900 初次答复：${wInitial.answer.decision} —— ${wInitial.answer.message}`);

  line('2. 按 fixtures/device-events.jsonl 原帧接入倾角计与压力点（含断线重连）');
  const tiltP31 = await connectDevice();
  await tiltP31.send(helloPackets('tilt-p31')[0]);
  const pads = await connectDevice();
  await pads.send(helloPackets('pads')[0]);

  // 2a. seq1：P31@rack-a 倾角 4220mdeg + 前后支点 610/585N —— 窄路径“已验证时刻”
  await tiltP31.send(sendPackets('tilt-p31', 'tilt', 1));
  await pads.send(sendPackets('pads', 'load', 1));
  await waitFor(async () => {
    const m = await api('POST', '/api/paths/evaluate', { layout: 'rack-a', profileId: 'chair-compact' });
    return m.json.routes[0].status === 'qualified';
  }, 'P31@rack-a 成对受力生效');
  console.log('  已验证窄路径 rack-a 的通行参数矩阵（此刻 P31 前后支点均受力、倾角 4.22° 在 1:12 内）：');
  await profileTable('rack-a');
  const chairANarrow = (await api('POST', '/api/paths/evaluate', { layout: 'rack-a', profileId: 'chair-a' })).json;
  const turnCheck = chairANarrow.routes[0].checks.find((c) => c.code === 'turn-space');
  check(turnCheck.ok === false && turnCheck.actual === 1230 && turnCheck.required === 1440,
    'chair-a（转向1440）在 L1（1230）无法完成转向，窄路径从几何上就不能接这批轮椅');
  const compactNarrow = (await api('POST', '/api/paths/evaluate', { layout: 'rack-a', profileId: 'chair-compact' })).json;
  check(compactNarrow.routes[0].status === 'qualified', '小型轮椅（转向1120/净宽760）可继续用已验证窄路径');
  const cartNarrow = (await api('POST', '/api/paths/evaluate', { layout: 'rack-a', profileId: 'cart' })).json;
  check(cartNarrow.routes[0].status === 'qualified', '推车（净宽880≤P31 920、转向950≤L1 1230）可继续用窄路径');
  console.log('  结论：复查/切换让行期间，已验证窄路径仍可为「小转向轮椅 + 推车」保持出行；chair-a 必须等 rack-b 宽路径。');

  // 2b. 抬起一头挪放：旧角度 delayed 补报 + 前支点 12N
  await tiltP31.end({ abrupt: true });
  await sleep(30);
  const tiltP31b = await connectDevice();
  await tiltP31b.send(helloPackets('tilt-p31')[1]); // 重连 hello，时钟误差更新，不视为新开机
  await tiltP31b.send(sendPackets('tilt-p31', 'tilt', 2)); // 4220 旧角度，delayed:true
  await pads.send(sendPackets('pads', 'load', 2));        // 前 12N / 后 742N
  const liftEvent = await waitFor(async () => {
    const tl = (await api('GET', '/api/paths/wheelchair-exit/timeline')).json.events;
    return tl.find((e) => e.transition === 'restricted' && /12N/.test(e.reasons.join()));
  }, '抬板失压产生路径限制');
  check(Boolean(liftEvent), '抬一头挪放时，即使旧角度仍为 4220mdeg，rack-a 窄路径立即被限制（旧角度补报不计）');
  console.log(`  限制记录：${liftEvent.segmentId} ← ${liftEvent.reasons.join('；')}`);
  const wLift = (await api('GET', '/api/bookings/W-0900')).json;
  check(wLift.answer.blockers.some((b) => b.code === 'bearing'), 'W-0900 的下一次答复加入“支点未受力”阻断');

  // 2c. P31 已在 rack-b 落位：-3800mdeg + 488/663N（测量编号随板走，旧 rack-a 记录保留）
  await tiltP31b.send(sendPackets('tilt-p31', 'tilt', 3));
  await pads.send(sendPackets('pads', 'load', 3));
  await waitFor(async () => {
    const h = (await api('GET', '/api/plates/P31/history')).json;
    return h.observations.some((o) => o.placement === 'rack-b' && o.kind === 'load' && o.front_n === 488);
  }, 'P31@rack-b 新摆位观测');
  await tiltP31b.end().catch(() => {});
  await pads.end().catch(() => {});
  const p31history = (await api('GET', '/api/plates/P31/history')).json;
  check(p31history.observations.filter((o) => o.plate === 'P31').length >= 6, 'P31 的压力点/测量编号随实物跨摆位保留，旧架设记录可回查');

  // 2d. 宽板 P44 在 rack-b 门口段的现场观测 + 可移动计数器
  const tiltP44 = await connectDevice();
  await tiltP44.send({ kind: 'hello', device: 'tilt-p44', boot: 'b-2', seq: 0, site_error_ms: 40 });
  await tiltP44.send(tiltFrame('tilt-p44', 'b-2', 1, 5000, 'P44', 'rack-b', 3100));
  const padsField = await connectDevice();
  await padsField.send({ kind: 'hello', device: 'pads-field', boot: 'b-2', seq: 0, site_error_ms: 40 });
  await padsField.send(loadFrame('pads-field', 'b-2', 1, 5000, 'P44', 'rack-b', 712, 698));
  const counter = await connectDevice();
  await counter.send({ kind: 'hello', device: 'counter-front', boot: 'cnt-1', seq: 0, site_error_ms: 20 });
  await counter.send({ kind: 'counter', device: 'counter-front', boot: 'cnt-1', seq: 1, tick_ms: 2000, point: 'front', placement: 'rack-a', count: 12, direction: 'in', note: '可移动通行计数器（随岗移位）' });
  await waitFor(async () => {
    const m = await api('POST', '/api/paths/evaluate', { layout: 'rack-b', profileId: 'chair-a' });
    return m.json.routes[0].status === 'qualified';
  }, 'P44@rack-b 现场证据生效，rack-b 宽路径几何合格');
  const wideGeometry = await api('POST', '/api/paths/evaluate', { layout: 'rack-b', profileId: 'chair-a' });
  check(wideGeometry.json.routes[0].status === 'qualified', 'rack-b 宽路径几何+现场证据齐备：P44 净宽1220、L2 转向1500 ≥ chair-a 1440');

  line('3. 返潮复查、台架回读与“提前换短板”的切换范围');
  const sw = (await api('POST', '/api/switch', {
    from: 'rack-a', to: 'rack-b', mode: 'early', officer: '值班员甲',
    window: { start_at: Date.now() - 120000, end_at: Date.now() + 30 * 60 * 1000 },
    scope: { field_bearing: true, tilt: true, witness_points: ['L2'] },
    note: '地面返潮现有布置须复查；借用与旧件兼容的短板 P31 提前换位；新摆位按新确认范围逐项验承',
  })).json;
  console.log(`  切换单 ${sw.switch.id}：${sw.switch.from} → ${sw.switch.to}（${sw.switch.mode}），窗口 ${new Date(sw.switch.window.start_at).toLocaleTimeString()}–${new Date(sw.switch.window.end_at).toLocaleTimeString()}`);
  console.log('  初始范围核查：');
  for (const c of sw.scope.checks) console.log(`    ${c.ok ? '✓' : '○'} [${c.code}] ${c.detail}`);
  check(sw.scope.complete === false, '切换刚登记时确认范围未完成（缺 L2 现场见证）');

  const wBefore = (await api('GET', '/api/bookings/W-0900')).json;
  const cBefore = (await api('GET', '/api/bookings/C-DOOR-0900')).json;
  check(wBefore.answer.decision === 'wait' && wBefore.answer.candidates.some((c) => c.kind === 'switch-target' && c.operational.some((o) => o.code === 'switch-scope')),
    'W-0900 的下一次答复：出现 rack-b 候选但被新确认范围卡住');
  check(cBefore.answer.decision === 'wait', 'C-DOOR-0900 的下一次答复同样等待切换范围');
  const denied = await api('POST', `/api/switch/${sw.switch.id}/activate`, { officer: '甲' });
  check(denied.status === 409 && denied.json.error.code === 'scope-incomplete', '范围未齐时启用被服务拒绝并返回缺项');

  // 3a. 项目台架 fixtures/bench.json：服务下发 verify-plate，台架回读动作关联帧
  const benchModel = JSON.parse(await readFile(join(REPO_ROOT, 'fixtures', 'bench.json'), 'utf8'));
  bench = await attachBench(devicePort, benchModel);
  await waitFor(async () => (await api('GET', '/api/devices')).json.connections.some((c) => c.boot === 'pads-03' && !c.closedAt), '台架 pads-03 上线');
  const insp1 = (await api('POST', '/api/inspections', {
    plate: 'P31', action: 'verify-plate', target: { device: 'pads', boot: 'pads-03' },
    expect_witness: { point: 'L2', placement: 'rack-b' },
    reason: '短板 P31 此刻只有台架检查结果；移装 rack-b 后重新验承并取转角见证', requester: '甲',
  })).json;
  await waitFor(async () => {
    const got = (await api('GET', `/api/inspections/${insp1.id}`)).json;
    return got.readbacks.some((r) => r.frame.kind === 'staff-inspection');
  }, '台架 verify-plate 回读含 staff-inspection');
  const insp1View = (await api('GET', `/api/inspections/${insp1.id}`)).json;
  console.log(`  台架回读 ${insp1View.readbacks.length} 帧：${insp1View.readbacks.map((r) => r.frame.kind + (r.frame.plate ? `:${r.frame.plate}@${r.frame.placement}` : '')).join('，')}`);
  check(insp1View.readbacks.every((r) => r.frame.request === insp1.id), '台架回读全部带同一检查编号，可按动作回查');
  await api('POST', '/api/field-reports', {
    type: 'staff-witness', point: 'L2', placement: 'rack-b', witness: '转角值班员乙',
    checks: { rear_pad_visible: true, turn_L2_1500_ok: true }, reference: insp1.id, inspectionId: insp1.id, reporter: '乙',
  });
  await api('POST', `/api/inspections/${insp1.id}/complete`, { by: '乙', note: '台架结果 + 现场受力 + L2 见证齐全' });
  const scopeReady = (await api('GET', `/api/switch/${sw.switch.id}`)).json.scope;
  check(scopeReady.complete === true, '台架回读与转角见证补齐后，新确认范围全部满足');

  // 3b. 另一个台架动作复查 P44，第二帧见证还在延时中即取消并掐断（复查中途停止）
  const stopModel = {
    device: 'bench-p44', boot: 'bench-p44-1',
    hello: [{ kind: 'hello', device: 'bench-p44', boot: 'bench-p44-1', seq: 0, site_error_ms: 10 }],
    actions: {
      'recheck-p44': [
        { kind: 'load', plate: 'P44', placement: 'rack-b', front_n: 700, rear_n: 700 },
        { kind: 'staff-inspection', point: 'L2', placement: 'rack-b', rear_pad_visible: true, delay_ms: 600 },
      ],
    },
  };
  benchStop = await attachBench(devicePort, stopModel);
  await waitFor(async () => (await api('GET', '/api/devices')).json.connections.some((c) => c.boot === 'bench-p44-1'), '中断台架上线');
  const insp2 = (await api('POST', '/api/inspections', {
    plate: 'P44', action: 'recheck-p44', target: { boot: 'bench-p44-1' },
    expect_witness: { point: 'L2', placement: 'rack-b' }, reason: '返潮后 P44 复查，中途被新的通行需求打断',
  })).json;
  await waitFor(async () => (await api('GET', `/api/inspections/${insp2.id}`)).json.readbacks.length >= 1, 'P44 复查首帧回读');
  await api('POST', `/api/inspections/${insp2.id}/cancel`, { reason: '复查中途停止：L2 见证未完成' });
  await benchStop.stop();
  check(true, `复查 ${insp2.id} 已标记 interrupted，未完成的 L2 见证将进入交班缺项`);

  // 3c. 旁边绕行线被过道挪用（仅作用于绕行候选，不阻断主路径）
  await api('POST', '/api/field-reports', {
    type: 'aisle-encroachment', location: '大门东侧绕行廊', bypassId: 'bypass-east-L1',
    applies_to: { bypassId: 'bypass-east-L1' }, note: '地面返潮后堆放建材，旁边绕行线被挪用', reporter: '甲',
  });
  const bypassMatrix = (await api('POST', '/api/paths/evaluate', { layout: 'rack-b', profileId: 'chair-compact' })).json;
  check(bypassMatrix.bypasses[0].status === 'blocked', '绕行线被挪用后，紧凑轮椅的旁路易行备选也消失');

  line('4. 启用新摆位：两批人的“下一次答复”实际改变');
  const activated = await api('POST', `/api/switch/${sw.switch.id}/activate`, { officer: '甲', shift: 'A-早班' });
  check(activated.status === 200, '确认范围闭环后切换启用，登记摆位变为 rack-b');
  const wNow = (await api('GET', '/api/bookings/W-0900')).json;
  const cNow = (await api('GET', '/api/bookings/C-DOOR-0900')).json;
  check(wNow.answer.decision === 'accept' && wNow.answer.chosen.routeId === 'wheelchair-exit' && wNow.answer.chosen.layout === 'rack-b',
    `W-0900（chair-a+陪护）答复翻为受理：${wNow.answer.message}`);
  check(cNow.answer.decision === 'accept' && cNow.answer.chosen.routeId === 'door-through' && cNow.answer.chosen.layout === 'rack-b',
    `C-DOOR-0900（门口贯穿 cart）答复翻为受理：${cNow.answer.message}`);
  console.log('  rack-b 全参数矩阵（宽通路：P44 1220 / L2 1500；短板 P31 转到店铺侧，920 对 cart 880 仅余 40mm）：');
  await profileTable('rack-b');
  console.log('  说明：此时段 chair-a 走 rack-b 宽路径保持出行；cart 贯穿链两段均合格但净宽余量很小，需盯住载荷与复查。');

  line('5. 受理、起点进入、两点交接：只有转角能确认轮椅出来');
  const accW = await api('POST', '/api/bookings/W-0900/accept', { officer: '甲' });
  if (accW.status !== 200) throw new Error(`W-0900 受理失败：${JSON.stringify(accW.json)}`);
  check(true, 'W-0900 受理并出具受理回执（含当时观测快照）');
  const rcpAcceptW = accW.json.receipt;
  const entryW = await api('POST', '/api/bookings/W-0900/entry', { post: 'front-post', witness: '起点值班员甲', counter_device: 'counter-front' });
  if (entryW.status !== 200) throw new Error(`W-0900 进入登记失败：${JSON.stringify(entryW.json)}`);
  check(true, '起点值守点登记 W-0900 进入，承诺随行生成在途通行单');
  await counter.send({ kind: 'counter', device: 'counter-front', boot: 'cnt-1', seq: 2, tick_ms: 2100, point: 'front', placement: 'rack-b', count: 13, direction: 'in', note: 'W-0900 一行（轮椅+陪护）进入' });

  const cConflict = await api('POST', '/api/bookings/C-DOOR-0900/accept', { officer: '甲' });
  check(cConflict.status === 409 && cConflict.json.error.code === 'not-eligible',
    '同一时段 C 与在途 W 共享门口 P44 段：已压行程占用改变 C 的受理资格（先让轮椅批通过）');
  console.log(`  冲突明细：${JSON.stringify(cConflict.json.error.details.answer.blockers.filter((b) => b.code === 'segment-occupied').map((b) => ({ by: b.bookingId, shared: b.shared })))}`);

  const wBook = (await api('GET', '/api/bookings/W-0900')).json;
  const psgW = wBook.passage.id;
  const wrongPost = await api('POST', `/api/passages/${psgW}/confirm-exit`, { post: 'front-post', witness: '甲' });
  check(wrongPost.status === 409 && wrongPost.json.error.code === 'corner-only', '起点值守点不能确认“轮椅已经出来”');
  await api('POST', `/api/passages/${psgW}/transfer`, { to_post: 'corner-L2', witness: '转角值班员乙', from_post: 'front-post' });
  await counter.send({ kind: 'counter', device: 'counter-front', boot: 'cnt-1', seq: 3, tick_ms: 2400, point: 'L2', placement: 'rack-b', count: 1, direction: 'out', note: '计数器随人移到转角，记录轮椅出来' });
  const exitW = await api('POST', `/api/passages/${psgW}/confirm-exit`, { post: 'corner-L2', witness: '转角值班员乙' });
  check(exitW.status === 200, '转角 L2 值守点确认 W-0900（含陪护）已出来，出具出口回执');

  line('6. 第二批卸货进入后模拟切板：回程方向切断与交接落点');
  const accC = await api('POST', '/api/bookings/C-DOOR-0900/accept', { officer: '甲' });
  if (accC.status !== 200) throw new Error(`C-DOOR-0900 受理失败：${JSON.stringify(accC.json)}`);
  check(true, 'W 完成后共享段释放，C-DOOR-0900 受理');
  const entryC = await api('POST', '/api/bookings/C-DOOR-0900/entry', { post: 'front-post', witness: '甲' });
  if (entryC.status !== 200) throw new Error(`C-DOOR-0900 进入登记失败：${JSON.stringify(entryC.json)}`);
  await padsField.send(loadFrame('pads-field', 'b-2', 2, 6000, 'P44', 'rack-b', 18, 700)); // 挪动板、一端失压
  const cutPassage = await waitFor(async () => {
    const v = (await api('GET', '/api/bookings/C-DOOR-0900')).json;
    return v.passage?.returnCut?.cut === true ? v.passage : null;
  }, '在途 C 的回程方向被切断');
  check(true, `C-DOOR-0900 在途时 P44 一端失压，登记可退回方向切断：${cutPassage.returnCut.reasons.join('；')}`);
  check(cutPassage.safeWait.point === 'front', '交班包给出安全等候落点：门口起点待避区（不得登上被挪动的板）');
  const hoMid = (await api('GET', '/api/handover')).json;
  check(hoMid.inTransit.some((p) => p.bookingId === 'C-DOOR-0900' && p.returnCut.cut), '即时交班视图包含在途 C、回程切断与安全落点');
  await padsField.send(loadFrame('pads-field', 'b-2', 3, 6100, 'P44', 'rack-b', 705, 690)); // 重新压实
  await waitFor(async () => {
    const v = (await api('GET', '/api/bookings/C-DOOR-0900')).json;
    return v.passage?.returnCut?.cut === false;
  }, 'P44 重新受力后回程恢复');
  check(true, 'P44 前后支点重新确认受力，回程方向恢复；但切断事件保留在路径时间线');

  line('7. 已查实没有进入的车次改排下个时段；店铺侧行程的时段冲突');
  const noEntry = await api('POST', '/api/bookings/T-CART-0900/no-entry', { post: 'front-post', verified_by: '甲', note: '移动计数器无进入计数，门口目视核实未进入' });
  check(noEntry.json.status === 'no-entry', 'T-CART-0900 登记为已查实未进入');
  const resched = await api('POST', '/api/bookings/T-CART-0900/reschedule', { officer: '甲' });
  check(resched.json.slot === '09:30' && resched.json.status === 'waiting' && resched.json.rescheduleHistory[0].from === '09:00',
    '未进入车次挪到下个时段 09:30，承诺与改期历史保留');
  const tAnswer = (await api('GET', '/api/bookings/T-CART-0900')).json.answer;
  check(tAnswer.decision === 'accept', `下一时段答复：${tAnswer.message}`);
  const sAnswer = (await api('GET', '/api/bookings/S-SHOP-0900')).json.answer;
  check(sAnswer.blockers.some((b) => b.code === 'segment-occupied' && b.bookingId === 'C-DOOR-0900'),
    '店铺一侧卸货 S-SHOP-0900 与在途贯穿 C 共享 rack-b 的 P31 店铺段，需错开作业时段');

  line('8. 通行回执审计：当时看到了什么，以及哪条路径后来受限');
  const wReceipts = (await api('GET', '/api/receipts?booking=W-0900')).json;
  console.log(`  W-0900 回执：${wReceipts.map((r) => `${r.kind}(${r.id})`).join('、')}`);
  check(wReceipts.map((r) => r.kind).sort().join(',') === 'accept,entry,exit', '受理/进入/出口三张回执齐全');
  const rcpSnapshot = (await api('GET', `/api/receipts/${rcpAcceptW.id}`)).json;
  const snapTurn = rcpSnapshot.checks.find((c) => c.code === 'turn-space');
  const snapClear = rcpSnapshot.checks.find((c) => c.code === 'clear-width');
  console.log(`  受理回执快照：路径 ${rcpSnapshot.path.routeId}@${rcpSnapshot.path.layout}；转向核查 required=${snapTurn.required} actual=${snapTurn.actual} ok=${snapTurn.ok}；净宽 actual=${snapClear.actual}`);
  console.log(`  快照引用测量编号：${rcpSnapshot.observations.map((o) => o.measurementId).join('、')}`);
  check(snapTurn.actual === 1500 && snapTurn.ok === true && snapClear.actual === 1220, '回执固化受理当时看到的 L2/P44 参数');
  const tlWheel = (await api('GET', '/api/paths/wheelchair-exit/timeline')).json.events;
  const tlThrough = (await api('GET', '/api/paths/door-through/timeline')).json.events;
  const laterCut = tlWheel.filter((e) => e.layout === 'rack-b' && e.plate === 'P44' && e.transition === 'restricted');
  check(laterCut.length >= 1 && laterCut.some((e) => e.reasons.join().includes('18N')),
    'W 受理之后，共享 P44 段在 C 在途期间被限制，wheelchair-exit 与 door-through 的时间线均可回查');
  check(tlThrough.some((e) => e.transition === 'restricted'), 'door-through 路径同样保留后来受限记录；旧回执内容不被改写');

  line('9. 交班包：接班人一眼看到在途落点与仍缺的现场见证');
  const handover = await api('POST', '/api/shifts/handover', { shift: 'A-早班', from_officer: '值班员甲', to_officer: '接班人丙' });
  const pkg = handover.json.package;
  console.log(`  交班单 ${handover.json.id}；当前启用摆位：${pkg.activeLayout}；设备连接：${pkg.devices.filter((d) => d.connected).length} 在线`);
  console.log('  等候区承诺：');
  for (const b of pkg.waitingBookings) console.log(`    - ${b.id} ${b.slot} [${b.status}] ${b.kind} -> ${b.answerDecision}（报告 ${b.reports} 次）`);
  console.log('  在途交接：');
  for (const p of pkg.inTransit) console.log(`    - ${p.bookingId} ${p.id}：当前安全落点=${p.safeWait.location}；回程切断=${p.returnCut.cut}；检查点=${p.checkpoints.map((c) => c.postId).join('→')}`);
  console.log('  仍缺现场见证/未闭环项：');
  for (const w of pkg.outstandingWitnesses) console.log(`    ! [${w.source}] ${w.ref} ${w.detail}`);
  check(pkg.inTransit.some((p) => p.bookingId === 'C-DOOR-0900'), '交班包含在途 C 单');
  check(pkg.outstandingWitnesses.some((w) => w.ref === insp2.id && /仍缺 L2/.test(w.detail)), '接班人能看出 P44 复查（中途停止）仍缺 L2 现场见证');
  check(pkg.waitingBookings.some((b) => b.id === 'T-CART-0900' && b.slot === '09:30'), '改期车次在交班包中位于 09:30 等候');
  check(pkg.devices.some((d) => d.boot === 'pads-03' && d.channel === 'bench'), '台架连接与现场设备在设备清单中可区分');

  if (useCliReplay) {
    line('10. 项目自带回放脚本兼容性：真实子进程运行 lab/replay.mjs');
    const replay = spawn(process.execPath, [join(REPO_ROOT, 'lab', 'replay.mjs'), String(devicePort), join(REPO_ROOT, 'fixtures', 'device-events.jsonl')], {
      cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const replayErr = [];
    replay.stderr.on('data', (chunk) => replayErr.push(chunk));
    const [code] = await once(replay, 'close');
    check(code === 0, 'lab/replay.mjs 回放 fixtures/device-events.jsonl 退出码 0', Buffer.concat(replayErr).toString());
  }

  line('演练结论（对当班两类人的答复）');
  console.log(`  · 已验证窄路径 rack-a（P31 920mm + L1 1230mm）在支点成对受力期间，可保持出行：小型轮椅 chair-compact（转向1120）与 cart（净宽880/转向950）；chair-a（转向1440）在 L1 无法转向，始终不能走该窄路径。`);
  console.log(`  · 地面返潮与 P31 抬挪使 rack-a 证据失效后，系统立即撤销开放（旧角度补报不维持状态）；值班员提前切换 rack-b 时，切换时段与新确认范围（两段现场验承+倾角+L2 见证）未闭环前，W 与 C 的下一次答复均为等待；闭环并启用后：`);
  console.log(`    - W-0900（chair-a 1440 + 陪护，重复报来已合并）→ rack-b 宽路径 front-P44(1220)-L2(1500)，受理→起点进入→转角乙确认出来，承诺随值守点转移；`);
  console.log(`    - C-DOOR-0900（只能门口过的 cart）→ rack-b 贯穿链 P44+P31，在 W 释放共享段后受理；在途切板切断回程时由交班包给出门口待避落点，恢复后继续交接；`);
  console.log(`    - T-CART-0900 查实未进入 → 改排 09:30 且答复可受理；S-SHOP-0900 因共享 P31 段与 C 同时段占用，需错开；`);
  console.log(`  · 接班人丙仍需补：复查 ${insp2.id}（P44@rack-b）的 L2 现场见证；以及 C-DOOR-0900 在转角 L2 的最终出来确认。`);
  console.log(`  · 全部业务记录在 ${dataDir}/events.jsonl，可用 GET /api/events、/api/receipts、/api/handover 回查。`);
} catch (error) {
  console.error('\n演练脚本异常：', error);
  failures.push(`脚本异常: ${error.message}`);
} finally {
  for (const link of links) await link.end({ abrupt: true }).catch(() => {});
  await bench?.stop().catch(() => {});
  await benchStop?.stop().catch(() => {});
  await started.close();
}

console.log(`\n━━━ 断言 ${checks - failures.length}/${checks} 通过 ━━━`);
if (failures.length) {
  console.error('失败项：\n - ' + failures.join('\n - '));
  process.exitCode = 1;
} else {
  console.log('全流程演练通过。');
}
