import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  buildSite, resolveProfile, evaluateRoute, evaluateBypass, platePlacementEvidence,
  evaluateSwitchScope, nextSlot, slopeWithinLimit, segmentsOfLayout, resolveRoute,
} from '../src/domain.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const inventory = JSON.parse(await readFile(join(ROOT, 'fixtures', 'inventory.json'), 'utf8'));
const ops = JSON.parse(await readFile(join(ROOT, 'fixtures', 'ops.json'), 'utf8'));
const site = buildSite(inventory, ops);
const chairA = resolveProfile('chair-a', null, {}, site);
const cart = resolveProfile('cart', null, {}, site);
const compact = resolveProfile(null, { id: 'chair-compact', min_clear_mm: 760, turn_mm: 1120 }, {}, site);

function stateWith(observations, witnesses = [], overrides = {}) {
  return { connections: {}, observations, witnesses, bypassOverrides: {}, ...overrides };
}
let obsSeq = 0;
function frame(kind, fields) {
  obsSeq += 1;
  return { id: `obs-${obsSeq}`, measurementId: `m-${obsSeq}`, connId: 'c1', source: 'field', at: new Date().toISOString(), device: 'dev', boot: 'b1', seq: obsSeq, tick_ms: 1000 + obsSeq * 10, kind, ...fields };
}

test('坡度按有符号毫度换算，4220/-3800 在 1:12 限值内，6000 超限', () => {
  assert.equal(slopeWithinLimit(4220, site.thresholds.maxSlopeGrade), true);
  assert.equal(slopeWithinLimit(-3800, site.thresholds.maxSlopeGrade), true);
  assert.equal(slopeWithinLimit(4763, site.thresholds.maxSlopeGrade), true);
  assert.equal(slopeWithinLimit(6000, site.thresholds.maxSlopeGrade), false);
  assert.equal(slopeWithinLimit(-7000, site.thresholds.maxSlopeGrade), false);
});

test('只有前后支点都确认受力，倾角才支持判断；一头 12N 时即使角度仍是上一档也不开放', () => {
  const state = stateWith([
    frame('tilt', { plate: 'P31', placement: 'rack-a', millidegree: 4220, tick_ms: 1000, seq: 1 }),
    frame('load', { plate: 'P31', placement: 'rack-a', front_n: 610, rear_n: 585, tick_ms: 1000, seq: 1 }),
  ]);
  const good = platePlacementEvidence(state, 'P31', 'rack-a', site);
  assert.equal(good.bearing, true);
  assert.equal(good.tiltSupported, true);
  assert.equal(good.ready, true);

  // 抬起一头临时挪放：旧角度以 delayed 补报，新载荷前支点几乎为空
  const lifting = stateWith([
    frame('tilt', { plate: 'P31', placement: 'rack-a', millidegree: 4220, tick_ms: 1000, seq: 1 }),
    frame('load', { plate: 'P31', placement: 'rack-a', front_n: 610, rear_n: 585, tick_ms: 1000, seq: 1 }),
    frame('tilt', { plate: 'P31', placement: 'rack-a', millidegree: 4220, tick_ms: 1190, seq: 2, delayed: true, replayed: true }),
    frame('load', { plate: 'P31', placement: 'rack-a', front_n: 12, rear_n: 742, tick_ms: 1190, seq: 2 }),
  ]);
  const ev = platePlacementEvidence(lifting, 'P31', 'rack-a', site);
  assert.equal(ev.bearing, false);
  assert.equal(ev.frontOk, false);
  assert.equal(ev.tiltSupported, false);
  assert.equal(ev.tilt.tick_ms, 1000, '旧角度补报（tick1190, delayed）不得成为最新有效倾角');
  assert.notEqual(ev.tilt.seq, 2);
});

