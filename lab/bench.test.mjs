import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachBench } from './bench.mjs';

test('台架收到下发指令后才发送设备侧回读，保持动作编号和独立观测', { timeout: 2000 }, async () => {
  const model = JSON.parse(await readFile('fixtures/bench.json', 'utf8'));
  const [action, answers] = Object.entries(model.actions)[0];
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const accepted = once(server, 'connection');
  const received = [];
  let completed;
  const result = new Promise((resolve) => { completed = resolve; });
  const setup = accepted.then(([socket]) => {
    const reader = createInterface({ input: socket, crlfDelay: Infinity });
    reader.on('line', (body) => {
      received.push(JSON.parse(body));
      if (received.length === model.hello.length) {
        socket.write(JSON.stringify({ action, request: 'test-trial' }) + '\n');
      }
      if (received.length === model.hello.length + answers.length) completed();
    });
  });
  const bench = await attachBench(server.address().port, model, async () => {});
  try {
    await setup;
    await result;
    const replies = received.slice(model.hello.length);
    assert.deepEqual(replies.map(({ kind }) => kind), answers.map(({ kind }) => kind));
    assert.ok(replies.every(({ request }) => request === 'test-trial'));
    assert.deepEqual(received.map(({ seq }) => seq), Array.from({ length: received.length }, (_, index) => index + 1));
  } finally {
    await bench.stop();
    await new Promise((resolve) => server.close(resolve));
  }
});
