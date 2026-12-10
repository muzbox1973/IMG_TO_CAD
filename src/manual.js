// 핀 구멍 수동 지정: 사용자가 그린 박스를 벽 중심선에 스냅하고, 자동 결과에 반영한다.
// 모든 좌표는 원본 이미지 픽셀(y 아래 방향).
import { pick, trim, join, remove } from './cad.js';

// 원본 이미지의 어두움(0=흰색, 1=검정) 배열
export function darknessOf(img) {
  const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, w, h).data;
  const dk = new Float32Array(w * h);
  for (let i = 0, j = 0; i < w * h; i++, j += 4) dk[i] = 1 - (0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2]) / 255;
  return { dk, w, h };
}

// 한 변을 가장 가까운 어두운 띠(벽)의 중심으로 이동
function snapEdge(D, horiz, pos, lo, hi) {
  const { dk, w, h } = D;
  const len = hi - lo;
  const a = Math.round(lo + 0.15 * len), b = Math.round(hi - 0.15 * len);
  if (b <= a) return pos;
  const s = Math.max(3, Math.min(0.3 * Math.abs(len), 14));
  const score = (t) => {
    let sum = 0, n = 0;
    for (let u = a; u <= b; u++) {
      const x = horiz ? u : t, y = horiz ? t : u;
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      sum += dk[y * w + x]; n++;
    }
    return n ? sum / n : 0;
  };
  const t0 = Math.floor(pos - s), t1 = Math.ceil(pos + s);
  const sc = [];
  let best = 0;
  for (let t = t0; t <= t1; t++) { const v = score(t); sc.push(v); if (v > best) best = v; }
  if (best < 0.3) return pos;
  // 어두운 띠(벽)들을 찾아, 충분히 진한 것 중 사용자가 그린 선에 가장 가까운 띠의 중심으로
  const thr = 0.45 * best;
  const bands = [];
  for (let i = 0; i < sc.length; i++) {
    if (sc[i] < thr) continue;
    let j = i, peak = 0;
    while (j < sc.length && sc[j] >= thr) { peak = Math.max(peak, sc[j]); j++; }
    const last = bands[bands.length - 1];
    // 2px 이하 틈으로 붙은 이중선은 한 벽으로 (겹친 선은 1개로)
    if (last && i - last.e <= 2) { last.e = j; last.peak = Math.max(last.peak, peak); }
    else bands.push({ s: i, e: j, peak });
    i = j;
  }
  let pick = null, pd = Infinity;
  for (const b of bands) {
    if (b.peak < 0.7 * best) continue;
    const c = t0 + (b.s + b.e) / 2;
    const d = Math.abs(c - pos);
    if (d < pd) { pd = d; pick = c; }
  }
  return pick ?? pos;
}

export function snapRect(D, box) {
  let { x0, y0, x1, y1 } = box;
  for (let pass = 0; pass < 2; pass++) {
    const ny0 = snapEdge(D, true, y0, x0, x1), ny1 = snapEdge(D, true, y1, x0, x1);
    const nx0 = snapEdge(D, false, x0, y0, y1), nx1 = snapEdge(D, false, x1, y0, y1);
    x0 = nx0; x1 = nx1; y0 = ny0; y1 = ny1;
  }
  if (x1 - x0 < 2 || y1 - y0 < 2) return box;
  return { x0, y0, x1, y1 };
}

const inside = (p, r, t = 0) => p[0] >= r.x0 - t && p[0] <= r.x1 + t && p[1] >= r.y0 - t && p[1] <= r.y1 + t;

// 선분에서 박스 안쪽 부분을 빼고 바깥 조각만 남김
function clipOutside(l, E, minLen) {
  const dx = l.x2 - l.x1, dy = l.y2 - l.y1;
  let t0 = 0, t1 = 1;
  const p = [-dx, dx, -dy, dy], q = [l.x1 - E.x0, E.x1 - l.x1, l.y1 - E.y0, E.y1 - l.y1];
  for (let i = 0; i < 4; i++) {
    if (Math.abs(p[i]) < 1e-12) { if (q[i] < 0) return [l]; continue; }
    const r = q[i] / p[i];
    if (p[i] < 0) { if (r > t1) return [l]; if (r > t0) t0 = r; }
    else { if (r < t0) return [l]; if (r < t1) t1 = r; }
  }
  const out = [];
  const L = Math.hypot(dx, dy);
  const seg = (a, b) => ({ ...l, x1: l.x1 + a * dx, y1: l.y1 + a * dy, x2: l.x1 + b * dx, y2: l.y1 + b * dy });
  if (t0 * L > minLen) out.push(seg(0, t0));
  if ((1 - t1) * L > minLen) out.push(seg(t1, 1));
  return out;
}