test('板换到新摆位后，新的成对受力+倾角可重新成立（测量编号随板走）', () => {
  const state = stateWith([
    frame('tilt', { plate: 'P31', placement: 'rack-b', millidegree: -3800, tick_ms: 1380, seq: 3 }),
    frame('load', { plate: 'P31', placement: 'rack-b', front_n: 488, rear_n: 663, tick_ms: 1380, seq: 3 }),
  ]);
  const ev = platePlacementEvidence(state, 'P31', 'rack-b', site);
  assert.equal(ev.ready, true);
  assert.equal(ev.millidegree, -3800);
  // 旧摆位记录仍在
  const old = platePlacementEvidence(stateWith([
    frame('tilt', { plate: 'P31', placement: 'rack-a', millidegree: 4220 }),
    frame('load', { plate: 'P31', placement: 'rack-a', front_n: 610, rear_n: 585 }),
  ]), 'P31', 'rack-a', site);
  assert.equal(old.ready, true);
});

test('完整路径核查：rack-a 窄路径 P31+L1 拒绝 chair-a（转向 1230<1440），接受 compact 与 cart', () => {
  const state = stateWith([
    frame('tilt', { plate: 'P31', placement: 'rack-a', millidegree: 4220 }),
    frame('load', { plate: 'P31', placement: 'rack-a', front_n: 610, rear_n: 585 }),
    frame('tilt', { plate: 'P44', placement: 'rack-a', millidegree: 3600 }),
    frame('load', { plate: 'P44', placement: 'rack-a', front_n: 700, rear_n: 690 }),
  ]);
  const wideChair = evaluateRoute({ routeId: 'wheelchair-exit', layoutId: 'rack-a', profile: chairA, state, site });
  assert.equal(wideChair.status, 'blocked');
  const turn = wideChair.checks.find((c) => c.code === 'turn-space');
  assert.equal(turn.ok, false);
  assert.equal(turn.required, 1440);
  assert.equal(turn.actual, 1230);

  const compactEval = evaluateRoute({ routeId: 'wheelchair-exit', layoutId: 'rack-a', profile: compact, state, site });
  assert.equal(compactEval.status, 'qualified', compactEval.blockers);

  const cartGate = evaluateRoute({ routeId: 'wheelchair-exit', layoutId: 'rack-a', profile: cart, state, site });
  assert.equal(cartGate.status, 'qualified');
});

test('rack-b 宽路径 P44+L2 满足 chair-a 的净宽与 1440 转向', () => {
  const state = stateWith([
    frame('tilt', { plate: 'P44', placement: 'rack-b', millidegree: 3100 }),
    frame('load', { plate: 'P44', placement: 'rack-b', front_n: 712, rear_n: 698 }),
  ]);
  const ev = evaluateRoute({ routeId: 'wheelchair-exit', layoutId: 'rack-b', profile: chairA, state, site });
  assert.equal(ev.status, 'qualified', ev.blockers);
  const clear = ev.checks.find((c) => c.code === 'clear-width');
  assert.deepEqual([clear.required, clear.actual], [820, 1220]);
  const turn = ev.checks.find((c) => c.code === 'turn-space');
  assert.deepEqual([turn.required, turn.actual], [1440, 1500]);
});

test('door-through 必须两段板与转角全部合格；P31 净宽 920 对 cart 880 仅余 40mm', () => {
  const ready = stateWith([
    frame('tilt', { plate: 'P31', placement: 'rack-b', millidegree: -3800 }),
    frame('load', { plate: 'P31', placement: 'rack-b', front_n: 488, rear_n: 663 }),
    frame('tilt', { plate: 'P44', placement: 'rack-b', millidegree: 3100 }),
    frame('load', { plate: 'P44', placement: 'rack-b', front_n: 712, rear_n: 698 }),
  ]);
  const ev = evaluateRoute({ routeId: 'door-through', layoutId: 'rack-b', profile: cart, state: ready, site });
  assert.equal(ev.status, 'qualified', ev.blockers);
  assert.equal(ev.resolved.segments.length, 2);

  const missingP44 = stateWith([
    frame('tilt', { plate: 'P31', placement: 'rack-a', millidegree: 4220 }),
    frame('load', { plate: 'P31', placement: 'rack-a', front_n: 610, rear_n: 585 }),
  ]);
  const unverified = evaluateRoute({ routeId: 'door-through', layoutId: 'rack-a', profile: cart, state: missingP44, site });
  assert.equal(unverified.status, 'unverified');
  assert.ok(unverified.blockers.some((b) => /P44/.test(b.label)));
});

