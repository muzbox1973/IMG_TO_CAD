// 결과 도면 위 CAD 편집: 선택 · 교차 · TRIM · 잇기 · 삭제
// 모든 좌표는 원본 이미지 px (y 아래쪽), 호는 {cx,cy,r,a0,sweep} (캔버스 각도)

const TAU = Math.PI * 2;
const norm = (a) => { a %= TAU; return a < 0 ? a + TAU : a; };
const EPS = 1e-6;

export function arcPoint(a, ang) { return [a.cx + a.r * Math.cos(ang), a.cy + a.r * Math.sin(ang)]; }
export function arcEnds(a) { return [arcPoint(a, a.a0), arcPoint(a, a.a0 + a.sweep)]; }

// 호에서 각도의 위치 (0 = 시작, 1 = 끝), 범위 밖이면 null
function arcParam(a, ang) {
  const sw = Math.abs(a.sweep);
  const off = a.sweep >= 0 ? norm(ang - a.a0) : norm(a.a0 - ang);
  if (off <= sw + 1e-9) return off / sw;
  if (TAU - off < 1e-9) return 0;
  return null;
}
function subArc(a, u0, u1) {
  const s = Math.sign(a.sweep) || 1, sw = Math.abs(a.sweep);
  return { ...a, a0: a.a0 + s * u0 * sw, sweep: s * (u1 - u0) * sw };
}

function segDist(l, p) {
  const dx = l.x2 - l.x1, dy = l.y2 - l.y1;
  const L2 = dx * dx + dy * dy || 1e-12;
  const t = Math.max(0, Math.min(1, ((p[0] - l.x1) * dx + (p[1] - l.y1) * dy) / L2));
  return Math.hypot(l.x1 + t * dx - p[0], l.y1 + t * dy - p[1]);
}
function arcDist(a, p) {
  const ang = Math.atan2(p[1] - a.cy, p[0] - a.cx);
  if (arcParam(a, ang) !== null) return Math.abs(Math.hypot(p[0] - a.cx, p[1] - a.cy) - a.r);
  const [e1, e2] = arcEnds(a);
  return Math.min(Math.hypot(e1[0] - p[0], e1[1] - p[1]), Math.hypot(e2[0] - p[0], e2[1] - p[1]));
}
export const rectEdges = (q) => [
  { x1: q.x0, y1: q.y0, x2: q.x1, y2: q.y0 }, { x1: q.x1, y1: q.y0, x2: q.x1, y2: q.y1 },
  { x1: q.x1, y1: q.y1, x2: q.x0, y2: q.y1 }, { x1: q.x0, y1: q.y1, x2: q.x0, y2: q.y0 },
];

// 가장 가까운 개체 { kind: 'lines'|'arcs'|'circles'|'rects', i, d }
export function pick(g, p, maxD, only) {
  let best = null;
  const take = (kind, i, d) => { if (d <= maxD && (!best || d < best.d)) best = { kind, i, d }; };
  if (!only || only.includes('lines')) g.lines.forEach((l, i) => take('lines', i, segDist(l, p)));
  if (!only || only.includes('arcs')) g.arcs.forEach((a, i) => take('arcs', i, arcDist(a, p)));
  if (!only || only.includes('circles')) g.circles.forEach((c, i) => take('circles', i, Math.abs(Math.hypot(p[0] - c.cx, p[1] - c.cy) - c.r)));
  if (!only || only.includes('rects')) g.rects.forEach((q, i) => take('rects', i, Math.min(...rectEdges(q).map((e) => segDist(e, p)))));
  return best;
}

