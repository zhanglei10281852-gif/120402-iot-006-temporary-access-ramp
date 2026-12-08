// 纯领域规则：可变摆位、完整路径核查、证据有效性与答复决策。
// 不依赖网络/存储，便于 node:test 直接验证。

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

export const ROUTE_IDS = ['wheelchair-exit', 'shop-side', 'door-through'];

export const ROUTE_LABELS = {
  'wheelchair-exit': '轮椅离楼（门口→转角平台）',
  'shop-side': '店铺一侧坡台卸货（转角平台→店铺）',
  'door-through': '门口贯穿卸货（门口→转角平台→店铺）',
};

export const DECISION = {
  ACCEPT: 'accept', // 现有证据与作业条件支持受理
  WAIT: 'wait', // 承诺保留在等候区，暂不能受理
  HANDOVER: 'handover', // 在途，走值守点交接
  DONE: 'done', // 已完成/已取消/已改期
};

export function gradeFromMillidegree(millidegree) {
  // 有符号毫度 -> 坡度（tan 角）
  return Math.tan((Number(millidegree) / 1000) * (Math.PI / 180));
}

export function slopeWithinLimit(millidegree, maxGrade) {
  if (!Number.isFinite(Number(millidegree))) return false;
  return Math.abs(gradeFromMillidegree(millidegree)) <= maxGrade + 1e-12;
}

export function nextSlot(slot, slots) {
  const idx = slots.indexOf(slot);
  if (idx === -1) {
    // 非网格时段：按 30 分钟顺延的 ISO/HH:MM 尽力处理
    const m = /^(\d{2}):(\d{2})$/.exec(slot);
    if (!m) return null;
    const total = Number(m[1]) * 60 + Number(m[2]) + 30;
    return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }
  return slots[Math.min(idx + 1, slots.length - 1)];
}

export function buildSite(inventory, ops = {}) {
  const thresholds = {
    supportMinN: 100,
    maxSlopeGrade: 1 / 12,
    pairTickMs: 2000,
    ...(ops.thresholds ?? {}),
  };
  return {
    plates: inventory.plates ?? {},
    platforms: inventory.platforms ?? {},
    inventoryProfiles: inventory.profiles ?? {},
    layouts: inventory.layouts ?? {},
    posts: ops.posts ?? [],
    slots: ops.slots ?? [],
    bypasses: ops.bypasses ?? [],
    routeMeta: ops.routes ?? {},
    thresholds,
  };
}

export function resolveProfile(profileId, inlineProfile, stateProfiles, site) {
  if (inlineProfile && (inlineProfile.min_clear_mm != null || inlineProfile.turn_mm != null)) {
    return {
      id: inlineProfile.id ?? 'inline',
      label: inlineProfile.label ?? '值班员录入的轮椅/车次参数',
      min_clear_mm: Number(inlineProfile.min_clear_mm),
      turn_mm: Number(inlineProfile.turn_mm),
    };
  }
  const id = profileId ?? 'chair-a';
  const p = stateProfiles?.[id] ?? site.inventoryProfiles[id];
  if (!p) throw new DomainError('unknown-profile', `未知通行参数 profile: ${id}`, { profileId: id });
  return { id, label: p.label ?? id, min_clear_mm: Number(p.min_clear_mm), turn_mm: Number(p.turn_mm) };
}

// 一个摆位（rack-a/rack-b）下的全部坡道段，段身份随“端点+板”固定；
// 板 id 是实物，换向后同一板出现在另一段。
export function segmentsOfLayout(layoutId, site) {
  const triples = site.layouts[layoutId];
  if (!Array.isArray(triples)) {
    throw new DomainError('unknown-layout', `未登记的摆位: ${layoutId}`, { layoutId });
  }
  return triples.map(([from, plate, to], index) => {
    const role = from === 'front' ? 'gate' : to === 'shop' ? 'shop' : 'link';
    const corner = from === 'front' ? to : to === 'shop' ? from : to;
    return {
      segmentId: `${layoutId}::${from}--${plate}--${to}`,
      layout: layoutId,
      index,
      from,
      plate,
      to,
      role,
      corner,
    };
  });
}