test('台架通道的回读不能冒充现场受力证据', () => {
  const state = {
    connections: { 'c-bench': { channel: 'bench' } },
    observations: [
      { id: 'obs-b1', measurementId: 'bench-m1', connId: 'c-bench', source: 'bench', kind: 'load', plate: 'P31', placement: 'rack-b', front_n: 410, rear_n: 700, tick_ms: 1, seq: 1 },
      { id: 'obs-b2', measurementId: 'bench-m2', connId: 'c-bench', source: 'bench', kind: 'tilt', plate: 'P31', placement: 'rack-b', millidegree: -3800, tick_ms: 1, seq: 2 },
    ],
    witnesses: [],
  };
  const ev = platePlacementEvidence(state, 'P31', 'rack-b', site);
  assert.equal(ev.ready, false);
  assert.equal(ev.load, null);
});

test('绕行线按 profile 核查，被挪用后不可用', () => {
  const bp = site.bypasses[0];
  const ok = evaluateBypass(bp, compact, stateWith([]));
  assert.equal(ok.status, 'qualified');
  const tooWideTurn = evaluateBypass(bp, chairA, stateWith([]));
  assert.equal(tooWideTurn.status, 'blocked');
  const occupied = evaluateBypass(bp, compact, stateWith([], [], { bypassOverrides: { 'bypass-east-L1': { available: false, reason: '货堆占用' } } }));
  assert.equal(occupied.status, 'blocked');
  assert.ok(occupied.blockers.some((b) => b.code === 'bypass-occupied'));
});

test('切换确认范围：缺 L2 见证时不完整，补齐后完整', () => {
  const sw = { id: 'SW-x', from: 'rack-a', to: 'rack-b', scope: { field_bearing: true, tilt: true, witness_points: ['L2'] } };
  const noWitness = stateWith([
    frame('tilt', { plate: 'P44', placement: 'rack-b', millidegree: 3100 }),
    frame('load', { plate: 'P44', placement: 'rack-b', front_n: 712, rear_n: 698 }),
    frame('tilt', { plate: 'P31', placement: 'rack-b', millidegree: -3800 }),
    frame('load', { plate: 'P31', placement: 'rack-b', front_n: 488, rear_n: 663 }),
  ]);
  assert.equal(evaluateSwitchScope(sw, noWitness, site).complete, false);
  const withWitness = stateWith(noWitness.observations, [
    { id: 'wit-1', point: 'L2', placement: 'rack-b', witness: '乙', confirmed: true },
  ]);
  assert.equal(evaluateSwitchScope(sw, withWitness, site).complete, true);
});

test('时段网格顺延与摆位段身份', () => {
  assert.equal(nextSlot('09:00', site.slots), '09:30');
  assert.equal(nextSlot('11:00', site.slots), '11:00');
  const segs = segmentsOfLayout('rack-b', site);
  assert.deepEqual(segs.map((s) => [s.from, s.plate, s.to, s.role, s.corner]), [
    ['front', 'P44', 'L2', 'gate', 'L2'],
    ['L2', 'P31', 'shop', 'shop', 'L2'],
  ]);
  const route = resolveRoute('door-through', 'rack-a', site);
  assert.equal(route.turnNode, 'L1');
  assert.deepEqual(route.segments.map((s) => s.plate), ['P31', 'P44']);
});