// ── 교차 ── 모양: {L: 선분} 또는 {C: 원/호 (sweep 없으면 원)}
const shapeOf = (kind, e) => (kind === 'lines' ? { L: e } : { C: e, full: kind === 'circles' });
function allShapes(g, skip) {
  const out = [];
  g.lines.forEach((l, i) => { if (!(skip.kind === 'lines' && skip.i === i)) out.push({ L: l }); });
  g.arcs.forEach((a, i) => { if (!(skip.kind === 'arcs' && skip.i === i)) out.push({ C: a }); });
  g.circles.forEach((c, i) => { if (!(skip.kind === 'circles' && skip.i === i)) out.push({ C: c, full: true }); });
  g.rects.forEach((q, i) => { if (!(skip.kind === 'rects' && skip.i === i)) rectEdges(q).forEach((e) => out.push({ L: e })); });
  return out;
}
const onShape = (s, pt) => (s.L ? true : s.full ? true : arcParam(s.C, Math.atan2(pt[1] - s.C.cy, pt[0] - s.C.cx)) !== null);

// 직선(무한)과 모양의 교점 → 선 위 t 값 목록
function lineHits(l, s) {
  const dx = l.x2 - l.x1, dy = l.y2 - l.y1;
  const ts = [];
  if (s.L) {
    const m = s.L, ex = m.x2 - m.x1, ey = m.y2 - m.y1;
    const den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-12) return ts;
    const t = ((m.x1 - l.x1) * ey - (m.y1 - l.y1) * ex) / den;
    const u = ((m.x1 - l.x1) * dy - (m.y1 - l.y1) * dx) / den;
    if (u >= -EPS && u <= 1 + EPS) ts.push(t);
    return ts;
  }
  const c = s.C;
  const fx = l.x1 - c.cx, fy = l.y1 - c.cy;
  const A = dx * dx + dy * dy, B = 2 * (fx * dx + fy * dy), C = fx * fx + fy * fy - c.r * c.r;
  const D = B * B - 4 * A * C;
  if (D < 0 || A < 1e-12) return ts;
  for (const sg of [-1, 1]) {
    const t = (-B + sg * Math.sqrt(D)) / (2 * A);
    if (onShape(s, [l.x1 + t * dx, l.y1 + t * dy])) ts.push(t);
  }
  return ts;
}
// 원과 모양의 교점 → 각도 목록
function circleHits(c, s) {
  if (s.L) {
    const l = s.L;
    return lineHits(l, { C: c, full: true })
      .filter((t) => t >= -EPS && t <= 1 + EPS)
      .map((t) => Math.atan2(l.y1 + t * (l.y2 - l.y1) - c.cy, l.x1 + t * (l.x2 - l.x1) - c.cx));
  }
  const o = s.C;
  const d = Math.hypot(o.cx - c.cx, o.cy - c.cy);
  if (d < 1e-9 || d > c.r + o.r || d < Math.abs(c.r - o.r)) return [];
  const a = (c.r * c.r - o.r * o.r + d * d) / (2 * d);
  const h = Math.sqrt(Math.max(0, c.r * c.r - a * a));
  const mx = c.cx + (a * (o.cx - c.cx)) / d, my = c.cy + (a * (o.cy - c.cy)) / d;
  const out = [];
  for (const sg of [-1, 1]) {
    const pt = [mx + (sg * h * (o.cy - c.cy)) / d, my - (sg * h * (o.cx - c.cx)) / d];
    if (onShape(s, pt)) out.push(Math.atan2(pt[1] - c.cy, pt[0] - c.cx));
  }
  return out;
}

