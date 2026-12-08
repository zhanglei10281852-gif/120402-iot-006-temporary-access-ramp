import { randomUUID } from 'node:crypto';
import { JsonlStore, createInitialState, reduceEvent, newEntityId } from './store.mjs';
import {
  DomainError, DECISION, ROUTE_IDS, ROUTE_LABELS, buildSite, resolveProfile,
  segmentsOfLayout, resolveRoute, evaluateRoute, evaluateBypass,
  platePlacementEvidence, evaluateSwitchScope, segmentKeysOfEvaluation,
  evaluateReturnCut, recommendSafeWait, nextSlot, witnessAt,
} from './domain.mjs';

const iso = (ms) => new Date(ms).toISOString();

export class RampService {
  constructor({ dataDir, inventory, ops = {}, clock = () => Date.now(), logger = console.error }) {
    this.dataDir = dataDir;
    this.store = new JsonlStore(dataDir);
    this.site = buildSite(inventory, ops);
    this.clock = clock;
    this.logger = logger;
    this.state = createInitialState(this.site);
    this.eventLog = [];
    this.gateway = null;
    this._commitChain = Promise.resolve();
    this._ingestChain = Promise.resolve();
    this._segStatus = new Map();
  }

  async init() {
    await this.store.init();
    const events = await this.store.readAll();
    for (const event of events) {
      this.state = reduceEvent(this.state, event);
      this.eventLog.push(event);
    }
    for (const pe of this.state.pathEvents) {
      if (pe.segmentId) this._segStatus.set(pe.segmentId, pe.transition === 'reopened' ? 'open' : 'restricted');
    }
    return this;
  }

  setGateway(gateway) { this.gateway = gateway; }

  // ---------- 事件提交（串行，保证 seq 与归约顺序） ----------
  commit(type, payload) {
    const run = this._commitChain.then(async () => {
      const seq = this.state.ledgerSeq + 1;
      const event = { seq, id: randomUUID(), at: iso(this.clock()), type, payload };
      await this.store.append(event);
      this.state = reduceEvent(this.state, event);
      this.eventLog.push(event);
      return event;
    });
    this._commitChain = run.then(() => {}, (error) => { this.logger?.('commit failed', error); });
    return run;
  }

  // ---------- 设备连接与帧 ----------
  async handleConnection({ connId, remote }) {
    await this.commit('connection-opened', { connId, remote });
  }

  handleFrame(args) {
    const run = this._ingestChain.then(() => this._ingestFrameInner(args));
    this._ingestChain = run.catch((error) => { this.logger?.('ingest failed', error); });
    return run;
  }

  async _ingestFrameInner({ connId, frame, receivedAt }) {
    const inspectionId = frame?.request && this.state.inspections[frame.request] ? frame.request : null;
    await this.commit('device-frame', { connId, frame, receivedAt, inspectionId });
    if (frame?.kind === 'hello') {
      await this.commit('connection-hello', {
        connId, device: frame.device, boot: frame.boot, site_error_ms: frame.site_error_ms,
      });
    }
    if (frame?.request && this.state.inspections[frame.request]) {
      const inspection = this.state.inspections[frame.request];
      inspection.readbacks = [...(inspection.readbacks ?? []), { at: receivedAt ?? iso(this.clock()), frame }];
      if (inspection.status === 'created') inspection.status = 'running';
      await this.commit('inspection-upsert', { inspection });
    }
    await this.detectPathTransitions();
  }

  async handleDisconnect({ connId, abrupt }) {
    await this.commit('connection-closed', { connId, abrupt });
  }

  async sendDeviceCommand(connId, packet) {
    if (!this.gateway) throw new DomainError('no-gateway', '设备网关未启动');
    return this.gateway.send(connId, packet);
  }

  // ---------- 路径状态迁移（失压/恢复 -> 限制事件，供回执后查） ----------
  segmentReasons(ev) {
    const reasons = [];
    if (!ev.load) reasons.push('压力点无载荷上报');
    else if (!ev.bearing) reasons.push(`前后支点未同时受力（前 ${ev.front_n}N / 后 ${ev.rear_n}N，阈值 ${this.site.thresholds.supportMinN}N）`);
    if (!ev.tilt) reasons.push('无有效倾角测量（旧角度补报不计）');
    else if (!ev.tiltSupported) reasons.push(`倾角 ${ev.millidegree}mdeg 未获同步受力支持或坡度超限`);
    return reasons;
  }

  async detectPathTransitions() {
    const layoutId = this.state.activeLayout;
    if (!layoutId || !this.site.layouts[layoutId]) return;
    for (const seg of segmentsOfLayout(layoutId, this.site)) {
      const ev = platePlacementEvidence(this.state, seg.plate, seg.layout, this.site);
      const status = ev.ready ? 'open' : ev.tilt || ev.load ? 'restricted' : 'unknown';
      const prev = this._segStatus.get(seg.segmentId) ?? 'unknown';
      if (status === prev) continue;
      this._segStatus.set(seg.segmentId, status);
      if (status === 'unknown') continue;
      const transition = status === 'open' ? 'reopened' : 'restricted';
      const pathIds = ROUTE_IDS.filter((rid) => resolveRoute(rid, layoutId, this.site).segments.some((s) => s.segmentId === seg.segmentId));
      await this.commit('path-transition', {
        event: {
          id: newEntityId('PE'),
          at: iso(this.clock()),
          transition,
          kind: 'segment-evidence',
          segmentId: seg.segmentId,
          pathIds,
          layout: layoutId,
          plate: seg.plate,
          placement: seg.layout,
          reasons: transition === 'restricted' ? this.segmentReasons(ev) : ['前后支点受力与倾角复核恢复'],
          evidence: { load: ev.loadRef, tilt: ev.tiltRef },
        },
      });
    }
  }

