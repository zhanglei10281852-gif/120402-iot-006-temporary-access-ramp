import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startService, REPO_ROOT } from '../src/server.mjs';
import { openLineLink } from '../lab/line-link.mjs';
import { attachBench } from '../lab/bench.mjs';

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), 'ramp-api-'));
  const svc = await startService({ dataDir: dir, httpPort: 0, devicePort: 0 });
  const api = async (methodOrPath, maybePath, body) => {
    const getStyle = String(methodOrPath).startsWith('/');
    const method = getStyle ? 'GET' : methodOrPath;
    const path = getStyle ? methodOrPath : maybePath;
    const res = await fetch(svc.baseUrl + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json();
    return { status: res.status, json };
  };
  const connectDevice = async (device, boot = 'b-1', siteErrorMs = 65) => {
    const link = await openLineLink({ port: svc.devicePort, onReply: () => {} });
    await link.send({ kind: 'hello', device, boot, seq: 0, site_error_ms: siteErrorMs });
    return link;
  };
  const waitFor = async (fn, label, timeout = 4000) => {
    const due = Date.now() + timeout;
    let lastError;
    while (Date.now() < due) {
      try {
        const value = await fn();
        if (value) return value;
      } catch (error) { lastError = error; }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`等待超时: ${label} ${lastError?.message ?? ''}`);
  };
  return {
    dir, svc, api, connectDevice, waitFor,
    async cleanup() { await svc.close(); await rm(dir, { recursive: true, force: true }); },
  };
}

const tilt = (device, boot, seq, tick, plate, placement, millidegree, extra = {}) =>
  ({ device, boot, seq, tick_ms: tick, kind: 'tilt', plate, placement, millidegree, ...extra });
const load = (device, boot, seq, tick, plate, placement, front_n, rear_n) =>
  ({ device, boot, seq, tick_ms: tick, kind: 'load', plate, placement, front_n, rear_n });

