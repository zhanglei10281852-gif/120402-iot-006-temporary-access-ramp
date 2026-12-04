import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { openLineLink } from './line-link.mjs';

const [portArg, path] = process.argv.slice(2);
const port = Number(portArg);
if (!Number.isInteger(port) || port < 1 || port > 65535 || !path) {
  console.error('用法 node lab/replay.mjs <端口> <设备记录.jsonl>');
  process.exit(2);
}
const script = (await readFile(path, 'utf8')).trimEnd().split(/\r?\n/).map((line) => JSON.parse(line));
const links = new Map();
try {
  for (const event of script) {
    if (event.delay_ms) await wait(event.delay_ms);
    if (event.action === 'open') {
      if (links.has(event.link)) throw new Error('重复打开 ' + event.link);
      const inbox = [];
      const link = await openLineLink({ port, onReply: (text) => {
        console.log(event.link, text);
        inbox.push(text);
      } });
      link.reader.on('error', (error) => console.error(event.link, error.message));
      links.set(event.link, { link, inbox });
    } else {
      const connection = links.get(event.link);
      if (!connection) throw new Error('没有设备连接 ' + event.link);
      const { link, inbox } = connection;
      if (event.action === 'send') {
        await link.send(event.packet);
      } else if (event.action === 'close') {
        await link.end({ abrupt: event.abrupt });
        links.delete(event.link);
      } else if (event.action === 'expect') {
        const due = performance.now() + (event.timeout_ms ?? 1500);
        let matched = -1;
        do {
          matched = inbox.findIndex((line) => {
            const reply = JSON.parse(line);
            return Object.entries(event.match).every(([key, value]) => reply[key] === value);
          });
          if (matched < 0) await wait(5);
        } while (matched < 0 && performance.now() < due);
        if (matched < 0) throw new Error('没有收到设备连接期待的帧 ' + event.link);
        inbox.splice(matched, 1);
      } else {
        throw new Error('无效设备动作 ' + event.action);
      }
    }
  }
} finally {
  await Promise.all([...links.values()].map(({ link }) => link.end({ abrupt: true })));
}