  // ---------- 值班员：布置与参数 ----------
  async registerLayout(input) {
    const layout = input.layout;
    if (!this.site.layouts[layout]) throw new DomainError('unknown-layout', `未知摆位 ${layout}`, { known: Object.keys(this.site.layouts) });
    const record = {
      id: newEntityId('LAY'),
      layout,
      officer: input.officer ?? '值班员',
      shift: input.shift ?? null,
      note: input.note ?? '',
      at: iso(this.clock()),
    };
    await this.commit('layout-registered', { record });
    await this.detectPathTransitions();
    return record;
  }

  async addProfile(input) {
    const id = String(input.id ?? '').trim();
    const min = Number(input.min_clear_mm);
    const turn = Number(input.turn_mm);
    if (!id || !Number.isFinite(min) || !Number.isFinite(turn) || min <= 0 || turn <= 0) {
      throw new DomainError('bad-profile', 'profile 需要 id 与正的 min_clear_mm/turn_mm');
    }
    const profile = { id, label: input.label ?? id, min_clear_mm: min, turn_mm: turn, addedBy: input.officer ?? '值班员', at: iso(this.clock()) };
    await this.commit('profile-added', { profile });
    return profile;
  }

  matrix({ profileId = 'chair-a', profile = null, layout = null } = {}) {
    const layoutId = layout ?? this.state.activeLayout;
    if (!layoutId) throw new DomainError('no-layout', '尚未登记任何坡道布置');
    const resolved = resolveProfile(profileId, profile, this.state.profiles, this.site);
    const routes = ROUTE_IDS.map((routeId) => evaluateRoute({ routeId, layoutId, profile: resolved, state: this.state, site: this.site }));
    const bypasses = this.site.bypasses.map((b) => evaluateBypass(b, resolved, this.state));
    return { layout: layoutId, profile: resolved, routes, bypasses, thresholds: this.site.thresholds };
  }

  // ---------- 预约 ----------
  async createBooking(input) {
    const kind = input.kind ?? 'wheelchair';
    const route = input.route ?? (kind === 'wheelchair' ? 'wheelchair-exit' : 'door-through');
    if (!ROUTE_IDS.includes(route)) throw new DomainError('unknown-route', `未知路径 ${route}`);
    const profileId = input.profileId ?? (kind === 'wheelchair' ? 'chair-a' : 'cart');
    resolveProfile(profileId, input.profile ?? null, this.state.profiles, this.site);
    const booking = {
      id: input.id ?? newEntityId('B'),
      kind,
      route,
      profileId,
      profile: input.profile ?? null,
      slot: input.slot ?? this.site.slots[0] ?? '09:00',
      party: {
        wheelchairs: Number(input.wheelchairs ?? (kind === 'wheelchair' ? 1 : 0)),
        companions: Number(input.companions ?? 0),
        carts: Number(input.carts ?? (kind === 'unload' ? 1 : 0)),
        people: Number(input.people ?? 0),
      },
      contact: input.contact ?? null,
      note: input.note ?? '',
      status: 'waiting', // waiting | accepted | in-transit | exited | no-entry | cancelled
      reports: [{ at: iso(this.clock()), source: input.report_source ?? '登记', reporter: input.reporter ?? null }],
      duplicateOf: input.duplicateOf ?? null,
      rescheduleHistory: [],
      noEntry: null,
      acceptedPath: null,
      passageId: null,
      receiptIds: [],
      createdAt: iso(this.clock()),
      updatedAt: iso(this.clock()),
    };
    if (this.state.bookings[booking.id]) throw new DomainError('duplicate-booking', `预约号已存在 ${booking.id}`);
    await this.commit('booking-created', { booking });
    return booking;
  }

  async addReport(id, input = {}) {
    const b = this.requireBooking(id);
    b.reports = [...b.reports, { at: iso(this.clock()), source: input.source ?? '再次来电/来店', reporter: input.reporter ?? null }];
    b.updatedAt = iso(this.clock());
    await this.commit('booking-updated', { booking: b, change: 'repeat-report' });
    return b;
  }

  async updateParty(id, input = {}) {
    const b = this.requireBooking(id);
    b.party = {
      ...b.party,
      companions: input.companions != null ? Number(input.companions) : b.party.companions,
      wheelchairs: input.wheelchairs != null ? Number(input.wheelchairs) : b.party.wheelchairs,
      carts: input.carts != null ? Number(input.carts) : b.party.carts,
      people: input.people != null ? Number(input.people) : b.party.people,
    };
    b.updatedAt = iso(this.clock());
    await this.commit('booking-updated', { booking: b, change: 'party' });
    return b;
  }

  requireBooking(id) {
    const b = this.state.bookings[id];
    if (!b) throw new DomainError('unknown-booking', `预约不存在 ${id}`, { id });
    return b;
  }

