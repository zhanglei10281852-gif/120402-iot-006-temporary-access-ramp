import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { RampService } from './engine.mjs';
import { createDeviceGateway } from './gateway.mjs';
import { createHttpServer, listenHttp } from './http.mjs';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export async function loadSiteFiles({ inventoryPath = join(REPO_ROOT, 'fixtures', 'inventory.json'), opsPath = join(REPO_ROOT, 'fixtures', 'ops.json') } = {}) {
  const inventory = JSON.parse(await readFile(inventoryPath, 'utf8'));
  let ops = {};
  try {
    ops = JSON.parse(await readFile(opsPath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { inventory, ops };
}

// 测试/场景可直接调用：同进程拉起 HTTP API 与设备 TCP 接入端。
export async function startService(options = {}) {
  const {
    httpPort = 0,
    devicePort = 0,
    host = '127.0.0.1',
    dataDir = join(REPO_ROOT, 'data'),
    inventoryPath,
    opsPath,
    clock,
    logger = (message, error) => { if (error) console.error(message, error); else console.error(message); },
  } = options;
  const { inventory, ops } = await loadSiteFiles({ inventoryPath, opsPath });
  const service = new RampService({ dataDir, inventory, ops, clock, logger });
  await service.init();

  const gateway = await createDeviceGateway({
    port: devicePort,
    host,
    onFrame: (arg) => service.handleFrame(arg),
    onConnection: (arg) => service.handleConnection(arg).catch((e) => logger('connection commit failed', e)),
    onDisconnect: (arg) => service.handleDisconnect(arg).catch((e) => logger('disconnect commit failed', e)),
    onError: ({ connId, error }) => logger(`device ${connId} error: ${error.message}`),
  });
  service.setGateway(gateway);

  const httpServer = createHttpServer(service);
  const actualHttpPort = await listenHttp(httpServer, httpPort, host);

  let closed = false;
  return {
    service,
    httpServer,
    gateway,
    httpPort: actualHttpPort,
    devicePort: gateway.port,
    baseUrl: `http://${host}:${actualHttpPort}`,
    async close() {
      if (closed) return;
      closed = true;
      await new Promise((resolveClose) => httpServer.close(resolveClose));
      await gateway.close();
    },
  };
}

function parseArgs(argv) {
  const args = { httpPort: Number(process.env.RAMP_HTTP_PORT ?? 8788), devicePort: Number(process.env.RAMP_DEVICE_PORT ?? 8787), dataDir: process.env.RAMP_DATA_DIR ?? join(REPO_ROOT, 'data') };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = () => argv[++i];
    if (key === '--http-port') args.httpPort = Number(next());
    else if (key === '--device-port') args.devicePort = Number(next());
    else if (key === '--data') args.dataDir = resolve(next());
    else if (key === '--inventory') args.inventoryPath = resolve(next());
    else if (key === '--ops') args.opsPath = resolve(next());
    else if (key === '--host') args.host = next();
    else if (key === '--help' || key === '-h') {
      console.log('用法: node src/server.mjs [--http-port 8788] [--device-port 8787] [--data data] [--inventory fixtures/inventory.json] [--ops fixtures/ops.json]');
      process.exit(0);
    }
  }
  return args;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const started = await startService(args);
  console.log(JSON.stringify({
    ready: true,
    http_url: started.baseUrl,
    http_port: started.httpPort,
    device_port: started.devicePort,
    data_dir: args.dataDir,
  }));
  const shutdown = async (signal) => {
    console.error(`收到 ${signal}，正在关闭...`);
    await started.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}
