import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openLineLink } from './line-link.mjs';

test('设备收件保持原始 JSON 帧，回复允许跨 TCP 分片', { timeout: 1500 }, async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const accepted = once(server, 'connection');
  const replies = [];
  const dev = await openLineLink({ port: server.address().port, onReply: (line) => replies.push(JSON.parse(line)) });
  const [socket] = await accepted;
  try {
    const receiver = createInterface({ input: socket, crlfDelay: Infinity });
    const recv = once(receiver, 'line');
    const packet = { kind: 'hello', device: '模拟设备', epoch: 'boot-1' };
    await dev.send(packet);
    assert.equal((await recv)[0], JSON.stringify(packet));
    const reply = once(dev.reader, 'line');
    socket.write('{"ok"');
    socket.write(':true}\n');
    await reply;
    assert.deepEqual(replies, [{ ok: true }]);
  } finally {
    socket.destroy();
    await dev.end();
    await new Promise((resolve) => server.close(resolve));
  }
});