export function resolveRoute(routeId, layoutId, site) {
  if (!ROUTE_IDS.includes(routeId)) {
    throw new DomainError('unknown-route', `未知路径类型: ${routeId}`, { routeId });
  }
  const segs = segmentsOfLayout(layoutId, site);
  const gate = segs.find((s) => s.role === 'gate');
  const shop = segs.find((s) => s.role === 'shop');
  if (!gate || !shop) throw new DomainError('bad-layout', `摆位 ${layoutId} 缺少门口段或店铺段`);
  if (routeId === 'wheelchair-exit') {
    return { routeId, layout: layoutId, segments: [gate], turnNode: gate.corner, from: gate.from, to: gate.to };
  }
  if (routeId === 'shop-side') {
    return { routeId, layout: layoutId, segments: [shop], turnNode: shop.corner, from: shop.from, to: shop.to };
  }
  return { routeId, layout: layoutId, segments: [gate, shop], turnNode: gate.corner, from: gate.from, to: shop.to };
}

const num = (v) => (v == null ? null : Number(v));

function measurementRef(o) {
  if (!o) return null;
  return {
    observationId: o.id,
    measurementId: o.measurementId ?? o.id,
    device: o.device,
    boot: o.boot,
    seq: o.seq,
    tick_ms: o.tick_ms ?? null,
    connId: o.connId,
    at: o.at ?? null,
    source: o.source ?? 'field',
  };
}

// 某块板在某个架设编号下的“前后支点受力 + 倾角可用性”证据。
// 关键规则：倾角只有在前后支点都确认受力、且与载荷帧时间配对时才支持通行判断；
// delayed/stale 的旧角度补报不参与最新测量，抬起一头导致的失压会立即否定该摆位。
export function platePlacementEvidence(state, plate, placement, site, { source = 'field' } = {}) {
  const t = site.thresholds;
  const channelOf = (connId) => state.connections?.[connId]?.channel ?? 'field';
  const items = (state.observations ?? []).filter(
    (o) =>
      o.plate === plate &&
      o.placement === placement &&
      (source === 'all' || (o.source === source && channelOf(o.connId) !== 'bench')),
  );
  const tilts = items.filter((o) => o.kind === 'tilt' && !o.replayed);
  const loads = items.filter((o) => o.kind === 'load');
  // 跨连接到达顺序可能与设备时点不一致，按设备 tick/seq 取最新测量。
  const byDeviceTime = (a, b) =>
    (Number(a.tick_ms ?? -Infinity) - Number(b.tick_ms ?? -Infinity)) ||
    (Number(a.seq ?? 0) - Number(b.seq ?? 0));
  const tilt = tilts.length ? [...tilts].sort(byDeviceTime).at(-1) : null;
  const load = loads.length ? [...loads].sort(byDeviceTime).at(-1) : null;

  const frontN = load ? num(load.front_n) : null;
  const rearN = load ? num(load.rear_n) : null;
  const frontOk = frontN != null && frontN >= t.supportMinN;
  const rearOk = rearN != null && rearN >= t.supportMinN;
  const bearing = Boolean(frontOk && rearOk);

  const paired = Boolean(
    tilt && load && tilt.tick_ms != null && load.tick_ms != null &&
      Math.abs(Number(tilt.tick_ms) - Number(load.tick_ms)) <= t.pairTickMs,
  );
  const mdeg = tilt ? num(tilt.millidegree) : null;
  const slopeOk = tilt ? slopeWithinLimit(mdeg, t.maxSlopeGrade) : false;
  const tiltSupported = Boolean(tilt && bearing && paired && slopeOk);

  const missing = [];
  if (!load) missing.push('load');
  if (!tilt) missing.push('tilt');
  if (load && !bearing) missing.push('bearing');
  if (tilt && load && !paired) missing.push('pairing');
  if (tilt && !slopeOk) missing.push('slope');

  return {
    plate,
    placement,
    tilt,
    load,
    front_n: frontN,
    rear_n: rearN,
    frontOk,
    rearOk,
    bearing,
    paired,
    millidegree: mdeg,
    grade: mdeg != null ? gradeFromMillidegree(mdeg) : null,
    slopeOk,
    tiltSupported,
    ready: tiltSupported,
    missing,
    tiltRef: measurementRef(tilt),
    loadRef: measurementRef(load),
  };
}

