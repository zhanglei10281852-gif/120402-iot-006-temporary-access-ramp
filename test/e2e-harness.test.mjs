import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { startService, REPO_ROOT } from '../src/server.mjs';

function runCli(args) {
  const child = spawn(process.execPath, args, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = [];
  const err = [];
  child.stdout.on('data', (c) => out.push(c));
  child.stderr.on('data', (c) => err.push(c));
  return {
    child,
    output: () => Buffer.concat(out).toString(),
    errors: () => Buffer.concat(err).toString(),
    async exitCode() {
      const [code] = await once(child, 'close');
      return code;
    },
    stop() {
      if (!child.killed) child.kill('SIGINT');
    },
  };
}

test('真实回放脚本把 fixture 设备流接入服务，失压/旧角度/换摆位全部落账并产生路径限制', { timeout: 20000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ramp-e2e-'));
  const svc = await startService({ dataDir: dir, httpPort: 0, devicePort: 0 });
  try {
    const api = async (method, path, body) => {
      const res = await fetch(svc.baseUrl + path, {
        method, headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() };
    };
    await api('POST', '/api/layouts', { layout: 'rack-a', officer: 'e2e' });

    const replay = runCli([join(REPO_ROOT, 'lab', 'replay.mjs'), String(svc.devicePort), join(REPO_ROOT, 'fixtures', 'device-events.jsonl')]);
    const code = await replay.exitCode();
    assert.equal(code, 0, replay.errors());

    const due = Date.now() + 5000;
    let observations;
    while (Date.now() < due) {
      observations = (await api('GET', '/api/observations?plate=P31')).json;
      if (observations.length >= 6) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const kinds = observations.map((o) => `${o.kind}:${o.placement}:${o.seq}`);
    assert.ok(kinds.includes('tilt:rack-a:1'));
    assert.ok(kinds.includes('load:rack-a:2'));
    assert.ok(kinds.includes('tilt:rack-b:3'));
    const delayed = observations.find((o) => o.kind === 'tilt' && o.seq === 2);
    assert.equal(delayed.replayed, true);

    const timeline = (await api('GET', '/api/paths/wheelchair-exit/timeline')).json.events;
    const liftRestriction = timeline.find((e) => e.transition === 'restricted' && /12N/.test(e.reasons.join()));
    assert.ok(liftRestriction, '抬起一头导致的限制必须可从路径时间线回查');
    assert.deepEqual(liftRestriction.pathIds.sort(), ['door-through', 'wheelchair-exit']);

    // 台架 CLI 独立连接，服务下发 verify-plate，回读带同一 request 编号
    const bench = runCli([join(REPO_ROOT, 'lab', 'bench.mjs'), String(svc.devicePort), join(REPO_ROOT, 'fixtures', 'bench.json')]);
    try {
      const due2 = Date.now() + 5000;
      let online = false;
      while (Date.now() < due2) {
        const devices = (await api('GET', '/api/devices')).json.connections;
        if (devices.some((c) => c.boot === 'pads-03' && !c.closedAt)) { online = true; break; }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(online, 'bench CLI 已连接');

      const insp = (await api('POST', '/api/inspections', {
        plate: 'P31', action: 'verify-plate', target: { device: 'pads', boot: 'pads-03' },
      })).json;
      assert.equal(insp.commandSent, true);

      const due3 = Date.now() + 5000;
      let done = false;
      while (Date.now() < due3) {
        const got = (await api('GET', `/api/inspections/${insp.id}`)).json;
        if (got.readbacks.length >= 3) {
          assert.ok(got.readbacks.every((r) => r.frame.request === insp.id), '台架回读关联检查编号');
          assert.ok(got.readbacks.some((r) => r.frame.kind === 'staff-inspection' && r.frame.point === 'L2'));
          done = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(done, '台架三帧回读齐全');

      const devicesAfter = (await api('GET', '/api/devices')).json.connections;
      const benchConn = devicesAfter.find((c) => c.boot === 'pads-03');
      assert.equal(benchConn.channel, 'bench');
    } finally {
      bench.stop();
      await once(bench.child, 'close').catch(() => {});
    }
  } finally {
    await svc.close();
    await rm(dir, { recursive: true, force: true });
  }
});