function overlap(a, b) {
  const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const area = Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b.x1 - b.x0) * (b.y1 - b.y0));
  return area > 0 ? (ix * iy) / area : 0;
}

// edits: { add: [rect], del: [[x,y]] }
// 호가 영역 안에 완전히 들어가는지 (끝점·중간점 검사)
function arcEndsIn(a, inB) {
  for (let i = 0; i <= 8; i++) { const t = a.a0 + (a.sweep * i) / 8; if (!inB(a.cx + a.r * Math.cos(t), a.cy + a.r * Math.sin(t))) return false; }
  return true;
}
export function applyEdits(res, edits) {
  if (!res) return res;
  const tol = Math.max(1.5, 1.2 * (res.info?.stroke || 1));
  let rects = res.rects.filter((r) => !edits.del.some((p) => inside(p, r)));
  let lines = res.lines, arcs = res.arcs, circles = res.circles;
  const grid = edits.grid ? gridRects(edits.grid, res).map((r) => ({ ...r, grid: true })) : [];
  const adds = edits.add.concat(grid);
  for (const m of adds) {
    const E = { x0: m.x0 - tol, y0: m.y0 - tol, x1: m.x1 + tol, y1: m.y1 + tol };
    rects = rects.filter((r) => overlap(r, m) < 0.3);
    lines = lines.flatMap((l) => clipOutside(l, E, tol));
    const big = Math.max(m.x1 - m.x0, m.y1 - m.y0);
    arcs = arcs.filter((a) => !(inside([a.cx, a.cy], E) && a.r < big));
    circles = circles.filter((c) => !(inside([c.cx, c.cy], E) && c.r < big));
  }
  rects = rects.concat(adds.map((m) => ({ ...m, pin: true, manual: true, layer: 'OUTLINE' })));
  // CAD 작업(원·호·선·라운드·TRIM·잇기·삭제)을 한 순서대로 다시 적용
  let g = { lines: lines.slice(), arcs: arcs.slice(), circles: circles.slice(), rects };
  for (const op of edits.ops || []) {
    const tol = Math.max(3, (op.tol || 4) * 1.5);
    let out = null;
    if (op.type === 'line') { g.lines.push({ x1: op.a[0], y1: op.a[1], x2: op.b[0], y2: op.b[1], layer: 'OUTLINE', manual: true }); continue; }
    if (op.type === 'circle') { g.circles.push({ cx: op.cx, cy: op.cy, r: op.r, layer: 'OUTLINE', manual: true }); continue; }
    if (op.type === 'arc') { g.arcs.push({ cx: op.cx, cy: op.cy, r: op.r, a0: op.a0, sweep: op.sweep, layer: 'OUTLINE', manual: true }); continue; }
    if (op.type === 'fillet') {
      const i = nearestLine(g.lines, op.p1, -1, tol), j = nearestLine(g.lines, op.p2, i, tol);
      if (i < 0 || j < 0) continue;
      const f = fillet(g.lines[i], g.lines[j], op.r, op.p1, op.p2);
      if (!f) continue;
      g.lines = g.lines.slice(); g.lines[i] = f.l1; g.lines[j] = f.l2;
      g.arcs = g.arcs.concat([{ ...f.arc, manual: true }]);
      continue;
    }
    if (op.type === 'erase') {
      // 영역 안에 완전히 들어간 도형 지우기 (PDF 벡터 모드의 영역 지우기)
      const b = op.box, inB = (x, y) => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1;
      g = {
        lines: g.lines.filter((l) => !(inB(l.x1, l.y1) && inB(l.x2, l.y2))),
        arcs: g.arcs.filter((a) => !(inB(a.cx - a.r, a.cy - a.r) && inB(a.cx + a.r, a.cy + a.r)) && !arcEndsIn(a, inB)),
        circles: g.circles.filter((c) => !(inB(c.cx - c.r, c.cy - c.r) && inB(c.cx + c.r, c.cy + c.r))),
        rects: g.rects.filter((q) => !(inB(q.x0, q.y0) && inB(q.x1, q.y1))),
      };
      continue;
    }
    if (op.type === 'trim' || op.type === 'delete') {
      const sel = pick(g, op.p, tol);
      if (sel) out = op.type === 'trim' ? trim(g, sel, op.p) : remove(g, sel);
    } else if (op.type === 'join') {
      const only = ['lines', 'arcs', 'rects'];
      const s1 = pick(g, op.p1, tol, only);
      if (s1) {
        const g1 = { ...g, [s1.kind]: g[s1.kind].map((e, k) => (k === s1.i ? { ...e, __skip: 1 } : e)) };
        let s2 = null, bd = Infinity;
        for (const kind of only) g1[kind].forEach((e, k) => {
          if (e.__skip) return;
          const d = pick({ lines: [], arcs: [], circles: [], rects: [], [kind]: [e] }, op.p2, tol);
          if (d && d.d < bd) { bd = d.d; s2 = { kind, i: k, d: d.d }; }
        });
        if (s2) out = join(g, s1, s2, op.jtol || 3, op.p1, op.p2);
      }
    }
    if (out) g = out;
  }
  ({ lines, arcs, circles, rects } = g);
  return { ...res, lines, arcs, circles, rects };
}