export function witnessAt(state, point, placement) {
  return (state.witnesses ?? []).filter(
    (w) => w.point === point && w.placement === placement && w.confirmed !== false,
  );
}

function check(code, label, ok, { required = null, actual = null, evidence = null, detail = '' } = {}) {
  return { code, label, ok: Boolean(ok), required, actual, evidence, detail };
}

// 一条完整路径核查：每块板的（受力+倾角+净宽）+ 转角平台转向，缺一不可。
export function evaluateRoute({ routeId, layoutId, profile, state, site }) {
  const route = resolveRoute(routeId, layoutId, site);
  const checks = [];
  const evidenceBySegment = [];

  for (const seg of route.segments) {
    const ev = platePlacementEvidence(state, seg.plate, seg.layout, site);
    evidenceBySegment.push({ segmentId: seg.segmentId, ...ev });

    checks.push(
      check('bearing', `${seg.plate}@${seg.layout} 前后支点均确认受力（≥${site.thresholds.supportMinN}N）`, ev.bearing, {
        required: { front_n: site.thresholds.supportMinN, rear_n: site.thresholds.supportMinN },
        actual: { front_n: ev.front_n, rear_n: ev.rear_n },
        evidence: ev.loadRef,
        detail: ev.bearing
          ? `前 ${ev.front_n}N / 后 ${ev.rear_n}N`
          : ev.load
            ? `前 ${ev.front_n}N / 后 ${ev.rear_n}N，至少一端未确认受力`
            : '暂无压力点载荷上报',
      }),
    );

    checks.push(
      check('tilt', `${seg.plate}@${seg.layout} 倾角在限值内且有同步受力支撑`, ev.tiltSupported, {
        required: { max_grade: Number(site.thresholds.maxSlopeGrade.toFixed(5)) },
        actual: ev.grade != null ? { millidegree: ev.millidegree, grade: Number(ev.grade.toFixed(5)) } : null,
        evidence: ev.tiltRef,
        detail: !ev.tilt
          ? '暂无有效倾角测量（旧角度补报不计）'
          : !ev.bearing
            ? '支点未受力，倾角不能支持通行判断'
            : !ev.paired
              ? '倾角与载荷测量时点不配对'
              : !ev.slopeOk
                ? `坡度超限 ${ev.millidegree} mdeg`
                : `${ev.millidegree} mdeg（${(ev.grade * 100).toFixed(2)}%）`,
      }),
    );

    const plate = site.plates[seg.plate];
    const clearActual = plate?.clear_mm ?? null;
    checks.push(
      check('clear-width', `${seg.plate} 活动板净宽 ≥ ${profile.id} 要求`, clearActual != null && clearActual >= profile.min_clear_mm, {
        required: profile.min_clear_mm,
        actual: clearActual,
        detail: `板净宽 ${clearActual ?? '未知'}mm / 要求 ${profile.min_clear_mm}mm`,
      }),
    );
  }

  const platform = site.platforms[route.turnNode];
  const turnActual = platform?.turn_mm ?? null;
  checks.push(
    check('turn-space', `转角平台 ${route.turnNode} 可完成 ${profile.id} 转向`, turnActual != null && turnActual >= profile.turn_mm, {
      required: profile.turn_mm,
      actual: turnActual,
      detail: turnActual != null ? `平台转向空间 ${turnActual}mm / 轮椅要求 ${profile.turn_mm}mm` : `平台 ${route.turnNode} 无转向参数`,
    }),
  );

  const failed = checks.filter((c) => !c.ok);
  let status = 'qualified';
  if (failed.length > 0) {
    // 宽度/转向是参数性硬失败；受力/倾角有实测帧但不满足也是 blocked。
    // 只有“根本没有对应观测”时才是 unverified（证据未到，而非证据否定）。
    const missingEvidence = failed.some(
      (c) => (c.code === 'bearing' || c.code === 'tilt') && c.evidence == null,
    );
    const measuredOrParamFailure = failed.some(
      (c) => c.code === 'clear-width' || c.code === 'turn-space' ||
        ((c.code === 'bearing' || c.code === 'tilt') && c.evidence != null),
    );
    status = missingEvidence && !measuredOrParamFailure ? 'unverified' : 'blocked';
  }

  return {
    routeId,
    label: ROUTE_LABELS[routeId],
    layout: layoutId,
    resolved: route,
    profile: { id: profile.id, label: profile.label, min_clear_mm: profile.min_clear_mm, turn_mm: profile.turn_mm },
    status,
    checks,
    blockers: failed.map((c) => ({ code: c.code, label: c.label, detail: c.detail, target: c.evidence?.measurementId ?? null })),
    evidenceBySegment,
  };
}

