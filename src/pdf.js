// PDF 입력: 페이지를 이미지로 그리기 + 벡터 경로(선·곡선·사각형)를 DXF 도형으로 추출
// pdf.js(Apache-2.0)는 vendor/pdfjs 에 내장 — 외부 CDN 없이 동작
let lib = null;
async function pdfjs() {
  if (lib) return lib;
  lib = await import('../vendor/pdfjs/pdf.min.mjs');
  lib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
  return lib;
}

export async function openPdf(buf) {
  const L = await pdfjs();
  return L.getDocument({ data: new Uint8Array(buf), isEvalSupported: false }).promise;
}

export const isPdf = (f) => !!f && (f.type === 'application/pdf' || /\.pdf$/i.test(f.name || ''));

// 긴 변이 maxDim px 가 되도록 페이지를 흰 바탕 캔버스에 그림
export async function renderPage(page, maxDim = 2000) {
  const v1 = page.getViewport({ scale: 1 });
  const s = Math.min(8, maxDim / Math.max(v1.width, v1.height));
  const vp = page.getViewport({ scale: s });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  // intent 'print': requestAnimationFrame 을 쓰지 않아 탭이 뒤에 있어도 멈추지 않음
  await page.render({ canvasContext: g, viewport: vp, intent: 'print' }).promise;
  return { canvas: c, viewport: vp };
}

// ───────── 벡터 추출 ─────────
const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const ap = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const bez = (p0, c1, c2, p3, t) => {
  const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return [a * p0[0] + b * c1[0] + c * c2[0] + d * p3[0], a * p0[1] + b * c1[1] + c * c2[1] + d * p3[1]];
};
function circ3(a, b, c) {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-9) return null;
  const A = a[0] ** 2 + a[1] ** 2, B = b[0] ** 2 + b[1] ** 2, C = c[0] ** 2 + c[1] ** 2;
  const cx = (A * (b[1] - c[1]) + B * (c[1] - a[1]) + C * (a[1] - b[1])) / d;
  const cy = (A * (c[0] - b[0]) + B * (a[0] - c[0]) + C * (b[0] - a[0])) / d;
  return { cx, cy, r: Math.hypot(a[0] - cx, a[1] - cy) };
}
const wrap = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a <= -Math.PI) a += 2 * Math.PI; return a; };

// 3차 베지어 → 원호 (원에 충분히 가까우면) 또는 꺾은선
function curveTo(out, p0, c1, c2, p3, tol) {
  const chord = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
  const pm = bez(p0, c1, c2, p3, 0.5);
  const c = circ3(p0, pm, p3);
  if (c && c.r < 1e5 && chord > 0.5) {
    let ok = true;
    for (const t of [0.15, 0.3, 0.7, 0.85]) {
      const q = bez(p0, c1, c2, p3, t);
      if (Math.abs(Math.hypot(q[0] - c.cx, q[1] - c.cy) - c.r) > Math.max(tol, 0.004 * c.r)) { ok = false; break; }
    }
    if (ok) {
      const a0 = Math.atan2(p0[1] - c.cy, p0[0] - c.cx), am = Math.atan2(pm[1] - c.cy, pm[0] - c.cx), a3 = Math.atan2(p3[1] - c.cy, p3[0] - c.cx);
      const sweep = wrap(am - a0) + wrap(a3 - am);
      if (Math.abs(sweep) > 1e-3) { out.arcs.push({ cx: c.cx, cy: c.cy, r: c.r, a0, sweep }); return; }
    }
  }
  // 직선에 가까우면 선 하나, 아니면 잘게 나눔
  const flat = Math.max(segD(c1, p0, p3), segD(c2, p0, p3));
  if (flat <= tol) { pushLine(out, p0, p3); return; }
  const n = Math.min(32, Math.max(4, Math.ceil(Math.sqrt(flat / tol) * 3)));
  let prev = p0;
  for (let i = 1; i <= n; i++) { const q = bez(p0, c1, c2, p3, i / n); pushLine(out, prev, q); prev = q; }
}
function segD(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1e-12;
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2));
  return Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]);
}
function pushLine(out, a, b) {
  if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.05) return;
  out.lines.push({ x1: a[0], y1: a[1], x2: b[0], y2: b[1] });
}

