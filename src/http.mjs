import { createServer } from 'node:http';
import { DomainError } from './domain.mjs';

class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new HttpError(413, 'body-too-large', '请求体超过 2MB');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'bad-json', '请求体不是合法 JSON');
  }
}

// 极简路由：METHOD /a/:b
export function createHttpServer(service) {
  const routes = [];
  const add = (method, pattern, handler) => routes.push({ method, pattern, handler });
  const compile = (pattern) => {
    const parts = pattern.split('/').filter(Boolean).map((part) =>
      part.startsWith(':') ? { param: part.slice(1) } : { literal: part });
    return (pathname) => {
      const seg = pathname.split('/').filter(Boolean);
      if (seg.length !== parts.length) return null;
      const params = {};
      for (let i = 0; i < parts.length; i += 1) {
        if (parts[i].literal) {
          if (parts[i].literal !== seg[i]) return null;
        } else {
          params[parts[i].param] = decodeURIComponent(seg[i]);
        }
      }
      return params;
    };
  };

  // ---------- 基础 ----------
  add('GET', '/api/health', () => ({ ok: true, service: 'temporary-access-ramp', time: new Date().toISOString(), devicesOnline: service.gateway?.connectionCount?.() ?? 0 }));
  add('GET', '/api/site', () => ({
    plates: service.site.plates, platforms: service.site.platforms,
    profiles: service.state.profiles, inventoryProfiles: service.site.inventoryProfiles,
    layouts: service.site.layouts, posts: service.site.posts, slots: service.site.slots,
    bypasses: service.site.bypasses, thresholds: service.site.thresholds, routeMeta: service.site.routeMeta,
    activeLayout: service.state.activeLayout,
  }));
  add('GET', '/api/state', () => ({ state: service.state }));
  add('GET', '/api/events', (req, url) => service.events({ type: url.searchParams.get('type') ?? undefined, limit: Number(url.searchParams.get('limit') ?? 200) }));

  // ---------- 设备 ----------
  add('GET', '/api/devices', () => {
    const liveIds = new Set(service.gateway?.liveConnectionIds?.() ?? []);
    return {
      connections: Object.values(service.state.connections).map((c) => ({
        ...c,
        connected: liveIds.size ? liveIds.has(c.id) : !c.closedAt,
      })),
      online: service.gateway?.connectionCount?.() ?? 0,
    };
  });
  add('GET', '/api/observations', (req, url) => {
    const plate = url.searchParams.get('plate');
    const placement = url.searchParams.get('placement');
    const source = url.searchParams.get('source');
    return service.state.observations.filter((o) =>
      (!plate || o.plate === plate) && (!placement || o.placement === placement) &&
      (!source || o.source === source)).slice(-500);
  });
  add('GET', '/api/counters', () => Object.values(service.state.counters));
  add('GET', '/api/plates', () => Object.keys(service.site.plates).map((id) => ({
    id, ...service.site.plates[id],
    history: service.plateHistory(id),
  })));
  add('GET', '/api/plates/:id', (req, url, params) => {
    const plate = service.site.plates[params.id];
    if (!plate) throw new HttpError(404, 'unknown-plate', `未知踏板 ${params.id}`);
    return { id: params.id, ...plate, ...service.plateHistory(params.id) };
  });
  add('GET', '/api/plates/:id/history', (req, url, params) => service.plateHistory(params.id));

  // ---------- 布置 / 参数 / 路径核查 ----------
  add('GET', '/api/layouts', () => ({ active: service.state.activeLayout, records: service.state.layouts }));
  add('POST', '/api/layouts', async (req, url, params, body) => service.registerLayout(body));
  add('POST', '/api/profiles', async (req, url, params, body) => service.addProfile(body));
  add('POST', '/api/paths/evaluate', async (req, url, params, body) => service.matrix(body));
  add('GET', '/api/paths/:routeId/timeline', (req, url, params) => {
    if (!['wheelchair-exit', 'shop-side', 'door-through'].includes(params.routeId)) {
      throw new HttpError(404, 'unknown-route', params.routeId);
    }
    return { routeId: params.routeId, events: service.pathTimeline(params.routeId) };
  });

  // ---------- 预约 ----------
  add('GET', '/api/bookings', (req, url) => {
    const status = url.searchParams.get('status');
    const slot = url.searchParams.get('slot');
    return Object.values(service.state.bookings)
      .filter((b) => (!status || b.status === status) && (!slot || b.slot === slot))
      .map((b) => service.bookingView(b.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  });
  add('POST', '/api/bookings', async (req, url, params, body) => service.createBooking(body));
  add('GET', '/api/bookings/:id', (req, url, params) => {
    const b = service.bookingView(params.id);
    return { ...b, receipts: service.receiptsForBooking(params.id), passage: b.passageId ? service.passageView(service.state.passages[b.passageId]) : null };
  });
  add('POST', '/api/bookings/:id/reports', async (req, url, params, body) => {
    const b = await service.addReport(params.id, body);
    return service.bookingView(b.id);
  });
  add('POST', '/api/bookings/:id/party', async (req, url, params, body) => {
    const b = await service.updateParty(params.id, body);
    return service.bookingView(b.id);
  });
  add('POST', '/api/bookings/:id/evaluate', async (req, url, params) => service.bookingView(params.id).answer);
  add('POST', '/api/bookings/:id/accept', async (req, url, params, body) => service.acceptBooking(params.id, body));
  add('POST', '/api/bookings/:id/entry', async (req, url, params, body) => service.recordEntry(params.id, body));
  add('POST', '/api/bookings/:id/no-entry', async (req, url, params, body) => service.markNoEntry(params.id, body));
  add('POST', '/api/bookings/:id/reschedule', async (req, url, params, body) => service.rescheduleBooking(params.id, body));
  add('POST', '/api/bookings/:id/cancel', async (req, url, params, body) => service.cancelBooking(params.id, body));

  // ---------- 值守点交接 ----------
  add('POST', '/api/passages/:id/transfer', async (req, url, params, body) => service.transferPassage(params.id, body));
  add('POST', '/api/passages/:id/confirm-exit', async (req, url, params, body) => service.confirmExit(params.id, body));
  add('GET', '/api/posts/:id/board', (req, url, params) => {
    const post = service.site.posts.find((p) => p.id === params.id);
    if (!post) throw new HttpError(404, 'unknown-post', `未知值守点 ${params.id}`);
    const passages = Object.values(service.state.passages)
      .filter((p) => p.status === 'in-transit')
      .map((p) => service.passageView(p))
      .filter((p) => p.postBoard.some((x) => x.post.id === post.id) ||
        (post.role === 'corner' && p.acceptedPath?.turnNode === post.node));
    return { post, board: passages };
  });

  // ---------- 检查 ----------
  add('GET', '/api/inspections', () => Object.values(service.state.inspections).sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
  add('POST', '/api/inspections', async (req, url, params, body) => service.createInspection(body));
  add('GET', '/api/inspections/:id', (req, url, params) => {
    const insp = service.state.inspections[params.id];
    if (!insp) throw new HttpError(404, 'unknown-inspection', params.id);
    return insp;
  });
  add('POST', '/api/inspections/:id/complete', async (req, url, params, body) => service.completeInspection(params.id, body));
  add('POST', '/api/inspections/:id/cancel', async (req, url, params, body) => service.cancelInspection(params.id, body));

  // ---------- 现场报告 ----------
  add('GET', '/api/field-reports', () => Object.values(service.state.fieldReports).sort((a, b) => a.at.localeCompare(b.at)));
  add('POST', '/api/field-reports', async (req, url, params, body) => service.addFieldReport(body));
  add('POST', '/api/field-reports/:id/clear', async (req, url, params) => service.clearFieldReport(params.id));

  // ---------- 切换 ----------
  add('GET', '/api/switch', () => Object.values(service.state.switches).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((sw) => service.switchView(sw.id)));
  add('POST', '/api/switch', async (req, url, params, body) => service.createSwitch(body));
  add('GET', '/api/switch/:id', (req, url, params) => service.switchView(params.id));
  add('POST', '/api/switch/:id/activate', async (req, url, params, body) => service.activateSwitch(params.id, body));

  // ---------- 回执 / 交班 ----------
  add('GET', '/api/receipts', (req, url) => {
    const booking = url.searchParams.get('booking');
    return Object.values(service.state.receipts)
      .filter((r) => !booking || r.bookingId === booking)
      .sort((a, b) => a.at.localeCompare(b.at));
  });
  add('GET', '/api/receipts/:id', (req, url, params) => {
    const r = service.state.receipts[params.id];
    if (!r) throw new HttpError(404, 'unknown-receipt', params.id);
    return r;
  });
  add('GET', '/api/handover', (req, url) => service.buildHandover({ shift: url.searchParams.get('shift') ?? undefined }));
  add('POST', '/api/shifts/handover', async (req, url, params, body) => service.createHandover(body));
  add('GET', '/api/handovers', () => Object.values(service.state.handovers).sort((a, b) => b.at.localeCompare(a.at)));

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname.replace(/\/+$/, '') || '/';
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' });
        return res.end();
      }
      if (pathname === '/' || pathname === '/api') {
        return sendJson(res, 200, {
          service: 'temporary-access-ramp',
          endpoints: ['/api/health', '/api/site', '/api/devices', '/api/observations', '/api/layouts', '/api/bookings', '/api/paths/evaluate', '/api/inspections', '/api/switch', '/api/handover', '/api/receipts', '/api/events'],
          docs: '见 README.md「服务 API」',
        });
      }
      const route = routes.find((r) => r.method === req.method && compile(r.pattern)(pathname) !== null);
      if (!route) throw new HttpError(404, 'not-found', `没有这个接口: ${req.method} ${pathname}`);
      const params = compile(route.pattern)(pathname);
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      const result = await route.handler(req, url, params, body);
      if (result !== undefined) sendJson(res, 200, result);
      else res.end();
    } catch (error) {
      if (error instanceof HttpError) return sendJson(res, error.status, { error: { code: error.code, message: error.message, details: error.details ?? null } });
      if (error instanceof DomainError) return sendJson(res, 409, { error: { code: error.code, message: error.message, details: error.details ?? null } });
      service.logger?.('http error', error);
      return sendJson(res, 500, { error: { code: 'internal', message: error.message } });
    }
  });

  return server;
}

export async function listenHttp(server, port = 0, host = '127.0.0.1') {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return server.address().port;
}
