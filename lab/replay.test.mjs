import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('真实设备回放经过本机 TCP 并可接收服务侧回复', { timeout: 4000 }, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'field-device-'));
  const path = join(scratch, 'duplex.jsonl');
  const source = JSON.parse('[' + (await readFile('fixtures/device-events.jsonl', 'utf8'))
    .trim().split(/\r?\n/).join(',') + ']');
  const first = source.find((entry) => entry.action === 'send');
  const events = [...source];
  events.splice(events.indexOf(first) + 1, 0, { action: 'expect', link: first.link, match: { observed: true } });
  await writeFile(path, events.map((item) => JSON.stringify(item)).join('\n') + '\n');
  const observed = [];
  const transportErrors = [];
  const server = createServer((socket) => {
    socket.on('error', () => {});
    const reader = createInterface({ input: socket, crlfDelay: Infinity });
    reader.on('error', (error) => {
      if (error.code !== 'ECONNRESET') transportErrors.push(error);
    });
    reader.on('line', (text) => {
      observed.push(JSON.parse(text));
      socket.write('{"observed":true}\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const subprocess = spawn(process.execPath, ['lab/replay.mjs', String(server.address().port), path], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = [];
  const err = [];
  subprocess.stdout.on('data', (chunk) => out.push(chunk));
  subprocess.stderr.on('data', (chunk) => err.push(chunk));
  try {
    const [status] = await once(subprocess, 'close');
    assert.equal(status, 0, Buffer.concat(err).toString());
    assert.match(Buffer.concat(out).toString(), /"observed":true/);
    assert.deepEqual(transportErrors, []);
    const expected = source.filter((entry) => entry.action === 'send').map((entry) => entry.packet);
    const sortPackets = (items) => items.map((item) => JSON.stringify(item)).sort();
    assert.deepEqual(sortPackets(observed), sortPackets(expected));
  } finally {
    subprocess.kill();
    await new Promise((resolve) => server.close(resolve));
    await rm(scratch, { recursive: true });
  }
});