// TRIM: 클릭한 부분을 다른 개체와의 교점 사이(또는 교점~끝)만큼 잘라냄. 교점이 없으면 null
export function trim(g, sel, p) {
  const others = allShapes(g, sel);
  const g2 = { lines: g.lines.slice(), arcs: g.arcs.slice(), circles: g.circles.slice(), rects: g.rects.slice() };
  if (sel.kind === 'rects') {
    // 사각형 테두리를 자르면 선 4개로 풀어서 처리
    const q = g.rects[sel.i];
    g2.rects.splice(sel.i, 1);
    const base = g2.lines.length;
    g2.lines.push(...rectEdges(q).map((e) => ({ ...e, layer: 'OUTLINE', manual: true })));
    const sub = pick({ lines: g2.lines.slice(base), arcs: [], circles: [], rects: [] }, p, Infinity);
    return trim(g2, { kind: 'lines', i: base + sub.i }, p);
  }
  if (sel.kind === 'lines') {
    const l = g.lines[sel.i];
    const dx = l.x2 - l.x1, dy = l.y2 - l.y1, L2 = dx * dx + dy * dy || 1e-12;
    const tp = ((p[0] - l.x1) * dx + (p[1] - l.y1) * dy) / L2;
    const ts = others.flatMap((s) => lineHits(l, s)).filter((t) => t > 1e-4 && t < 1 - 1e-4);
    const lo = Math.max(-Infinity, ...ts.filter((t) => t < tp)), hi = Math.min(Infinity, ...ts.filter((t) => t > tp));
    if (lo === -Infinity && hi === Infinity) return null;
    const at = (t) => [l.x1 + t * dx, l.y1 + t * dy];
    const pieces = [];
    if (lo > -Infinity) { const b = at(lo); pieces.push({ ...l, x2: b[0], y2: b[1] }); }
    if (hi < Infinity) { const a = at(hi); pieces.push({ ...l, x1: a[0], y1: a[1] }); }
    g2.lines.splice(sel.i, 1, ...pieces);
    return g2;
  }
  if (sel.kind === 'arcs') {
    const a = g.arcs[sel.i];
    const up = arcParam(a, Math.atan2(p[1] - a.cy, p[0] - a.cx)) ?? 0.5;
    const us = others.flatMap((s) => circleHits(a, s)).map((ang) => arcParam(a, ang)).filter((u) => u !== null && u > 1e-4 && u < 1 - 1e-4);
    const lo = Math.max(-Infinity, ...us.filter((u) => u < up)), hi = Math.min(Infinity, ...us.filter((u) => u > up));
    if (lo === -Infinity && hi === Infinity) return null;
    const pieces = [];
    if (lo > -Infinity) pieces.push(subArc(a, 0, lo));
    if (hi < Infinity) pieces.push(subArc(a, hi, 1));
    g2.arcs.splice(sel.i, 1, ...pieces);
    return g2;
  }
  // 원: 교점 2개 이상이어야 잘림 → 남은 부분은 호
  const c = g.circles[sel.i];
  const angs = [...new Set(others.flatMap((s) => circleHits(c, s)).map((x) => +norm(x).toFixed(9)))].sort((x, y) => x - y);
  if (angs.length < 2) return null;
  const ap = norm(Math.atan2(p[1] - c.cy, p[0] - c.cx));
  let lo = angs[angs.length - 1], hi = angs[0];
  for (let k = 0; k < angs.length - 1; k++) if (ap >= angs[k] && ap < angs[k + 1]) { lo = angs[k]; hi = angs[k + 1]; }
  g2.circles.splice(sel.i, 1);
  g2.arcs.push({ cx: c.cx, cy: c.cy, r: c.r, a0: hi, sweep: norm(lo - hi) || TAU, layer: 'OUTLINE', manual: true });
  return g2;
}

// 끝점 목록 (선 / 호)
function endsOf(kind, e) {
  return kind === 'lines' ? [[e.x1, e.y1], [e.x2, e.y2]] : arcEnds(e);
}
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// 잇기: 두 개체의 끊어진 부분을 연결
//  - 같은 직선 위(평행·거의 일치)의 두 선 → 선 1개로 합침
//  - 방향이 다른 두 선 → 가까운 끝점을 교점까지 늘이거나 잘라 모서리로 만남
//  - 그 밖(평행하지만 어긋남, 호 포함) → 가까운 끝점끼리 선으로 연결
// 통사각형에서 클릭한 곳: 모서리(꼭짓점) 가까이면 corner, 아니면 가장 가까운 변
export function rectTarget(q, p, tol) {
  const corners = [[q.x0, q.y0], [q.x1, q.y0], [q.x1, q.y1], [q.x0, q.y1]];
  const ct = Math.max(tol, 0.2 * Math.min(q.x1 - q.x0, q.y1 - q.y0));
  let ci = -1, cd = Infinity;
  corners.forEach((c, i) => { const d = dist(c, p); if (d < cd) { cd = d; ci = i; } });
  if (cd <= ct) return { corner: corners[ci] };
  const edges = rectEdges(q);
  let ei = 0, ed = Infinity;
  edges.forEach((e, i) => { const d = segDist(e, p); if (d < ed) { ed = d; ei = i; } });
  return { edge: edges[ei], corners: [corners[ei], corners[(ei + 1) % 4]] };
}