test('观测规则驱动答复：窄路径不能接待 chair-a；失压立刻限制；切换范围未齐不得启用', async () => {
  const h = await harness();
  try {
    assert.equal((await h.api('POST', '/api/layouts', { layout: 'rack-a', officer: '甲' })).status, 200);
    await h.api('POST', '/api/profiles', { id: 'chair-compact', label: '小型轮椅', min_clear_mm: 760, turn_mm: 1120 });

    const w = (await h.api('POST', '/api/bookings', {
      id: 'W1', kind: 'wheelchair', profileId: 'chair-a', slot: '09:00', note: '同一时间带轮椅乘客离楼',
    })).json;
    await h.api('POST', '/api/bookings/W1/reports', { source: '电话重复报来' });
    await h.api('POST', '/api/bookings/W1/reports', { source: '家属门口再报' });
    await h.api('POST', '/api/bookings/W1/party', { companions: 1 });
    const c = (await h.api('POST', '/api/bookings', { id: 'C1', kind: 'unload', route: 'door-through', profileId: 'cart', slot: '09:00', note: '只能从门口过的临时卸货' })).json;
    assert.ok(w.id && c.id);

    // 无观测：chair-a 连转向都不过，答复 wait
    let wView = (await h.api('GET', '/api/bookings/W1')).json;
    assert.equal(wView.answer.decision, 'wait');
    assert.ok(wView.answer.blockers.some((b) => b.code === 'turn-space'));
    assert.equal(wView.reports.length, 3, '初次登记+两次重复报告');
    assert.equal(wView.party.companions, 1);

    // P31@rack-a 完整好观测
    const tiltP31 = await h.connectDevice('tilt-p31');
    const pads = await h.connectDevice('pads');
    await tiltP31.send(tilt('tilt-p31', 'b-1', 1, 1000, 'P31', 'rack-a', 4220));
    await pads.send(load('pads', 'b-1', 1, 1000, 'P31', 'rack-a', 610, 585));
    await h.waitFor(async () => {
      const v = (await h.api('GET', '/api/bookings/W1')).json;
      return v.answer.blockers.some((b) => b.code === 'turn-space') &&
        !v.answer.blockers.some((b) => b.code === 'bearing' && b.candidate === 'primary') ? v : null;
    }, 'P31 好观测后只剩转向问题');
    wView = (await h.api('GET', '/api/bookings/W1')).json;
    assert.equal(wView.answer.decision, 'wait');
    assert.ok(wView.answer.message.includes('转向半径'));

    // 抬起一头挪放：旧角度 delayed 补报 + 前支点 12N
    await tiltP31.send(tilt('tilt-p31', 'b-1', 2, 1190, 'P31', 'rack-a', 4220, { delayed: true }));
    await pads.send(load('pads', 'b-1', 2, 1190, 'P31', 'rack-a', 12, 742));
    await h.waitFor(async () => (await h.api('GET', '/api/paths/wheelchair-exit/timeline')).json.events
      .some((e) => e.transition === 'restricted' && /12N/.test(e.reasons.join())), '失压限制事件');
    wView = (await h.api('GET', '/api/bookings/W1')).json;
    assert.ok(wView.answer.blockers.some((b) => b.code === 'bearing'));

    // 板到 rack-b：P31 店铺段 + P44 门口段现场证据
    await tiltP31.send(tilt('tilt-p31', 'b-1', 3, 1380, 'P31', 'rack-b', -3800));
    await pads.send(load('pads', 'b-1', 3, 1380, 'P31', 'rack-b', 488, 663));
    const tiltP44 = await h.connectDevice('tilt-p44', 'b-2', 40);
    const pads2 = await h.connectDevice('pads-field', 'b-2', 40);
    await tiltP44.send(tilt('tilt-p44', 'b-2', 1, 5000, 'P44', 'rack-b', 3100));
    await pads2.send(load('pads-field', 'b-2', 1, 5000, 'P44', 'rack-b', 712, 698));

    // 值班员决定提前切换，带新确认范围
    const sw = (await h.api('POST', '/api/switch', {
      from: 'rack-a', to: 'rack-b', mode: 'early', officer: '甲',
      window: { start_at: Date.now() - 60000, end_at: Date.now() + 1800000 },
      scope: { field_bearing: true, tilt: true, witness_points: ['L2'] },
      note: '拿兼容短板提前替换，切换时段内新范围逐项确认',
    })).json;
    assert.equal(sw.scope.complete, false);
    assert.ok(sw.scope.checks.some((c) => c.code.startsWith('scope-witness')));

    wView = (await h.api('GET', '/api/bookings/W1')).json;
    const target = wView.answer.candidates.find((c) => c.kind === 'switch-target');
    assert.ok(target, '答复中必须出现切换目标候选');
    assert.equal(target.scope.complete, false);
    assert.ok(target.operational.some((o) => o.code === 'switch-scope'));
    assert.equal(wView.answer.decision, 'wait');

    // 范围未齐时激活被拒（409 且给出缺项）
    const activateDenied = await h.api('POST', `/api/switch/${sw.switch.id}/activate`, { officer: '甲' });
    assert.equal(activateDenied.status, 409);
    assert.equal(activateDenied.json.error.code, 'scope-incomplete');

    // 台架回读 + 转角现场见证
    const benchModel = JSON.parse(await readFile(join(REPO_ROOT, 'fixtures', 'bench.json'), 'utf8'));
    const bench = await attachBench(h.svc.devicePort, benchModel, async () => {});
    await h.waitFor(async () => (await h.api('/api/devices')).json.connections.some((c) => c.boot === 'pads-03' && !c.closedAt), '台架上线');
    const insp = (await h.api('POST', '/api/inspections', {
      plate: 'P31', action: 'verify-plate', target: { device: 'pads', boot: 'pads-03' },
      expect_witness: { point: 'L2', placement: 'rack-b' }, reason: '返潮复查+短板移装验承', requester: '甲',
    })).json;
    assert.equal(insp.commandSent, true);
    await h.waitFor(async () => {
      const got = (await h.api(`/api/inspections/${insp.id}`)).json;
      return got.readbacks.some((r) => r.frame.kind === 'staff-inspection');
    }, '台架 staff-inspection 回读');
    await h.api('POST', '/api/field-reports', {
      type: 'staff-witness', point: 'L2', placement: 'rack-b', witness: '转角值班员乙',
      checks: { rear_pad_visible: true, turn_space_ok: true }, reference: insp.id, reporter: '乙',
    });
    const scopeView = (await h.api(`/api/switch/${sw.switch.id}`)).json;
    assert.equal(scopeView.scope.complete, true, scopeView.scope.checks.filter((c) => !c.ok).map((c) => c.detail));
    const activated = await h.api('POST', `/api/switch/${sw.switch.id}/activate`, { officer: '甲', shift: 'A-早班' });
    assert.equal(activated.status, 200, JSON.stringify(activated.json));
    assert.equal((await h.api('/api/site')).json.activeLayout, 'rack-b');

    // 两批人的下一次答复都变为可受理（chair-a 走宽路径；cart 走贯穿链）
    wView = (await h.api('GET', '/api/bookings/W1')).json;
    assert.equal(wView.answer.decision, 'accept', wView.answer.message);
    assert.equal(wView.answer.chosen.routeId, 'wheelchair-exit');
    assert.equal(wView.answer.chosen.layout, 'rack-b');
    const cView = (await h.api('GET', '/api/bookings/C1')).json;
    assert.equal(cView.answer.decision, 'accept', cView.answer.message);
    assert.equal(cView.answer.chosen.routeId, 'door-through');

    // 受理 W，生成带快照的回执
    const accepted = await h.api('POST', '/api/bookings/W1/accept', { officer: '甲' });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    const wReceipt = accepted.json.receipt;
    const turnCheck = wReceipt.checks.find((c) => c.code === 'turn-space');
    assert.equal(turnCheck.actual, 1500);
    assert.ok(wReceipt.observations.length >= 2);
    const frozenChecks = JSON.stringify(wReceipt.checks);

    // 同一时段 C 与 W 共享门口板段：W 在途时 C 受理被占用冲突拦截
    await h.api('POST', '/api/bookings/W1/entry', { post: 'front-post', witness: '起点值班员甲' });
    const cConflict = await h.api('POST', '/api/bookings/C1/accept', { officer: '甲' });
    assert.equal(cConflict.status, 409);
    assert.equal(cConflict.json.error.code, 'not-eligible');
    assert.ok(JSON.stringify(cConflict.json.error.details).includes('segment-occupied'));

    // 只有转角点能确认出来；起点尝试被拒
    const wBook = (await h.api('GET', '/api/bookings/W1')).json;
    const psgId = wBook.passage.id;
    const wrongPost = await h.api('POST', `/api/passages/${psgId}/confirm-exit`, { post: 'front-post', witness: '甲' });
    assert.equal(wrongPost.status, 409);
    assert.equal(wrongPost.json.error.code, 'corner-only');
    await h.api('POST', `/api/passages/${psgId}/transfer`, { to_post: 'corner-L2', witness: '乙', from_post: 'front-post' });
    const exited = await h.api('POST', `/api/passages/${psgId}/confirm-exit`, { post: 'corner-L2', witness: '转角值班员乙' });
    assert.equal(exited.status, 200, JSON.stringify(exited.json));

    // W 完成后共享段释放，C 可受理并进入
    const cAccept = await h.api('POST', '/api/bookings/C1/accept', { officer: '甲' });
    assert.equal(cAccept.status, 200, JSON.stringify(cAccept.json));
    await h.api('POST', '/api/bookings/C1/entry', { post: 'front-post', witness: '甲' });

    // 在途期间挪动 P44：回程方向切断，交班包给出安全落点
    await pads2.send(load('pads-field', 'b-2', 2, 6000, 'P44', 'rack-b', 18, 700));
    await h.waitFor(async () => {
      const v = (await h.api('GET', '/api/bookings/C1')).json;
      return v.passage?.returnCut?.cut === true ? v : null;
    }, '在途行程回程切断');
    let cBook = (await h.api('GET', '/api/bookings/C1')).json;
    assert.ok(cBook.passage.returnCut.reasons.some((r) => /P44/.test(r)));
    assert.equal(cBook.passage.safeWait.point, 'front');
    const handover = (await h.api('GET', '/api/handover')).json;
    assert.ok(handover.inTransit.some((p) => p.bookingId === 'C1' && p.returnCut.cut));
    assert.ok(handover.inTransit[0].safeWait.location.includes('门口'));

    // 恢复受力后回程恢复
    await pads2.send(load('pads-field', 'b-2', 3, 6100, 'P44', 'rack-b', 705, 690));
    await h.waitFor(async () => {
      const v = (await h.api('GET', '/api/bookings/C1')).json;
      return v.passage?.returnCut?.cut === false ? v : null;
    }, '回程恢复');

    // 旁边绕行被过道挪用：compact 画像的绕行候选不合格
    await h.api('POST', '/api/field-reports', {
      type: 'aisle-encroachment', location: 'bypass-east-L1', bypassId: 'bypass-east-L1',
      applies_to: { bypassId: 'bypass-east-L1' }, note: '返潮后货物堆占东侧廊', reporter: '甲',
    });
    const matrix = (await h.api('POST', '/api/paths/evaluate', { profileId: 'chair-compact' })).json;
    const bypass = matrix.bypasses[0];
    assert.equal(bypass.status, 'blocked');
    assert.ok(bypass.blockers.some((b) => b.code === 'bypass-occupied'));

    // 已查实没有进入的车次改到下个时段
    await h.api('POST', '/api/bookings', { id: 'T1', kind: 'unload', route: 'door-through', profileId: 'cart', slot: '09:00', note: '送货车次' });
    const noEntry = await h.api('POST', '/api/bookings/T1/no-entry', { post: 'front-post', verified_by: '甲' });
    assert.equal(noEntry.json.status, 'no-entry');
    const resched = await h.api('POST', '/api/bookings/T1/reschedule', { officer: '甲' });
    assert.equal(resched.json.slot, '09:30');
    assert.equal(resched.json.status, 'waiting');
    assert.equal(resched.json.rescheduleHistory[0].from, '09:00');

    // 复查中途停止：第二个台架动作只回了首帧就取消/断连
    const interruptModel = {
      device: 'bench-p44', boot: 'bench-p44-1',
      hello: [{ kind: 'hello', device: 'bench-p44', boot: 'bench-p44-1', seq: 0, site_error_ms: 10 }],
      actions: {
        'recheck-p44': [
          { kind: 'load', plate: 'P44', placement: 'rack-b', front_n: 700, rear_n: 700 },
          { kind: 'staff-inspection', point: 'L2', placement: 'rack-b', rear_pad_visible: true, delay_ms: 400 },
        ],
      },
    };
    // 使用真实延时：第二帧见证还在排队时复查被取消、台架被掐断。
    const bench2 = await attachBench(h.svc.devicePort, interruptModel);
    await h.waitFor(async () => (await h.api('/api/devices')).json.connections.some((c) => c.boot === 'bench-p44-1'), '中断台架上线');
    const insp2 = (await h.api('POST', '/api/inspections', {
      plate: 'P44', action: 'recheck-p44', target: { boot: 'bench-p44-1' },
      expect_witness: { point: 'L2', placement: 'rack-b' }, reason: 'P44 返潮复查',
    })).json;
    await h.waitFor(async () => (await h.api(`/api/inspections/${insp2.id}`)).json.readbacks.length >= 1, '中断台架首帧');
    await h.api('POST', `/api/inspections/${insp2.id}/cancel`, { reason: '复查中途停止' });
    await bench2.stop();

    const ho = (await h.api('POST', '/api/shifts/handover', { shift: 'A-早班', from_officer: '甲', to_officer: '丙' })).json;
    assert.ok(ho.package.outstandingWitnesses.some((w) => w.ref === insp2.id && /仍缺 L2/.test(w.detail)));
    assert.ok(ho.package.inTransit.some((p) => p.bookingId === 'C1'));

    // 回执快照保持受理当时所见；之后路径限制可在时间线回查
    const receiptAgain = (await h.api(`/api/receipts/${wReceipt.id}`)).json;
    assert.equal(JSON.stringify(receiptAgain.checks), frozenChecks);
    const timeline = (await h.api('/api/paths/wheelchair-exit/timeline')).json.events;
    const p44Cut = timeline.filter((e) => e.layout === 'rack-b' && e.plate === 'P44' && e.transition === 'restricted');
    assert.ok(p44Cut.length >= 1, 'W 的回执之后，共享 P44 段的限制必须进入路径时间线');
    assert.ok(p44Cut.some((e) => e.reasons.join().includes('18N')));
    const wReceipts = (await h.api('/api/receipts?booking=W1')).json;
    assert.deepEqual(wReceipts.map((r) => r.kind).sort(), ['accept', 'entry', 'exit']);

    await tiltP31.end({ abrupt: true }).catch(() => {});
    await tiltP44.end().catch(() => {});
    await pads.end().catch(() => {});
    await pads2.end().catch(() => {});
    await bench.stop();
    await h.cleanup();
  } catch (error) {
    await h.cleanup().catch(() => {});
    throw error;
  }
});

test('HTTP 错误映射：未知接口 404、坏 JSON 400、未知预约 409', async () => {
  const h = await harness();
  try {
    assert.equal((await h.api('GET', '/api/nope')).status, 404);
    const res = await fetch(h.svc.baseUrl + '/api/bookings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
    assert.equal(res.status, 400);
    assert.equal((await h.api('GET', '/api/bookings/missing')).status, 409);
  } finally {
    await h.cleanup();
  }
});
