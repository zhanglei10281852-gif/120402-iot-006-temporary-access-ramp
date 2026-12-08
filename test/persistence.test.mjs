import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startService } from '../src/server.mjs';

test('事件账持久化：重启后旧班次的布置、预约、回执与路径限制仍可回查', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ramp-persist-'));
  let svc = await startService({ dataDir: dir, httpPort: 0, devicePort: 0 });
  try {
    const api = async (method, path, body, base = svc.baseUrl) => {
      const res = await fetch(base + path, {
        method, headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() };
    };
    await api('POST', '/api/layouts', { layout: 'rack-a', officer: '前夜值班员', shift: 'A-前夜' });
    await api('POST', '/api/bookings', { id: 'OLD1', kind: 'wheelchair', profileId: 'chair-a', slot: '08:00', note: '上一班承诺' });
    await api('POST', '/api/switch', { from: 'rack-a', to: 'rack-b', scope: { witness_points: ['L2'] }, window: { start_at: 1, end_at: 2 } });
    const ho = await api('POST', '/api/shifts/handover', { shift: 'A-前夜', from_officer: '前夜', to_officer: '早班' });
    assert.equal(ho.status, 200);
    await svc.close();

    // 同数据目录重启
    svc = await startService({ dataDir: dir, httpPort: 0, devicePort: 0 });
    const health = await (await fetch(svc.baseUrl + '/api/health')).json();
    assert.equal(health.ok, true);
    const site = await (await fetch(svc.baseUrl + '/api/site')).json();
    assert.equal(site.activeLayout, 'rack-a');
    const layouts = await (await fetch(svc.baseUrl + '/api/layouts')).json();
    assert.equal(layouts.records[0].shift, 'A-前夜');
    const booking = await (await fetch(svc.baseUrl + '/api/bookings/OLD1')).json();
    assert.equal(booking.note, '上一班承诺');
    assert.equal(booking.status, 'waiting');
    const handovers = await (await fetch(svc.baseUrl + '/api/handovers')).json();
    assert.equal(handovers.length, 1);
    const switches = await (await fetch(svc.baseUrl + '/api/switch')).json();
    assert.equal(switches[0].switch.from, 'rack-a');
    const events = await (await fetch(svc.baseUrl + '/api/events?limit=500')).json();
    assert.ok(events.some((e) => e.type === 'layout-registered'));
    assert.ok(events.some((e) => e.type === 'handover-created'));
  } finally {
    await svc.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});
