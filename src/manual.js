// 핀 구멍 수동 지정: 사용자가 그린 박스를 벽 중심선에 스냅하고, 자동 결과에 반영한다.
// 모든 좌표는 원본 이미지 픽셀(y 아래 방향).

// 원본 이미지의 어두움(0=흰색, 1=검정) 배열
export function darknessOf(img) {
  const w = img.naturalWidth, h = img.naturalHeight;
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
  for (const m of edits.add) {
    const E = { x0: m.x0 - tol, y0: m.y0 - tol, x1: m.x1 + tol, y1: m.y1 + tol };
    rects = rects.filter((r) => overlap(r, m) < 0.3);
    lines = lines.flatMap((l) => clipOutside(l, E, tol));
    const big = Math.max(m.x1 - m.x0, m.y1 - m.y0);
    arcs = arcs.filter((a) => !(inside([a.cx, a.cy], E) && a.r < big));
    circles = circles.filter((c) => !(inside([c.cx, c.cy], E) && c.r < big));
  }
  rects = rects.concat(edits.add.map((m) => ({ ...m, pin: true, manual: true, layer: 'OUTLINE' })));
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