// 점에서 선분까지 거리
export function segDist(l, p) {
  const dx = l.x2 - l.x1, dy = l.y2 - l.y1;
  const L2 = dx * dx + dy * dy || 1e-9;
  const t = Math.max(0, Math.min(1, ((p[0] - l.x1) * dx + (p[1] - l.y1) * dy) / L2));
  return Math.hypot(l.x1 + t * dx - p[0], l.y1 + t * dy - p[1]);
}
export function nearestLine(lines, p, skip = -1, maxD = 25) {
  let bi = -1, bd = maxD;
  lines.forEach((l, i) => { if (i === skip) return; const d = segDist(l, p); if (d < bd) { bd = d; bi = i; } });
  return bi;
}

// 두 선(무한 연장) 교점 P 기준, 클릭한 쪽을 남기고 반지름 r 로 라운드
export function fillet(a, b, r, pa, pb) {
  const d1 = [a.x2 - a.x1, a.y2 - a.y1], d2 = [b.x2 - b.x1, b.y2 - b.y1];
  const den = d1[0] * d2[1] - d1[1] * d2[0];
  if (Math.abs(den) < 1e-9 * Math.hypot(...d1) * Math.hypot(...d2) + 1e-12) return null; // 평행
  const t = ((b.x1 - a.x1) * d2[1] - (b.y1 - a.y1) * d2[0]) / den;
  const P = [a.x1 + t * d1[0], a.y1 + t * d1[1]];
  // 남길 끝점: 클릭 위치가 있는 쪽 (교점에서 클릭점 방향)
  const far = (l, pc) => {
    const ends = [[l.x1, l.y1], [l.x2, l.y2]];
    const dir = [pc[0] - P[0], pc[1] - P[1]];
    const sc = ends.map((e) => (e[0] - P[0]) * dir[0] + (e[1] - P[1]) * dir[1]);
    return sc[0] >= sc[1] ? ends[0] : ends[1];
  };
  const e1 = far(a, pa || [a.x1, a.y1]), e2 = far(b, pb || [b.x1, b.y1]);
  const len1 = Math.hypot(e1[0] - P[0], e1[1] - P[1]), len2 = Math.hypot(e2[0] - P[0], e2[1] - P[1]);
  if (len1 < 1e-6 || len2 < 1e-6) return null;
  const u1 = [(e1[0] - P[0]) / len1, (e1[1] - P[1]) / len1], u2 = [(e2[0] - P[0]) / len2, (e2[1] - P[1]) / len2];
  const cos = Math.max(-1, Math.min(1, u1[0] * u2[0] + u1[1] * u2[1]));
  const th = Math.acos(cos);
  if (th < 1e-3 || th > Math.PI - 1e-3) return null;
  const tl = r / Math.tan(th / 2);
  if (tl > len1 + 1e-6 || tl > len2 + 1e-6) return null; // 반지름이 너무 큼
  const T1 = [P[0] + u1[0] * tl, P[1] + u1[1] * tl], T2 = [P[0] + u2[0] * tl, P[1] + u2[1] * tl];
  const bis = [u1[0] + u2[0], u1[1] + u2[1]], bl = Math.hypot(...bis);
  const dc = r / Math.sin(th / 2);
  const C = [P[0] + bis[0] / bl * dc, P[1] + bis[1] / bl * dc];
  const a0 = Math.atan2(T1[1] - C[1], T1[0] - C[0]), a1 = Math.atan2(T2[1] - C[1], T2[0] - C[0]);
  let sweep = a1 - a0;
  while (sweep > Math.PI) sweep -= 2 * Math.PI;
  while (sweep <= -Math.PI) sweep += 2 * Math.PI;
  return {
    l1: { ...a, x1: T1[0], y1: T1[1], x2: e1[0], y2: e1[1] },
    l2: { ...b, x1: T2[0], y1: T2[1], x2: e2[0], y2: e2[1] },
    arc: { cx: C[0], cy: C[1], r, a0, sweep, layer: 'OUTLINE' },
    P, tl,
  };
}