export function evaluateBypass(bypass, profile, state) {
  const overridden = state.bypassOverrides?.[bypass.id];
  const reports = Object.values(state.fieldReports ?? {});
  const encroachment = reports.find(
    (r) => r.status === 'active' && r.type === 'aisle-encroachment' &&
      (r.bypassId === bypass.id || r.applies_to?.bypassId === bypass.id || r.applies_to?.bypassIds?.includes(bypass.id)),
  );
  const encroached = Boolean(encroachment);
  const available = (overridden?.available ?? bypass.available) && !encroached;
  const clearOk = bypass.clear_mm >= profile.min_clear_mm;
  const turnOk = bypass.turn_mm >= profile.turn_mm;
  const occupancyReason = overridden?.reason ?? encroachment?.note ?? '绕行通道被挪用';
  return {
    bypassId: bypass.id,
    label: bypass.note ?? bypass.id,
    from: bypass.from,
    to: bypass.to,
    status: available && clearOk && turnOk ? 'qualified' : 'blocked',
    available,
    checks: [
      check('bypass-clear', `绕行净宽 ${bypass.clear_mm}mm ≥ ${profile.min_clear_mm}mm`, clearOk, { required: profile.min_clear_mm, actual: bypass.clear_mm }),
      check('bypass-turn', `绕行转向 ${bypass.turn_mm}mm ≥ ${profile.turn_mm}mm`, turnOk, { required: profile.turn_mm, actual: bypass.turn_mm }),
      check('bypass-available', '绕行通道未被作业/堆货挪用', available, { detail: available ? '可绕行' : occupancyReason }),
    ],
    blockers: [
      ...(!available ? [{ code: 'bypass-occupied', label: '旁边绕行线已被挪用', detail: occupancyReason }] : []),
      ...(!clearOk ? [{ code: 'bypass-clear', label: '绕行净宽不足', detail: `${bypass.clear_mm}<${profile.min_clear_mm}` }] : []),
      ...(!turnOk ? [{ code: 'bypass-turn', label: '绕行转向半径不足', detail: `${bypass.turn_mm}<${profile.turn_mm}` }] : []),
    ],
  };
}

