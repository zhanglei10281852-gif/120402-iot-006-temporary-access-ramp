import { once } from 'node:events';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

export async function openLineLink({ host = '127.0.0.1', port, onReply = console.log }) {
  const socket = createConnection({ host, port });
  await once(socket, 'connect');
  const reader = createInterface({ input: socket, crlfDelay: Infinity });
  reader.on('line', onReply);
  return {
    send(packet) {
      if (socket.destroyed) throw new Error('设备连接已关闭');
      return new Promise((resolve, reject) => {
        socket.write(JSON.stringify(packet) + '\n', (error) => error ? reject(error) : resolve());
      });
    },
    async end({ abrupt = false } = {}) {
      if (socket.destroyed) return;
      const closed = once(socket, 'close');
      if (abrupt) socket.destroy();
      else socket.end();
      await closed;
    },
    reader,
  };
}