// 선(또는 호) ↔ 통사각형 변·모서리 잇기
function joinToRect(g2, sOther, eOther, q, pRect, tol) {
  const tg = rectTarget(q, pRect, tol);
  const ends = endsOf(sOther.kind, eOther);
  const addLine = (a, b) => { if (dist(a, b) > 1e-6) g2.lines.push({ x1: a[0], y1: a[1], x2: b[0], y2: b[1], layer: 'OUTLINE', manual: true }); };
  // 선 끝점 하나를 pt 로 옮김 (선 방향 위에 있으면 늘이기, 아니면 연결선 추가)
  const reach = (pt) => {
    const k = dist(ends[0], pt) <= dist(ends[1], pt) ? 0 : 1;
    const e = ends[k];
    if (sOther.kind === 'lines') {
      const l = eOther, L = Math.hypot(l.x2 - l.x1, l.y2 - l.y1) || 1e-9;
      const perp = Math.abs((pt[0] - l.x1) * (l.y2 - l.y1) - (pt[1] - l.y1) * (l.x2 - l.x1)) / L;
      if (perp <= tol) {
        g2.lines[sOther.i] = k === 0 ? { ...l, x1: pt[0], y1: pt[1] } : { ...l, x2: pt[0], y2: pt[1] };
        return true;
      }
    }
    addLine(e, pt);
    return true;
  };
  if (tg.corner) return reach(tg.corner);
  const E = tg.edge;
  if (sOther.kind === 'lines') {
    const l = eOther;
    const d1 = [l.x2 - l.x1, l.y2 - l.y1], d2 = [E.x2 - E.x1, E.y2 - E.y1];
    const den = d1[0] * d2[1] - d1[1] * d2[0];
    const n1 = Math.hypot(...d1), n2 = Math.hypot(...d2);
    if (Math.abs(den) > Math.sin((3 * Math.PI) / 180) * n1 * n2) {
      // 선을 연장한 교점이 변 위에 있으면 그 점까지, 아니면 가까운 모서리까지
      const t = ((E.x1 - l.x1) * d2[1] - (E.y1 - l.y1) * d2[0]) / den;
      const P = [l.x1 + t * d1[0], l.y1 + t * d1[1]];
      if (segDist(E, P) <= tol) return reach(P);
      return reach(tg.corners[dist(tg.corners[0], P) <= dist(tg.corners[1], P) ? 0 : 1]);
    }
  }
  // 변과 평행(또는 호): 가까운 끝점에서 변으로 수직 연결, 변 밖이면 가까운 모서리
  const e = dist(ends[0], tg.corners[0]) + dist(ends[0], tg.corners[1]) <= dist(ends[1], tg.corners[0]) + dist(ends[1], tg.corners[1]) ? ends[0] : ends[1];
  const dx = E.x2 - E.x1, dy = E.y2 - E.y1, L2 = dx * dx + dy * dy || 1e-12;
  const t = ((e[0] - E.x1) * dx + (e[1] - E.y1) * dy) / L2;
  if (t >= 0 && t <= 1) { addLine(e, [E.x1 + t * dx, E.y1 + t * dy]); return true; }
  return reach(t < 0 ? [E.x1, E.y1] : [E.x2, E.y2]);
}