// 세 점을 지나는 호 (시작 → 경유 → 끝)
export function arc3(p1, p2, p3) {
  const [ax, ay] = p1, [bx, by] = p2, [cx, cy] = p3;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-6) return null;
  const ux = ((ax * ax + ay * ay) * (by - cy) + (bx * bx + by * by) * (cy - ay) + (cx * cx + cy * cy) * (ay - by)) / d;
  const uy = ((ax * ax + ay * ay) * (cx - bx) + (bx * bx + by * by) * (ax - cx) + (cx * cx + cy * cy) * (bx - ax)) / d;
  const r = Math.hypot(ax - ux, ay - uy);
  const ang = (x, y) => Math.atan2(y - uy, x - ux);
  const a0 = ang(ax, ay), am = ang(bx, by), a1 = ang(cx, cy);
  const norm = (v) => { v %= 2 * Math.PI; return v < 0 ? v + 2 * Math.PI : v; };
  // 경유점이 반시계(+) 방향 범위 안에 있으면 + 방향, 아니면 - 방향
  const ccw = norm(am - a0) < norm(a1 - a0);
  const sweep = ccw ? norm(a1 - a0) : -norm(a0 - a1);
  return { cx: ux, cy: uy, r, a0, sweep, layer: 'OUTLINE' };
}

// 클릭 위치를 포함하는 가장 작은 사각형
export function rectAt(rects, p) {
  let best = null, ba = Infinity;
  for (const r of rects) {
    if (!inside(p, r)) continue;
    const a = (r.x1 - r.x0) * (r.y1 - r.y0);
    if (a < ba) { ba = a; best = r; }
  }
  return best;
}

// 이미지 회전/자르기 시 수동 지정 좌표 변환
export function transformEdits(edits, fn) {
  const tr = (r) => {
    const a = fn(r.x0, r.y0), b = fn(r.x1, r.y1);
    return { x0: Math.min(a[0], b[0]), y0: Math.min(a[1], b[1]), x1: Math.max(a[0], b[0]), y1: Math.max(a[1], b[1]) };
  };
  // 벡터 편집(원·호·라운드)은 회전/자르기 때 좌표를 같이 옮김 (회전은 각도도 돌림)
  const o = fn(0, 0), ex = fn(1, 0);
  const rot = Math.atan2(ex[1] - o[1], ex[0] - o[0]);
  const pt = ([x, y]) => fn(x, y);
  return {
    add: edits.add.map(tr), del: edits.del.map(pt), grid: null,
    area: null,
    ops: (edits.ops || []).map((o) => {
      const q = { ...o };
      for (const k of ['p', 'p1', 'p2', 'a', 'b']) if (q[k]) q[k] = pt(q[k]);
      if (q.cx !== undefined) { [q.cx, q.cy] = fn(q.cx, q.cy); if (q.a0 !== undefined) q.a0 += rot; }
      return q;
    }),
  };
}

