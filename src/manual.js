// 핀 구멍 수동 지정: 사용자가 그린 박스를 벽 중심선에 스냅하고, 자동 결과에 반영한다.
// 모든 좌표는 원본 이미지 픽셀(y 아래 방향).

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
  return { ...res, lines, arcs, circles, rects };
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
  return { add: edits.add.map(tr), del: edits.del.map(([x, y]) => fn(x, y)), grid: null };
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