export function join(g, s1, s2, tol = 3, p1, p2) {
  const g2 = { lines: g.lines.slice(), arcs: g.arcs.slice(), circles: g.circles.slice(), rects: g.rects.slice() };
  const e1 = g[s1.kind][s1.i], e2 = g[s2.kind][s2.i];
  if (s1.kind === 'rects' && s2.kind === 'rects') {
    // 사각형 ↔ 사각형: 클릭한 모서리/변 중점끼리 연결
    const at = (q, p) => { const t = rectTarget(q, p, tol); return t.corner || [(t.edge.x1 + t.edge.x2) / 2, (t.edge.y1 + t.edge.y2) / 2]; };
    const a = at(e1, p1), b = at(e2, p2);
    g2.lines.push({ x1: a[0], y1: a[1], x2: b[0], y2: b[1], layer: 'OUTLINE', manual: true });
    return g2;
  }
  if (s1.kind === 'rects') return joinToRect(g2, s2, e2, e1, p1, tol) ? g2 : null;
  if (s2.kind === 'rects') return joinToRect(g2, s1, e1, e2, p2, tol) ? g2 : null;
  if (s1.kind === 'lines' && s2.kind === 'lines') {
    const d1 = [e1.x2 - e1.x1, e1.y2 - e1.y1], d2 = [e2.x2 - e2.x1, e2.y2 - e2.y1];
    const L1 = Math.hypot(...d1), L2 = Math.hypot(...d2);
    if (L1 < 1e-9 || L2 < 1e-9) return null;
    const u = [d1[0] / L1, d1[1] / L1];
    const cross = (u[0] * d2[1] - u[1] * d2[0]) / L2;
    const off = (pt) => (pt[0] - e1.x1) * -u[1] + (pt[1] - e1.y1) * u[0];
    if (Math.abs(cross) < Math.sin((3 * Math.PI) / 180)) {
      const o2 = (off([e2.x1, e2.y1]) + off([e2.x2, e2.y2])) / 2;
      if (Math.abs(o2) <= tol) {
        // 길이 가중 평균 위치에 한 줄로
        const w = L2 / (L1 + L2), sh = o2 * w;
        const along = [[e1.x1, e1.y1], [e1.x2, e1.y2], [e2.x1, e2.y1], [e2.x2, e2.y2]].map((pt) => (pt[0] - e1.x1) * u[0] + (pt[1] - e1.y1) * u[1]);
        const a = Math.min(...along), b = Math.max(...along);
        const nx = -u[1] * sh, ny = u[0] * sh;
        const merged = { ...e1, x1: e1.x1 + u[0] * a + nx, y1: e1.y1 + u[1] * a + ny, x2: e1.x1 + u[0] * b + nx, y2: e1.y1 + u[1] * b + ny, manual: true };
        const [i, j] = [s1.i, s2.i].sort((x, y) => y - x);
        g2.lines.splice(i, 1); g2.lines.splice(j, 1); g2.lines.push(merged);
        return g2;
      }
    } else {
      const den = d1[0] * d2[1] - d1[1] * d2[0];
      const t = ((e2.x1 - e1.x1) * d2[1] - (e2.y1 - e1.y1) * d2[0]) / den;
      const P = [e1.x1 + t * d1[0], e1.y1 + t * d1[1]];
      const move = (l) => {
        const k = dist([l.x1, l.y1], P) <= dist([l.x2, l.y2], P) ? 1 : 2;
        return k === 1 ? { ...l, x1: P[0], y1: P[1] } : { ...l, x2: P[0], y2: P[1] };
      };
      g2.lines[s1.i] = move(e1); g2.lines[s2.i] = move(e2);
      return g2;
    }
  }
  // 가까운 끝점끼리 연결선
  let best = null;
  for (const a of endsOf(s1.kind, e1)) for (const b of endsOf(s2.kind, e2)) if (!best || dist(a, b) < dist(best[0], best[1])) best = [a, b];
  if (!best || dist(best[0], best[1]) < 1e-6) return null;
  g2.lines.push({ x1: best[0][0], y1: best[0][1], x2: best[1][0], y2: best[1][1], layer: 'OUTLINE', manual: true });
  return g2;
}

export function remove(g, sel) {
  const g2 = { lines: g.lines.slice(), arcs: g.arcs.slice(), circles: g.circles.slice(), rects: g.rects.slice() };
  g2[sel.kind].splice(sel.i, 1);
  return g2;
}