// ───────── 핀 배열 자동 추가 ─────────
// 커넥터 외곽(핀 제외) 경계
export function outlineBounds(res) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (x, y) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
  res.lines.forEach((l) => { add(l.x1, l.y1); add(l.x2, l.y2); });
  res.arcs.forEach((a) => { add(a.cx - a.r, a.cy - a.r); add(a.cx + a.r, a.cy + a.r); });
  res.circles.forEach((a) => { add(a.cx - a.r, a.cy - a.r); add(a.cx + a.r, a.cy + a.r); });
  res.rects.filter((r) => !r.pin).forEach((r) => { add(r.x0, r.y0); add(r.x1, r.y1); });
  if (x0 === Infinity) return { x0: 0, y0: 0, x1: res.width, y1: res.height };
  return { x0, y0, x1, y1 };
}

// grid: { rows, cols, w, h, px, py, cy, dx } (원본 px). 외곽 폭 중앙(+dx)에 정렬
export function gridRects(grid, res) {
  const b = outlineBounds(res);
  const cx = (b.x0 + b.x1) / 2 + (grid.dx || 0);
  const totW = (grid.cols - 1) * grid.px + grid.w, totH = (grid.rows - 1) * grid.py + grid.h;
  const left = cx - totW / 2, top = grid.cy - totH / 2;
  const out = [];
  for (let r = 0; r < grid.rows; r++) {
    for (let c = 0; c < grid.cols; c++) {
      const x0 = left + c * grid.px, y0 = top + r * grid.py;
      out.push({ x0, y0, x1: x0 + grid.w, y1: y0 + grid.h });
    }
  }
  return out;
}

const med = (a) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[b.length >> 1] : 0; };

// 인식된 핀(가장 큰 같은 크기 묶음)에서 배열 값 추정
export function guessGrid(res, extra = []) {
  const b = outlineBounds(res);
  const pins = res.rects.filter((r) => r.pin).concat(extra);
  const groups = [];
  for (const r of pins) {
    const w = r.x1 - r.x0, h = r.y1 - r.y0;
    let g = groups.find((q) => Math.abs(q.w - w) < 0.15 * q.w && Math.abs(q.h - h) < 0.15 * q.h);
    if (!g) groups.push((g = { w, h, items: [] }));
    g.items.push(r);
  }
  // 정사각에 가까운(가로세로비 2.5 이하) 묶음 중 개수가 많은 것, 같으면 큰 것
  const best = groups
    .filter((g) => g.items.length >= 2 && Math.max(g.w, g.h) / Math.min(g.w, g.h) <= 2.5)
    .sort((a, c) => c.items.length - a.items.length || c.w * c.h - a.w * a.h)[0];
  if (!best) {
    const W = b.x1 - b.x0, s = Math.max(4, 0.07 * W);
    return { rows: 1, cols: 6, w: s, h: s, px: 1.3 * s, py: 1.6 * s, cy: (b.y0 + b.y1) / 2, dx: 0 };
  }
  const items = best.items.map((r) => ({ cx: (r.x0 + r.x1) / 2, cy: (r.y0 + r.y1) / 2, w: r.x1 - r.x0, h: r.y1 - r.y0 }));
  const w = med(items.map((i) => i.w)), h = med(items.map((i) => i.h));
  items.sort((a, c) => a.cy - c.cy);
  const rows = [];
  for (const it of items) {
    const row = rows.find((rw) => Math.abs(rw.cy - it.cy) < h / 2);
    if (row) { row.items.push(it); row.cy = row.items.reduce((s2, q) => s2 + q.cy, 0) / row.items.length; }
    else rows.push({ cy: it.cy, items: [it] });
  }
  rows.sort((a, c) => a.cy - c.cy);
  const cols = Math.max(...rows.map((rw) => rw.items.length));
  const dxs = [];
  for (const rw of rows) {
    const xs = rw.items.map((i) => i.cx).sort((a, c) => a - c);
    for (let i = 1; i < xs.length; i++) dxs.push(xs[i] - xs[i - 1]);
  }
  const dys = rows.slice(1).map((rw, i) => rw.cy - rows[i].cy);
  return {
    rows: rows.length, cols, w, h,
    px: med(dxs) || 1.3 * w,
    py: med(dys) || 1.6 * h,
    cy: (rows[0].cy + rows[rows.length - 1].cy) / 2,
    dx: 0, // 외곽 폭 가운데 정렬 (필요하면 사용자가 오프셋 입력)
  };
}
