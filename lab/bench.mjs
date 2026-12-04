import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { openLineLink } from './line-link.mjs';

export async function attachBench(port, model, clock = delay) {
  let pending = Promise.resolve();
  let sequence = 0;
  let ended = false;
  const emit = (input) => link.send({ device: model.device, boot: model.boot, seq: ++sequence, ...input });
  const link = await openLineLink({
    port,
    onReply(text) {
      pending = pending.then(async () => {
        const command = JSON.parse(text);
        const replies = model.actions[command.action];
        if (!replies || ended) {
          if (!ended) await emit({ kind: 'bench-rejected', reason: 'unsupported-action', request: command.request });
          return;
        }
        for (const reply of replies) {
          if (reply.delay_ms) await clock(reply.delay_ms);
          if (ended) return;
          const { delay_ms, ...frame } = reply;
          await emit({ request: command.request, ...frame });
        }
      }).catch((error) => {
        if (!ended) link.reader.emit('error', error);
      });
    },
  });
  for (const initial of model.hello) await emit(initial);
  return {
    async stop() {
      ended = true;
      await pending;
      await link.end({ abrupt: true });
    },
    reader: link.reader,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [value, path] = process.argv.slice(2);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !path) {
    console.error('用法 node lab/bench.mjs <端口> <台架文件.json>');
    process.exit(2);
  }
  const bench = await attachBench(port, JSON.parse(await readFile(path, 'utf8')));
  bench.reader.on('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  process.once('SIGINT', () => { void bench.stop(); });
}