// 한 부분경로가 축정렬 사각형이면 사각형으로
function asRect(pts) {
  let q = pts.slice();
  if (q.length === 5 && Math.hypot(q[0][0] - q[4][0], q[0][1] - q[4][1]) < 0.05) q = q.slice(0, 4);
  if (q.length !== 4) return null;
  const xs = q.map((p) => p[0]), ys = q.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const e = 0.05 + 0.002 * Math.max(x1 - x0, y1 - y0);
  for (const p of q) if (!((Math.abs(p[0] - x0) < e || Math.abs(p[0] - x1) < e) && (Math.abs(p[1] - y0) < e || Math.abs(p[1] - y1) < e))) return null;
  for (let i = 0; i < 4; i++) { const a = q[i], b = q[(i + 1) % 4]; if (Math.abs(a[0] - b[0]) > e && Math.abs(a[1] - b[1]) > e) return null; }
  return { x0, y0, x1, y1 };
}

const nearWhite = (c) => c && c[0] > 235 && c[1] > 235 && c[2] > 235;

// viewport: renderPage 가 쓴 것과 같은 뷰포트 → 결과 좌표가 캔버스 px 와 일치
export async function extractVectors(page, viewport) {
  const L = await pdfjs();
  const O = L.OPS;
  const ol = await page.getOperatorList();
  const out = { lines: [], arcs: [], circles: [], rects: [] };
  const tol = 0.25; // px
  let ctm = viewport.transform.slice();
  const stack = [];
  let gs = { stroke: [0, 0, 0], fill: [0, 0, 0] };
  let path = []; // [{pts:[[x,y]...], segs:[...], closed}]
  let cur = null;
  const start = (p) => { cur = { segs: [], start: p, last: p, closed: false }; path.push(cur); };
  const emit = (doStroke, doFill) => {
    const col = doStroke ? gs.stroke : gs.fill;
    if ((!doStroke && !doFill) || nearWhite(col)) { path = []; cur = null; return; }
    for (const sp of path) {
      if (!sp.segs.length) continue;
      // 직선만으로 된 닫힌 부분경로가 사각형이면 사각형 하나로
      if (sp.segs.every((s) => s.t === 'L')) {
        const pts = [sp.start, ...sp.segs.map((s) => s.p)];
        const r = asRect(pts);
        if (r && r.x1 - r.x0 > 0.8 && r.y1 - r.y0 > 0.8 && (sp.closed || pts.length === 5)) { out.rects.push(r); continue; }
      }
      let prev = sp.start;
      for (const s of sp.segs) {
        if (s.t === 'L') pushLine(out, prev, s.p);
        else curveTo(out, prev, s.c1, s.c2, s.p, tol);
        prev = s.p;
      }
      if (sp.closed) pushLine(out, prev, sp.start);
    }
    path = []; cur = null;
  };
  const rgb = (a) => (a.length >= 3 ? [a[0], a[1], a[2]] : [a[0], a[0], a[0]]);
  for (let i = 0; i < ol.fnArray.length; i++) {
    const fn = ol.fnArray[i], args = ol.argsArray[i];
    switch (fn) {
      case O.save: stack.push({ ctm: ctm.slice(), gs: { ...gs } }); break;
      case O.restore: { const s = stack.pop(); if (s) { ctm = s.ctm; gs = s.gs; } break; }
      case O.transform: ctm = mul(ctm, args); break;
      case O.paintFormXObjectBegin: stack.push({ ctm: ctm.slice(), gs: { ...gs } }); if (args[0]) ctm = mul(ctm, args[0]); break;
      case O.paintFormXObjectEnd: { const s = stack.pop(); if (s) { ctm = s.ctm; gs = s.gs; } break; }
      case O.setStrokeRGBColor: gs.stroke = rgb(args); break;
      case O.setFillRGBColor: gs.fill = rgb(args); break;
      case O.setStrokeGray: gs.stroke = [args[0] * 255, args[0] * 255, args[0] * 255]; break;
      case O.setFillGray: gs.fill = [args[0] * 255, args[0] * 255, args[0] * 255]; break;
      case O.constructPath: {
        const [ops, co] = args;
        let j = 0;
        for (const op of ops) {
          if (op === O.rectangle) {
            const x = co[j++], y = co[j++], w = co[j++], h = co[j++];
            const a = ap(ctm, x, y);
            start(a);
            for (const p of [ap(ctm, x + w, y), ap(ctm, x + w, y + h), ap(ctm, x, y + h)]) { cur.segs.push({ t: 'L', p }); cur.last = p; }
            cur.closed = true; cur = null;
          } else if (op === O.moveTo) { start(ap(ctm, co[j++], co[j++])); }
          else if (op === O.lineTo) { const p = ap(ctm, co[j++], co[j++]); if (!cur) start(p); else { cur.segs.push({ t: 'L', p }); cur.last = p; } }
          else if (op === O.curveTo || op === O.curveTo2 || op === O.curveTo3) {
            let c1, c2, p;
            if (op === O.curveTo) { c1 = ap(ctm, co[j], co[j + 1]); c2 = ap(ctm, co[j + 2], co[j + 3]); p = ap(ctm, co[j + 4], co[j + 5]); j += 6; }
            else if (op === O.curveTo2) { c1 = cur ? cur.last : null; c2 = ap(ctm, co[j], co[j + 1]); p = ap(ctm, co[j + 2], co[j + 3]); j += 4; }
            else { c1 = ap(ctm, co[j], co[j + 1]); c2 = p = ap(ctm, co[j + 2], co[j + 3]); j += 4; }
            if (!cur) start(c1 || p);
            cur.segs.push({ t: 'C', c1: c1 || cur.last, c2, p }); cur.last = p;
          } else if (op === O.closePath) { if (cur) { cur.closed = true; start(cur.start); } } // 닫은 뒤 현재점 = 시작점
        }
        break;
      }
      case O.stroke: emit(true, false); break;
      case O.closeStroke: if (path.length) path[path.length - 1].closed = true; emit(true, false); break;
      case O.fill: case O.eoFill: emit(false, true); break;
      case O.fillStroke: case O.eoFillStroke: emit(true, true); break;
      case O.closeFillStroke: case O.closeEOFillStroke: if (path.length) path[path.length - 1].closed = true; emit(true, true); break;
      case O.endPath: path = []; cur = null; break; // 클리핑 경로 등 — 그리지 않음
      default: break;
    }
  }
  return tidy(out);
}

