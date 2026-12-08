import { createServer } from 'node:net';
import { createInterface } from 'node:readline';

// 设备接入端：每行一个 JSON 帧（与 lab/line-link.mjs 的客户端对应）。
// 支持同一端口上多路连接（回放脚本的 tilt/pads、台架、计数器可同时在线）。
export function createDeviceGateway({ port = 0, host = '127.0.0.1', onFrame, onConnection, onDisconnect, onError }) {
  let connSeq = 0;
  const sockets = new Map(); // connId -> Socket

  const server = createServer((socket) => {
    const connId = `conn-${++connSeq}`;
    sockets.set(connId, socket);
    socket.on('error', (error) => {
      // 设备侧 RST/中断是演练的一部分，交给上层记录，不拖垮服务。
      onError?.({ connId, error });
    });
    const reader = createInterface({ input: socket, crlfDelay: Infinity });
    reader.on('line', (line) => {
      const text = line.trim();
      if (!text) return;
      let frame;
      try {
        frame = JSON.parse(text);
      } catch {
        socket.write(JSON.stringify({ kind: 'server-error', reason: 'invalid-json', at: new Date().toISOString() }) + '\n');
        return;
      }
      Promise.resolve(onFrame?.({ connId, frame, receivedAt: new Date().toISOString() }))
        .catch((error) => onError?.({ connId, error }));
    });
    const remote = `${socket.remoteAddress ?? '?'}:${socket.remotePort ?? '?'}`;
    onConnection?.({ connId, remote });
    socket.on('close', (hadError) => {
      sockets.delete(connId);
      onDisconnect?.({ connId, abrupt: Boolean(hadError) });
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        server,
        port: address.port,
        address,
        async send(connId, packet) {
          const socket = sockets.get(connId);
          if (!socket || socket.destroyed) throw new Error(`设备连接 ${connId} 已关闭`);
          await new Promise((res, rej) => {
            socket.write(JSON.stringify(packet) + '\n', (error) => (error ? rej(error) : res()));
          });
        },
        sendToConnection,
        connectionCount: () => sockets.size,
        liveConnectionIds: () => [...sockets.keys()],
        async close() {
          for (const socket of sockets.values()) socket.destroy();
          await new Promise((res) => server.close(res));
        },
      });
    });
  });

  async function sendToConnection(predicate, packet) {
    for (const [connId, socket] of sockets) {
      if (socket.destroyed) continue;
      const meta = predicate ? await predicate(connId) : true;
      if (meta) {
        await new Promise((res, rej) => socket.write(JSON.stringify(packet) + '\n', (e) => (e ? rej(e) : res())));
        return connId;
      }
    }
    return null;
  }
}