// 切换确认范围：新摆位的每个段都要有现场受力+倾角（来源必须是现场设备，台架结果不算验承），
// 以及指定转角点的现场见证。
export function evaluateSwitchScope(sw, state, site) {
  const scope = sw.scope ?? {};
  const layoutId = sw.to;
  const segs = segmentsOfLayout(layoutId, site);
  const checks = [];
  for (const seg of segs) {
    const ev = platePlacementEvidence(state, seg.plate, layoutId, site);
    if (scope.field_bearing !== false) {
      checks.push(check(`scope-bearing:${seg.segmentId}`, `新摆位 ${layoutId} 的 ${seg.plate} 重新验承（前后支点受力）`, ev.bearing, {
        actual: { front_n: ev.front_n, rear_n: ev.rear_n },
        evidence: ev.loadRef,
        detail: ev.bearing ? `现场压力点确认 ${ev.front_n}/${ev.rear_n}N` : '缺少新摆位现场受力确认（台架结果不能替代）',
      }));
    }
    if (scope.tilt !== false) {
      checks.push(check(`scope-tilt:${seg.segmentId}`, `新摆位 ${layoutId} 的 ${seg.plate} 倾角复核`, ev.tiltSupported, {
        actual: ev.millidegree,
        evidence: ev.tiltRef,
        detail: ev.tiltSupported ? `${ev.millidegree} mdeg 且与受力配对` : '倾角未获同步受力支持或缺失',
      }));
    }
  }
  for (const point of scope.witness_points ?? []) {
    const witnesses = witnessAt(state, point, layoutId);
    const ok = witnesses.length > 0;
    checks.push(check(`scope-witness:${point}`, `${point} 转角现场见证（确认支点/转轮空间）`, ok, {
      actual: witnesses.map((w) => ({ id: w.id, witness: w.witness ?? null, checks: w.checks ?? null, source: w.source })),
      detail: ok ? `已见证：${witnesses.map((w) => w.witness ?? w.id).join('、')}` : `仍缺 ${point}@${layoutId} 的现场见证`,
    }));
  }
  return { switchId: sw.id, layout: layoutId, complete: checks.every((c) => c.ok), checks };
}

export function segmentKeysOfEvaluation(evaluation) {
  return evaluation.resolved.segments.map((s) => s.segmentId);
}

// 在途通道的回程方向是否被切断：按受理时路径的段，重新看当前证据与现场报告。
export function evaluateReturnCut(passage, state, site) {
  const accepted = passage.acceptedPath;
  if (!accepted) return { cut: false, reasons: [] };
  // 受理快照可能只存 segmentIds；按 routeId+layout 还原段定义。
  let segs = accepted.segments;
  if ((!segs || !segs.length) && accepted.routeId && accepted.layout) {
    try {
      segs = resolveRoute(accepted.routeId, accepted.layout, site).segments;
    } catch {
      segs = [];
    }
  }
  const reasons = [];
  for (const seg of segs ?? []) {
    const ev = platePlacementEvidence(state, seg.plate, seg.layout, site);
    if (!ev.bearing) reasons.push(`${seg.plate}@${seg.layout} 支点受力丢失（${ev.front_n}/${ev.rear_n}N）`);
    if (ev.tilt && !ev.slopeOk) reasons.push(`${seg.plate} 坡度超限`);
    const encroached = Object.values(state.fieldReports ?? {}).some(
      (r) => r.status === 'active' && r.type === 'aisle-encroachment' &&
        (r.applies_to?.segmentId === seg.segmentId || r.applies_to?.pathId === accepted.routeId),
    );
    if (encroached) reasons.push(`${seg.segmentId} 通道被挪用`);
  }
  return { cut: reasons.length > 0, reasons };
}

export function recommendSafeWait(passage, site) {
  const checkpoints = passage.checkpoints ?? [];
  const last = checkpoints[checkpoints.length - 1];
  if (last?.postId) {
    const post = site.posts.find((p) => p.id === last.postId);
    if (post?.role === 'corner') {
      const platform = site.platforms[post.node];
      return { postId: post.id, name: post.name, point: post.node, location: platform ? `${platform.name ?? post.node} 转角平台待避区` : `${post.name} 安全落点` };
    }
  }
  const start = site.posts.find((p) => p.role === 'start');
  return { postId: start?.id ?? 'front-post', name: start?.name ?? '门口起点值守点', point: 'front', location: '门口起点安全等候区（不要登上被挪动的板）' };
}