// 겹친 중복 제거 · 같은 원의 호 조각을 합쳐 원으로
function tidy(g) {
  const key = (v) => Math.round(v * 4);
  const seen = new Set();
  g.lines = g.lines.filter((l) => {
    const a = `${key(l.x1)},${key(l.y1)}`, b = `${key(l.x2)},${key(l.y2)}`;
    const k = a < b ? a + '|' + b : b + '|' + a;
    if (seen.has(k)) return false; seen.add(k); return true;
  });
  const rs = new Set();
  g.rects = g.rects.filter((r) => { const k = [r.x0, r.y0, r.x1, r.y1].map(key).join(','); if (rs.has(k)) return false; rs.add(k); return true; });
  // 같은 중심·반지름 호 묶기
  const groups = new Map();
  for (const a of g.arcs) {
    const k = `${Math.round(a.cx * 2)},${Math.round(a.cy * 2)},${Math.round(a.r * 2)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(a);
  }
  const arcs = [];
  for (const list of groups.values()) {
    const total = list.reduce((s, a) => s + Math.abs(a.sweep), 0);
    if (total > 2 * Math.PI - 0.05 && total < 2 * Math.PI + 0.3) {
      const a = list[0];
      g.circles.push({ cx: list.reduce((s, q) => s + q.cx, 0) / list.length, cy: list.reduce((s, q) => s + q.cy, 0) / list.length, r: a.r });
      continue;
    }
    // 이어지는 호 조각을 하나로 (끝각 = 다음 시작각)
    const dir = (a) => (a.sweep >= 0 ? a : { ...a, a0: a.a0 + a.sweep, sweep: -a.sweep });
    const L = list.map(dir).sort((p, q) => p.a0 - q.a0);
    const merged = [];
    for (const a of L) {
      const m = merged.find((q) => Math.abs(wrap(q.a0 + q.sweep - a.a0)) < 0.01);
      if (m) m.sweep += a.sweep; else merged.push({ ...a });
    }
    arcs.push(...merged);
  }
  g.arcs = arcs;
  // 핀 후보: 크기가 같은 사각형이 둘 이상
  for (const r of g.rects) {
    const w = r.x1 - r.x0, h = r.y1 - r.y0;
    r.pin = g.rects.some((q) => q !== r && Math.abs(q.x1 - q.x0 - w) < 0.15 * w && Math.abs(q.y1 - q.y0 - h) < 0.15 * h);
  }
  return g;
}

// 확대 시 선명하게: 보이는 영역만 화면 해상도로 다시 그림
// src = { page, s0(작업 이미지 1px 당 PDF 배율), ox, oy(작업 이미지가 페이지에서 시작하는 위치, px) }
// 영역 (x0,y0)-(x1,y1) 은 작업 이미지 좌표, k = 작업 1px 당 화면 픽셀
let hiTask = null;
export async function renderRegion(src, x0, y0, x1, y1, k, exclusive = true) {
  if (exclusive && hiTask) { try { hiTask.cancel(); } catch {} hiTask = null; }
  const w = Math.max(1, Math.round((x1 - x0) * k)), h = Math.max(1, Math.round((y1 - y0) * k));
  const vp = src.page.getViewport({ scale: src.s0 * k });
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  const task = src.page.render({ canvasContext: g, viewport: vp, intent: 'print', transform: [1, 0, 0, 1, -(src.ox + x0) * k, -(src.oy + y0) * k] });
  if (exclusive) hiTask = task;
  try { await task.promise; } catch (e) { if (hiTask === task) hiTask = null; if (!exclusive) throw e; return null; }
  if (hiTask === task) hiTask = null;
  return c;
}

// PDF 글자 정보에서 영역 안 글자 읽기 (작업 이미지 좌표). 줄 단위로 묶어 반환
export async function textInBox(src, x0, y0, x1, y1) {
  const vp = src.page.getViewport({ scale: src.s0 });
  const tc = await src.page.getTextContent();
  const items = [];
  for (const it of tc.items) {
    if (!it.str || !it.str.trim()) continue;
    const m = (await pdfjs()).Util.transform(vp.transform, it.transform);
    const fh = Math.hypot(m[2], m[3]) || 10;
    const x = m[4] - src.ox, y = m[5] - src.oy; // 글자 기준선 왼쪽
    const wpx = (it.width || 0) * src.s0;
    const cx = x + wpx / 2, cy = y - fh * 0.35;
    if (cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1) items.push({ x, y, fh, s: it.str });
  }
  items.sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const it of items) {
    const L = lines.find((l) => Math.abs(l.y - it.y) < it.fh * 0.5);
    if (L) L.items.push(it); else lines.push({ y: it.y, items: [it] });
  }
  return lines.map((l) => l.items.sort((a, b) => a.x - b.x).map((i) => i.s).join(' ').replace(/\s+/g, ' ').trim()).join('\n');
}
