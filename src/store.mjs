import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// 追加式事件账：所有设备帧与业务动作都先落 events.jsonl 再归约进内存状态。
// 重启后重放即可回查之前班次的旧架设记录。
export class JsonlStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = join(dataDir, 'events.jsonl');
    this._queue = Promise.resolve();
  }

  async init() {
    await mkdir(this.dataDir, { recursive: true });
  }

  append(event) {
    const line = JSON.stringify(event) + '\n';
    const done = this._queue.then(async () => {
      try {
        await writeFile(this.file, line, { flag: 'a' });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        // 数据目录被外部清理（如测试临时目录）时重建后重试一次。
        await mkdir(this.dataDir, { recursive: true });
        await writeFile(this.file, line, { flag: 'a' });
      }
    });
    this._queue = done.catch(() => {});
    return done;
  }

  async readAll() {
    let text;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    return text
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }
}

export function createInitialState(site) {
  return {
    ledgerSeq: 0,
    connections: {},
    observations: [],
    counters: {},
    witnesses: [],
    bypassOverrides: {},
    profiles: { ...(site?.inventoryProfiles ?? {}) },
    layouts: [],
    activeLayout: null,
    bookings: {},
    passages: {},
    receipts: {},
    inspections: {},
    fieldReports: {},
    switches: {},
    handovers: {},
    pathEvents: [],
  };
}

function normalizeFrame(event, state) {
  const { connId, frame, receivedAt } = event.payload;
  const inspectionId = event.payload.inspectionId ?? null;
  const conn = state.connections[connId] ?? {};
  const at = receivedAt ?? event.at;
  const measurementId = frame.measurement_id ??
    `${frame.device ?? conn.device ?? 'device'}:${frame.boot ?? conn.boot ?? 'boot'}:${frame.seq ?? event.seq}`;
  const base = {
    id: `obs-${event.seq}`,
    measurementId,
    connId,
    source: conn.channel === 'bench' ? 'bench' : 'field',
    at,
    device: frame.device ?? conn.device ?? null,
    boot: frame.boot ?? conn.boot ?? null,
    seq: frame.seq ?? null,
    tick_ms: frame.tick_ms ?? null,
    kind: frame.kind ?? null,
  };
  const obs = { ...base, ...frame, replayed: frame.delayed === true || frame.stale === true || frame.replayed === true };
  state.observations.push(obs);

  if (frame.kind === 'staff-inspection' && frame.point) {
    state.witnesses.push({
      id: `wit-${event.seq}`,
      source: 'device',
      at,
      point: frame.point,
      placement: frame.placement ?? null,
      witness: frame.witness ?? null,
      checks: { rear_pad_visible: frame.rear_pad_visible ?? null },
      observationId: obs.id,
      measurementId,
      inspectionId,
      confirmed: true,
    });
  }
  if (frame.kind === 'counter') {
    const key = `${frame.device ?? conn.device ?? 'counter'}:${frame.point ?? frame.placement ?? 'unknown'}`;
    state.counters[key] = { ...obs, key };
  }
  return obs;
}

// 纯归约：事件 -> 新状态（原地更新草案对象，事件量很小）。
export function reduceEvent(state, event) {
  state.ledgerSeq = event.seq;
  const p = event.payload ?? {};
  switch (event.type) {
    case 'connection-opened':
      state.connections[p.connId] = {
        id: p.connId, remote: p.remote ?? null, openedAt: event.at, closedAt: null,
        abrupt: null, device: null, boot: null, siteErrorMs: null, helloAt: null,
        frameCount: 0, channel: 'field',
      };
      break;
    case 'connection-hello': {
      const conn = state.connections[p.connId] ?? (state.connections[p.connId] = { id: p.connId, frameCount: 0, channel: 'field' });
      conn.device = p.device;
      conn.boot = p.boot;
      conn.siteErrorMs = p.site_error_ms ?? null;
      conn.helloAt = event.at;
      break;
    }
    case 'connection-channel': {
      const conn = state.connections[p.connId];
      if (conn) conn.channel = p.channel;
      break;
    }
    case 'device-frame': {
      const conn = state.connections[p.connId];
      if (conn) conn.frameCount += 1;
      normalizeFrame(event, state);
      break;
    }
    case 'connection-closed': {
      const conn = state.connections[p.connId];
      if (conn) { conn.closedAt = event.at; conn.abrupt = Boolean(p.abrupt); }
      break;
    }
    case 'layout-registered':
      state.layouts.push(p.record);
      state.activeLayout = p.record.layout;
      break;
    case 'profile-added':
      state.profiles[p.profile.id] = p.profile;
      break;
    case 'booking-created':
    case 'booking-updated':
      state.bookings[p.booking.id] = p.booking;
      break;
    case 'passage-upsert':
      state.passages[p.passage.id] = p.passage;
      break;
    case 'receipt-issued':
      state.receipts[p.receipt.id] = p.receipt;
      break;
    case 'inspection-upsert':
      state.inspections[p.inspection.id] = p.inspection;
      break;
    case 'field-report-upsert':
      state.fieldReports[p.report.id] = p.report;
      break;
    case 'switch-upsert':
      state.switches[p.switch.id] = p.switch;
      break;
    case 'handover-created':
      state.handovers[p.handover.id] = p.handover;
      break;
    case 'path-transition':
      state.pathEvents.push(p.event);
      break;
    case 'witness-added':
      state.witnesses.push(p.witness);
      break;
    case 'bypass-override':
      state.bypassOverrides[p.bypassId] = { available: p.available, reason: p.reason ?? null, at: event.at };
      break;
    default:
      // 未知事件类型前向兼容
      break;
  }
  return state;
}

export function newEntityId(prefix) {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}