  activeSwitch(now = this.clock()) {
    const open = Object.values(this.state.switches)
      .filter((sw) => sw.status === 'open')
      .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0];
    if (!open) return null;
    const w = open.window ?? {};
    const windowActive = (w.start_at == null || now >= Number(w.start_at)) && (w.end_at == null || now <= Number(w.end_at));
    return { ...open, windowActive };
  }

  operationalBlockers(booking, evaluation, now) {
    const blockers = [];
    const segKeys = new Set(segmentKeysOfEvaluation(evaluation));
    for (const r of Object.values(this.state.fieldReports)) {
      if (r.status !== 'active' || r.type !== 'aisle-encroachment') continue;
      const ap = r.applies_to ?? {};
      if (ap.allRoutes || ap.pathId === evaluation.routeId || (ap.segmentId && segKeys.has(ap.segmentId))) {
        blockers.push({ code: 'encroachment', message: r.note || '现场报告通道被挪用', reportId: r.id });
      }
    }
    for (const other of Object.values(this.state.bookings)) {
      if (other.id === booking.id) continue;
      if (!['accepted', 'in-transit'].includes(other.status)) continue;
      if (other.slot !== booking.slot || !other.acceptedPath) continue;
      const otherKeys = new Set(other.acceptedPath.segmentIds ?? []);
      const shared = [...segKeys].filter((k) => otherKeys.has(k));
      if (shared.length) {
        blockers.push({
          code: 'segment-occupied',
          message: `${other.id}（${other.kind === 'wheelchair' ? '轮椅' : '卸货'}）已在同一时段受理并占用共享板段`,
          bookingId: other.id, shared,
        });
      }
    }
    const sw = this.activeSwitch(now);
    if (sw && sw.old_policy === 'hold' && sw.windowActive && evaluation.layout === sw.from) {
      blockers.push({ code: 'switch-window', message: `切换时段 ${sw.id} 预留作业，旧摆位暂停新受理`, switchId: sw.id });
    }
    return blockers;
  }

  // 值班员看到的“下一次答复”：把传感器真相、完整路径核查、切换确认范围、作业占用/绕行合成一个决定。
  answerForBooking(booking, now = this.clock()) {
    const profile = resolveProfile(booking.profileId, booking.profile, this.state.profiles, this.site);
    const base = { bookingId: booking.id, slot: booking.slot, profile, at: iso(now) };

    if (booking.status === 'cancelled') {
      return { ...base, decision: DECISION.DONE, reason: '预约已取消', candidates: [], blockers: [] };
    }
    if (booking.status === 'exited') {
      return { ...base, decision: DECISION.DONE, reason: '乘客/车次已由转角值守点确认完成', candidates: [], blockers: [] };
    }
    if (booking.status === 'in-transit') {
      return this.handoverAnswer(booking, now);
    }
    if (booking.status === 'no-entry') {
      return {
        ...base, decision: DECISION.WAIT,
        reason: '已查实未进入，可由值班员改排下个时段（承诺保留）',
        nextSlot: nextSlot(booking.slot, this.site.slots), candidates: [], blockers: [{ code: 'no-entry', message: '现场核查没有进入' }],
      };
    }
    if (booking.status === 'accepted') {
      return { ...base, decision: 'accepted', reason: '已受理，等待起点值守点登记进入', acceptedPath: booking.acceptedPath, candidates: [], blockers: [] };
    }

    const candidates = [];
    const layoutId = this.state.activeLayout;
    if (layoutId) {
      const evaluation = evaluateRoute({ routeId: booking.route, layoutId, profile, state: this.state, site: this.site });
      const operational = this.operationalBlockers(booking, evaluation, now);
      candidates.push({ kind: 'primary', label: `当前登记摆位 ${layoutId}`, layout: layoutId, evaluation, operational });
    }

    const sw = this.activeSwitch(now);
    if (sw && sw.to !== layoutId) {
      const evaluation = evaluateRoute({ routeId: booking.route, layoutId: sw.to, profile, state: this.state, site: this.site });
      const scope = evaluateSwitchScope(sw, this.state, this.site);
      const operational = this.operationalBlockers(booking, evaluation, now);
      const scopeBlockers = scope.complete ? [] : scope.checks.filter((c) => !c.ok).map((c) => ({ code: 'switch-scope', message: c.detail, check: c.code }));
      candidates.push({ kind: 'switch-target', label: `切换目标摆位 ${sw.to}（${sw.id}）`, switchId: sw.id, windowActive: sw.windowActive, layout: sw.to, evaluation, scope, operational: [...operational, ...scopeBlockers] });
    }

    for (const bypass of this.site.bypasses) {
      const b = evaluateBypass(bypass, profile, this.state);
      if (b.from === (layoutId ? resolveRoute(booking.route, layoutId, this.site).from : 'front')) {
        candidates.push({ kind: 'bypass', label: `绕行 ${bypass.id}`, bypass: b, operational: [] });
      }
    }

    const allBlockers = candidates.flatMap((c) => [
      ...(c.evaluation?.blockers ?? []).map((x) => ({ ...x, candidate: c.kind })),
      ...(c.operational ?? []).map((x) => ({ ...x, candidate: c.kind })),
      ...(c.bypass?.blockers ?? []).map((x) => ({ ...x, candidate: 'bypass' })),
    ]);

    const chosen = candidates.find((c) => {
      if (c.bypass) return c.bypass.status === 'qualified';
      return c.evaluation.status === 'qualified' && c.operational.length === 0;
    });

    const decision = chosen ? DECISION.ACCEPT : DECISION.WAIT;
    const message = chosen
      ? `可按${chosen.kind === 'bypass' ? `绕行线 ${chosen.bypass.bypassId}` : `${chosen.label} 的 ${ROUTE_LABELS[booking.route]}`}受理`
      : this.waitReason(allBlockers);

    return { ...base, decision, message, chosen: chosen ? this.chosenDescriptor(chosen) : null, candidates, blockers: allBlockers, switch: sw ? { id: sw.id, from: sw.from, to: sw.to, mode: sw.mode, window: sw.window, windowActive: sw.windowActive, old_policy: sw.old_policy } : null };
  }

  waitReason(blockers) {
    if (!blockers.length) return '证据尚未齐备，暂不受理，等候区承诺保留';
    const codes = [...new Set(blockers.map((b) => b.code))];
    const map = {
      'turn-space': '转角平台转向半径不满足该轮椅',
      'clear-width': '活动板净宽不满足通行参数',
      bearing: '踏板前后支点未同时确认受力',
      tilt: '倾角缺乏同步受力支持或坡度超限',
      encroachment: '通道被作业/堆货挪用',
      'segment-occupied': '共享板段被同班次已受理行程占用',
      'switch-scope': '新摆位确认范围尚未完成',
      'bypass-occupied': '旁边绕行线不可用',
      'bypass-turn': '绕行转向半径不足',
      'bypass-clear': '绕行净宽不足',
      'switch-window': '切换作业时段内暂停旧摆位受理',
    };
    return codes.map((c) => map[c] ?? c).join('；') + '。承诺保留，证据变化后答复自动更新。';
  }

  chosenDescriptor(c) {
    if (c.bypass) {
      return { kind: 'bypass', bypassId: c.bypass.bypassId, routeId: null, layout: null, segmentIds: [`bypass:${c.bypass.bypassId}`], turnNode: c.bypass.to, label: c.bypass.label };
    }
    const ev = c.evaluation;
    return {
      kind: c.kind,
      routeId: ev.routeId,
      layout: ev.layout,
      segmentIds: segmentKeysOfEvaluation(ev),
      turnNode: ev.resolved.turnNode,
      label: c.label,
    };
  }

  handoverAnswer(booking, now) {
    const passage = this.state.passages[booking.passageId];
    const view = this.passageView(passage, now);
    return {
      decision: DECISION.HANDOVER,
      reason: '乘客/车次已进入路径，停止新受理不替代在途交接',
      passage: view,
      message: `在途交接中：安全落点 ${view.safeWait?.location ?? '待定'}；回程方向${view.returnCut.cut ? '已切断' : '保持'}`,
      candidates: [], blockers: [],
    };
  }

  passageView(passage, now = this.clock()) {
    if (!passage) return null;
    const booking = this.state.bookings[passage.bookingId];
    const returnCut = evaluateReturnCut(passage, this.state, this.site);
    const safeWait = recommendSafeWait(passage, this.site);
    const postBoard = this.site.posts.map((p) => ({ post: p, checkpoints: (passage.checkpoints ?? []).filter((c) => c.postId === p.id) }));
    return { ...passage, bookingStatus: booking?.status, returnCut, safeWait, postBoard };
  }

  bookingView(id) {
    const b = this.requireBooking(id);
    return { ...b, answer: this.answerForBooking(b) };
  }

  // ---------- 受理 / 进入 / 值守点 / 改期 ----------
  async acceptBooking(id, input = {}) {
    const b = this.requireBooking(id);
    if (b.status !== 'waiting') {
      if (b.status === 'accepted') return { booking: this.bookingView(id), already: true };
      throw new DomainError('bad-status', `预约当前状态 ${b.status}，不能受理`, { status: b.status });
    }
    const answer = this.answerForBooking(b);
    if (answer.decision !== DECISION.ACCEPT || !answer.chosen) {
      throw new DomainError('not-eligible', '当前观测与作业条件不支持受理该路径', { answer });
    }
    const chosen = answer.chosen;
    let evaluation = null;
    if (chosen.kind !== 'bypass') {
      const profile = resolveProfile(b.profileId, b.profile, this.state.profiles, this.site);
      evaluation = evaluateRoute({ routeId: b.route, layoutId: chosen.layout, profile, state: this.state, site: this.site });
      if (evaluation.status !== 'qualified' || answer.blockers.some((x) => ['encroachment', 'segment-occupied', 'switch-window'].includes(x.code))) {
        throw new DomainError('not-eligible', '受理前复核发现路径不再合格', { answer: this.answerForBooking(b) });
      }
    }
    const receipt = this.issueReceipt({
      kind: 'accept', booking: b, chosen, evaluation,
      officer: input.officer ?? '值班员', note: input.note ?? '',
    });
    b.status = 'accepted';
    b.acceptedPath = {
      routeId: chosen.routeId,
      layout: chosen.layout,
      kind: chosen.kind,
      bypassId: chosen.bypassId ?? null,
      segmentIds: chosen.segmentIds,
      turnNode: chosen.turnNode ?? null,
      at: iso(this.clock()),
      receiptId: receipt.id,
    };
    b.receiptIds = [...b.receiptIds, receipt.id];
    b.updatedAt = iso(this.clock());
    await this.commit('receipt-issued', { receipt });
    await this.commit('booking-updated', { booking: b, change: 'accepted' });
    return { booking: this.bookingView(id), receipt };
  }

  issueReceipt({ kind, booking, chosen, evaluation, officer, note }) {
    const profile = resolveProfile(booking.profileId, booking.profile, this.state.profiles, this.site);
    const snapshotChecks = evaluation
      ? evaluation.checks.map((c) => ({
        code: c.code, label: c.label, ok: c.ok, required: c.required ?? null, actual: c.actual ?? null,
        evidence: c.evidence ?? null, detail: c.detail,
      }))
      : [];
    const obsRefs = [];
    if (evaluation) {
      for (const segEv of evaluation.evidenceBySegment ?? []) {
        if (segEv.loadRef) obsRefs.push(segEv.loadRef);
        if (segEv.tiltRef) obsRefs.push(segEv.tiltRef);
      }
    }
    return {
      id: newEntityId('RCP'),
      kind, // accept | entry | exit
      at: iso(this.clock()),
      bookingId: booking.id,
      bookingKind: booking.kind,
      slot: booking.slot,
      officer: officer ?? null,
      note: note ?? '',
      path: chosen ? { ...chosen } : null,
      profile: { id: profile.id, label: profile.label, min_clear_mm: profile.min_clear_mm, turn_mm: profile.turn_mm },
      checks: snapshotChecks,
      observations: obsRefs,
      // 回执是当时所见的不可变快照；之后路径受限只写 pathEvents，不改本回执。
      immutable: true,
    };
  }

  async recordEntry(id, input = {}) {
    const b = this.requireBooking(id);
    if (b.status !== 'accepted') {
      throw new DomainError('bad-status', `预约状态为 ${b.status}，需先受理并在起点登记进入`, { status: b.status });
    }
    const post = this.site.posts.find((p) => p.id === input.post);
    if (!post) throw new DomainError('unknown-post', `未知值守点 ${input.post}`);
    if (post.role !== 'start') throw new DomainError('post-role', '进入登记只能在起点值守点办理');
    const passage = {
      id: newEntityId('PSG'),
      bookingId: b.id,
      status: 'in-transit',
      createdAt: iso(this.clock()),
      acceptedPath: { ...b.acceptedPath },
      checkpoints: [{ at: iso(this.clock()), action: 'entry', postId: post.id, postName: post.name, witness: input.witness ?? null, counterDevice: input.counter_device ?? null }],
    };
    const profile = resolveProfile(b.profileId, b.profile, this.state.profiles, this.site);
    const evaluation = b.acceptedPath?.routeId
      ? evaluateRoute({ routeId: b.acceptedPath.routeId, layoutId: b.acceptedPath.layout, profile, state: this.state, site: this.site })
      : null;
    const receipt = this.issueReceipt({ kind: 'entry', booking: b, chosen: b.acceptedPath, evaluation, officer: input.witness ?? post.name, note: '起点值守点登记进入' });
    passage.entryReceiptId = receipt.id;
    b.status = 'in-transit';
    b.passageId = passage.id;
    b.receiptIds = [...b.receiptIds, receipt.id];
    b.updatedAt = iso(this.clock());
    await this.commit('receipt-issued', { receipt });
    await this.commit('passage-upsert', { passage });
    await this.commit('booking-updated', { booking: b, change: 'entered' });
    return { passage: this.passageView(passage), receipt, booking: this.bookingView(id) };
  }

  async transferPassage(passageId, input = {}) {
    const passage = this.state.passages[passageId];
    if (!passage) throw new DomainError('unknown-passage', `通行记录不存在 ${passageId}`);
    const post = this.site.posts.find((p) => p.id === input.to_post);
    if (!post) throw new DomainError('unknown-post', `未知值守点 ${input.to_post}`);
    passage.checkpoints = [...(passage.checkpoints ?? []), {
      at: iso(this.clock()), action: 'transfer', postId: post.id, postName: post.name,
      witness: input.witness ?? null, fromPost: input.from_post ?? passage.checkpoints.at(-1)?.postId ?? null,
    }];
    await this.commit('passage-upsert', { passage });
    const b = this.requireBooking(passage.bookingId);
    b.updatedAt = iso(this.clock());
    await this.commit('booking-updated', { booking: b, change: 'post-transfer' });
    return { passage: this.passageView(passage), post };
  }

  async confirmExit(passageId, input = {}) {
    const passage = this.state.passages[passageId];
    if (!passage) throw new DomainError('unknown-passage', `通行记录不存在 ${passageId}`);
    const post = this.site.posts.find((p) => p.id === input.post);
    if (!post) throw new DomainError('unknown-post', `未知值守点 ${input.post}`);
    const turnNode = passage.acceptedPath?.turnNode;
    if (post.role !== 'corner' || (turnNode && post.node !== turnNode)) {
      throw new DomainError('corner-only', '只有守在转角的值守点可以确认轮椅/乘客已经出来；起点承诺需随行到转角点', {
        post: post.id, role: post.role, expectedCornerNode: turnNode,
      });
    }
    passage.status = 'exited';
    passage.checkpoints = [...(passage.checkpoints ?? []), {
      at: iso(this.clock()), action: 'exit-confirm', postId: post.id, postName: post.name, witness: input.witness ?? null,
    }];
    const b = this.requireBooking(passage.bookingId);
    const profile = resolveProfile(b.profileId, b.profile, this.state.profiles, this.site);
    const evaluation = evaluateRoute({ routeId: b.acceptedPath.routeId, layoutId: b.acceptedPath.layout, profile, state: this.state, site: this.site });
    const receipt = this.issueReceipt({ kind: 'exit', booking: b, chosen: b.acceptedPath, evaluation, officer: input.witness ?? post.name, note: `${post.name}确认已出来` });
    passage.exitReceiptId = receipt.id;
    b.status = 'exited';
    b.exitedAt = iso(this.clock());
    b.receiptIds = [...b.receiptIds, receipt.id];
    b.updatedAt = iso(this.clock());
    await this.commit('receipt-issued', { receipt });
    await this.commit('passage-upsert', { passage });
    await this.commit('booking-updated', { booking: b, change: 'exited' });
    return { passage: this.passageView(passage), receipt, booking: this.bookingView(b.id) };
  }

  async markNoEntry(id, input = {}) {
    const b = this.requireBooking(id);
    if (b.status === 'in-transit' || b.status === 'exited') {
      throw new DomainError('bad-status', '已进入/已完成的车次不能登记为未进入');
    }
    const post = this.site.posts.find((p) => p.id === input.post) ?? this.site.posts.find((p) => p.role === 'start');
    b.status = 'no-entry';
    b.noEntry = { at: iso(this.clock()), postId: post?.id ?? null, verifiedBy: input.verified_by ?? input.officer ?? '值守员', note: input.note ?? '' };
    b.updatedAt = iso(this.clock());
    await this.commit('booking-updated', { booking: b, change: 'no-entry' });
    return this.bookingView(id);
  }

  async rescheduleBooking(id, input = {}) {
    const b = this.requireBooking(id);
    if (b.status === 'in-transit') throw new DomainError('in-transit-handover', '在途乘客不能直接改期，须先完成值守点交接');
    if (b.status === 'exited' || b.status === 'cancelled') throw new DomainError('bad-status', `状态 ${b.status} 不可改期`);
    const target = input.slot ?? nextSlot(b.slot, this.site.slots);
    if (!target) throw new DomainError('bad-slot', `无法确定下个时段（当前 ${b.slot}）`);
    b.rescheduleHistory = [...(b.rescheduleHistory ?? []), { from: b.slot, to: target, at: iso(this.clock()), by: input.officer ?? '值班员', reason: input.reason ?? '' }];
    b.slot = target;
    if (b.status === 'no-entry' || b.status === 'accepted') b.status = 'waiting';
    b.updatedAt = iso(this.clock());
    await this.commit('booking-updated', { booking: b, change: 'rescheduled' });
    return this.bookingView(id);
  }

  async cancelBooking(id, input = {}) {
    const b = this.requireBooking(id);
    if (b.status === 'in-transit') throw new DomainError('in-transit-handover', '在途行程不能取消，只能交接');
    b.status = 'cancelled';
    b.cancelReason = input.reason ?? '';
    b.updatedAt = iso(this.clock());
    await this.commit('booking-updated', { booking: b, change: 'cancelled' });
    return b;
  }

  // ---------- 检查（台架指令 + 复查中断） ----------
  findConnection({ connId, device, boot }) {
    if (connId) return this.state.connections[connId] ?? null;
    const open = Object.values(this.state.connections)
      .filter((c) => !c.closedAt)
      .filter((c) => (device == null || c.device === device) && (boot == null || c.boot === boot));
    return open.sort((a, b) => (b.helloAt ?? '').localeCompare(a.helloAt ?? ''))[0] ?? null;
  }

  async createInspection(input = {}) {
    const conn = this.findConnection(input.target ?? {});
    if (!conn) throw new DomainError('device-not-connected', '没有找到可下发检查动作的在线设备/台架连接', { target: input.target ?? null });
    const inspection = {
      id: newEntityId('INS'),
      plate: input.plate ?? null,
      action: input.action ?? null,
      scope: input.scope ?? {},
      expectWitness: input.expect_witness ?? null,
      reason: input.reason ?? '',
      requester: input.requester ?? '值班员',
      targetConnId: conn.id,
      targetDevice: conn.device,
      targetBoot: conn.boot,
      status: 'running',
      readbacks: [],
      commandSent: false,
      createdAt: iso(this.clock()),
      completedAt: null,
    };
    await this.commit('connection-channel', { connId: conn.id, channel: 'bench' });
    await this.commit('inspection-upsert', { inspection });
    if (inspection.action) {
      await this.sendDeviceCommand(conn.id, { action: inspection.action, request: inspection.id, ...(input.command ?? {}) });
      inspection.commandSent = true;
      await this.commit('inspection-upsert', { inspection });
    }
    return inspection;
  }

  async completeInspection(id, input = {}) {
    const insp = this.state.inspections[id];
    if (!insp) throw new DomainError('unknown-inspection', `检查不存在 ${id}`);
    insp.status = 'completed';
    insp.completedAt = iso(this.clock());
    insp.completedBy = input.by ?? '值班员';
    insp.note = input.note ?? insp.note ?? '';
    await this.commit('inspection-upsert', { inspection: insp });
    return insp;
  }

  async cancelInspection(id, input = {}) {
    const insp = this.state.inspections[id];
    if (!insp) throw new DomainError('unknown-inspection', `检查不存在 ${id}`);
    insp.status = 'interrupted';
    insp.interruptedAt = iso(this.clock());
    insp.interruptReason = input.reason ?? '复查中途停止';
    await this.commit('inspection-upsert', { inspection: insp });
    return insp;
  }

  // ---------- 现场报告 / 见证 / 绕行 ----------
  async addFieldReport(input = {}) {
    const report = {
      id: newEntityId('RPT'),
      type: input.type ?? 'work-note',
      at: iso(this.clock()),
      reporter: input.reporter ?? '值班员',
      status: 'active',
      note: input.note ?? '',
      location: input.location ?? null,
      applies_to: input.applies_to ?? null,
      bypassId: input.bypassId ?? null,
      payload: input.payload ?? null,
    };
    await this.commit('field-report-upsert', { report });
    if (report.type === 'bypass-status' && report.bypassId) {
      await this.commit('bypass-override', { bypassId: report.bypassId, available: input.available !== false, reason: report.note });
    }
    if (report.type === 'staff-witness' && input.point) {
      const witness = {
        id: newEntityId('WIT'),
        source: 'officer',
        at: report.at,
        point: input.point,
        placement: input.placement ?? null,
        witness: input.witness ?? report.reporter,
        checks: input.checks ?? null,
        reference: input.reference ?? report.id,
        inspectionId: input.inspectionId ?? null,
        reportId: report.id,
        confirmed: true,
      };
      await this.commit('witness-added', { witness });
      report.witnessId = witness.id;
      await this.commit('field-report-upsert', { report });
    }
    return report;
  }

  async clearFieldReport(id) {
    const r = this.state.fieldReports[id];
    if (!r) throw new DomainError('unknown-report', `现场报告不存在 ${id}`);
    r.status = 'cleared';
    r.clearedAt = iso(this.clock());
    await this.commit('field-report-upsert', { report: r });
    if (r.type === 'bypass-status' && r.bypassId) {
      await this.commit('bypass-override', { bypassId: r.bypassId, available: true, reason: '报告解除' });
    }
    return r;
  }

  // ---------- 切换决定 + 新确认范围 ----------
  async createSwitch(input = {}) {
    if (!this.site.layouts[input.from] || !this.site.layouts[input.to]) {
      throw new DomainError('unknown-layout', '切换的 from/to 必须是 inventory 中登记的摆位');
    }
    if (input.from === input.to) throw new DomainError('bad-switch', '切换前后摆位不能相同');
    const now = this.clock();
    const sw = {
      id: newEntityId('SW'),
      from: input.from,
      to: input.to,
      mode: input.mode ?? 'planned', // early = 值班员提前拿短板替换
      officer: input.officer ?? '值班员',
      note: input.note ?? '',
      window: {
        start_at: input.window?.start_at ?? now,
        end_at: input.window?.end_at ?? now + 30 * 60 * 1000,
      },
      scope: {
        field_bearing: input.scope?.field_bearing !== false,
        tilt: input.scope?.tilt !== false,
        witness_points: input.scope?.witness_points ?? [],
      },
      old_policy: input.old_policy ?? 'keep-verified',
      status: 'open',
      createdAt: iso(now),
      activatedAt: null,
    };
    await this.commit('switch-upsert', { switch: sw });
    return this.switchView(sw.id);
  }

  switchView(id) {
    const sw = this.state.switches[id];
    if (!sw) throw new DomainError('unknown-switch', `切换记录不存在 ${id}`);
    return { switch: sw, scope: evaluateSwitchScope(sw, this.state, this.site) };
  }

  async activateSwitch(id, input = {}) {
    const view = this.switchView(id);
    if (view.switch.status !== 'open') throw new DomainError('bad-status', `切换 ${id} 状态为 ${view.switch.status}`);
    if (!view.scope.complete) {
      throw new DomainError('scope-incomplete', '新摆位确认范围尚未完成，不能启用并改变对两批人的答复', {
        missing: view.scope.checks.filter((c) => !c.ok).map((c) => ({ code: c.code, detail: c.detail, required: c.required ?? null, actual: c.actual ?? null })),
      });
    }
    view.switch.status = 'activated';
    view.switch.activatedAt = iso(this.clock());
    view.switch.activatedBy = input.officer ?? '值班员';
    await this.commit('switch-upsert', { switch: view.switch });
    const record = {
      id: newEntityId('LAY'),
      layout: view.switch.to,
      officer: input.officer ?? view.switch.officer,
      shift: input.shift ?? null,
      note: `切换 ${view.switch.id} 确认范围完成后启用（${view.switch.mode}）`,
      switchId: id,
      at: iso(this.clock()),
    };
    await this.commit('layout-registered', { record });
    await this.detectPathTransitions();
    return this.switchView(id);
  }

  // ---------- 交班包 ----------
  buildHandover(input = {}) {
    const now = this.clock();
    const layoutId = this.state.activeLayout;
    const profiles = Object.values(this.state.profiles);
    const pathBoard = {};
    if (layoutId) {
      for (const routeId of ROUTE_IDS) {
        pathBoard[routeId] = {
          label: ROUTE_LABELS[routeId],
          layout: layoutId,
          profiles: profiles.map((p) => {
            const ev = evaluateRoute({ routeId, layoutId, profile: p, state: this.state, site: this.site });
            return { profileId: p.id, status: ev.status, blockers: ev.blockers };
          }),
          segments: segmentsOfLayout(layoutId, this.site).map((seg) => {
            const ev = platePlacementEvidence(this.state, seg.plate, seg.layout, this.site);
            return { segmentId: seg.segmentId, plate: seg.plate, placement: seg.layout, ready: ev.ready, bearing: ev.bearing, millidegree: ev.millidegree, reasons: this.segmentReasons(ev) };
          }),
        };
      }
    }

    const waitingBookings = Object.values(this.state.bookings)
      .filter((b) => ['waiting', 'no-entry'].includes(b.status))
      .map((b) => {
        const a = this.answerForBooking(b, now);
        return { id: b.id, kind: b.kind, route: b.route, slot: b.slot, profileId: b.profileId, party: b.party, status: b.status, note: b.note, reports: b.reports.length, answerDecision: a.decision, answerMessage: a.message, blockers: a.blockers.slice(0, 6) };
      });

    const acceptedPending = Object.values(this.state.bookings)
      .filter((b) => b.status === 'accepted')
      .map((b) => ({ id: b.id, slot: b.slot, route: b.route, acceptedPath: b.acceptedPath, party: b.party }));

    const inTransit = Object.values(this.state.passages)
      .filter((p) => p.status === 'in-transit')
      .map((p) => this.passageView(p, now));

    const outstandingWitnesses = [];
    for (const sw of Object.values(this.state.switches).filter((s) => s.status === 'open')) {
      const scope = evaluateSwitchScope(sw, this.state, this.site);
      for (const c of scope.checks.filter((c) => !c.ok)) {
        outstandingWitnesses.push({ source: 'switch', ref: sw.id, layout: sw.to, code: c.code, detail: c.detail });
      }
    }
    for (const insp of Object.values(this.state.inspections)) {
      if (['running', 'interrupted', 'created'].includes(insp.status) && insp.expectWitness?.point) {
        const w = insp.expectWitness;
        const candidates = witnessAt(this.state, w.point, w.placement ?? insp.plate);
        // 检查专属见证必须由本次检查的回读或当班指认带回（不能拿别处的见证顶替）。
        const found = candidates.some((wit) => wit.inspectionId === insp.id || wit.reference === insp.id);
        if (!found) {
          outstandingWitnesses.push({
            source: 'inspection', ref: insp.id, plate: insp.plate, point: w.point, placement: w.placement ?? null,
            status: insp.status, detail: `${insp.status === 'interrupted' ? '复查中途停止' : '检查进行中'}，仍缺 ${w.point} 现场见证（检查 ${insp.id}）`,
          });
        }
      }
    }

    const devices = Object.values(this.state.connections).map((c) => ({
      connId: c.id, device: c.device, boot: c.boot, channel: c.channel,
      connected: !c.closedAt, openedAt: c.openedAt, closedAt: c.closedAt, abrupt: c.abrupt,
      frames: c.frameCount, siteErrorMs: c.siteErrorMs,
    }));

    return {
      generatedAt: iso(now),
      shift: input.shift ?? null,
      fromOfficer: input.from_officer ?? input.fromOfficer ?? null,
      toOfficer: input.to_officer ?? input.toOfficer ?? null,
      activeLayout: layoutId,
      site: { plates: this.site.plates, platforms: this.site.platforms, slots: this.site.slots, posts: this.site.posts },
      pathBoard,
      waitingBookings,
      acceptedPending,
      inTransit,
      switches: Object.values(this.state.switches).map((sw) => ({ id: sw.id, from: sw.from, to: sw.to, status: sw.status, mode: sw.mode, window: sw.window, scopeComplete: evaluateSwitchScope(sw, this.state, this.site).complete })),
      inspections: Object.values(this.state.inspections).map((i) => ({ id: i.id, plate: i.plate, action: i.action, status: i.status, readbacks: i.readbacks.length, reason: i.reason })),
      fieldReports: Object.values(this.state.fieldReports).filter((r) => r.status === 'active').map((r) => ({ id: r.id, type: r.type, note: r.note, reporter: r.reporter })),
      counters: Object.values(this.state.counters),
      devices,
      outstandingWitnesses,
      ledgerSeq: this.state.ledgerSeq,
    };
  }

  async createHandover(input = {}) {
    const pkg = this.buildHandover(input);
    const handover = { id: newEntityId('HO'), at: pkg.generatedAt, ...input, package: pkg };
    await this.commit('handover-created', { handover });
    return handover;
  }

  // ---------- 查询 ----------
  receiptsForBooking(bookingId) {
    return this.state.bookings[bookingId]?.receiptIds.map((id) => this.state.receipts[id]).filter(Boolean) ?? [];
  }

  events({ type, limit = 200 } = {}) {
    let list = this.eventLog;
    if (type) list = list.filter((e) => e.type === type);
    return list.slice(-limit);
  }

  pathTimeline(routeId) {
    return this.state.pathEvents.filter((e) => !routeId || e.pathIds?.includes(routeId) || e.pathIds?.length === 0);
  }

  plateHistory(plate) {
    const observations = this.state.observations.filter((o) => o.plate === plate);
    const layouts = this.state.layouts;
    const receipts = Object.values(this.state.receipts).filter((r) => r.observations.some((o) => observations.some((ob) => ob.measurementId === o.measurementId)));
    return { plate, observations, layoutRegistrations: layouts.filter((l) => JSON.stringify(this.site.layouts[l.layout]).includes(plate)), receipts: receipts.map((r) => ({ id: r.id, kind: r.kind, at: r.at, bookingId: r.bookingId })) };
  }
}
