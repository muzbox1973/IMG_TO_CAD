import { toDXF } from './dxf.js';
import { darknessOf, snapRect, applyEdits, rectAt } from './manual.js';

const $ = (id) => document.getElementById(id);
const cvSrc = $('cvSrc'), cvDst = $('cvDst');
const state = {
  img: null, name: 'drawing', res: null, removedCanvas: null, view: null, job: 0,
  dark: null,                 // 수동 지정 스냅용 어두움 맵
  edits: { add: [], del: [] }, // 수동 지정
  history: [],                // 되돌리기용 스냅샷
  pinMode: false,
  draft: null,                // 드래그 중인 박스
};
const final = () => applyEdits(state.res, state.edits);

let worker = null;
try { worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }); } catch { worker = null; }

const toastEl = Object.assign(document.createElement('div'), { className: 'toast' });
document.body.appendChild(toastEl);
let toastT;
function toast(msg) {
  toastEl.textContent = msg; toastEl.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

// ───────── 입력 (파일 · 끌어놓기 · 클립보드) ─────────
function loadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    state.img = img;
    state.name = (name || 'drawing').replace(/\.[^.]+$/, '');
    state.view = null;
    state.dark = null;
    state.edits = { add: [], del: [] };
    state.history = [];
    updateEditButtons();
    $('drop').classList.add('hidden');
    run();
  };
  img.onerror = () => alert('이미지를 읽을 수 없습니다.');
  img.src = url;
}
$('file').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) loadBlob(f, f.name); e.target.value = ''; });
$('sample').addEventListener('click', async () => {
  const r = await fetch('samples/connector.png');
  loadBlob(await r.blob(), 'connector.png');
});

// Ctrl+V (어디서든)
window.addEventListener('paste', (e) => {
  const items = e.clipboardData ? [...e.clipboardData.items] : [];
  const it = items.find((x) => x.type.startsWith('image/'));
  if (it) { e.preventDefault(); loadBlob(it.getAsFile(), 'pasted'); toast('클립보드 이미지를 불러왔습니다'); }
  else if (items.length && !(e.target instanceof HTMLInputElement)) toast('클립보드에 이미지가 없습니다');
});
// [클립보드 붙여넣기] 버튼
$('pasteBtn').addEventListener('click', async () => {
  if (!navigator.clipboard || !navigator.clipboard.read) { toast('이 브라우저에서는 Ctrl+V 로 붙여넣어 주세요'); return; }
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find((t) => t.startsWith('image/'));
      if (type) { loadBlob(await item.getType(type), 'pasted'); toast('클립보드 이미지를 불러왔습니다'); return; }
    }
    toast('클립보드에 이미지가 없습니다. 이미지를 복사한 뒤 다시 눌러주세요');
  } catch {
    toast('클립보드 접근이 거부되었습니다. Ctrl+V 로 붙여넣어 주세요');
  }
});

const views = $('views');
['dragenter', 'dragover'].forEach((t) => views.addEventListener(t, (e) => { e.preventDefault(); $('drop').classList.remove('hidden'); $('drop').classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => views.addEventListener(t, (e) => {
  e.preventDefault(); $('drop').classList.remove('over');
  if (state.img) $('drop').classList.add('hidden');
}));
views.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f && f.type.startsWith('image/')) loadBlob(f, f.name); });

// ───────── 설정 ─────────
const optIds = ['threshold', 'mergeGap', 'tolerance', 'removeAnnotations', 'removeText', 'detectRects', 'fitArcs'];
function opts() {
  return {
    threshold: +$('threshold').value,
    mergeGap: +$('mergeGap').value,
    tolerance: +$('tolerance').value,
    removeAnnotations: $('removeAnnotations').checked,
    removeText: $('removeText').checked,
    detectRects: $('detectRects').checked,
    fitArcs: $('fitArcs').checked,
  };
}
function labels() {
  const o = opts();
  $('thrVal').textContent = o.threshold ? o.threshold : '자동';
  $('gapVal').textContent = o.mergeGap.toFixed(1) + ' px';
  $('tolVal').textContent = o.tolerance.toFixed(1) + ' px';
}
let deb;
optIds.forEach((id) => $(id).addEventListener('input', () => { labels(); clearTimeout(deb); deb = setTimeout(run, 250); }));
['showRemoved', 'ghost', 'showNodes'].forEach((id) => $(id).addEventListener('change', draw));
$('realWidth').addEventListener('input', updateStats);

// ───────── 변환 ─────────
function rasterize(img) {
  const maxDim = Math.max(img.naturalWidth, img.naturalHeight);
  const k = Math.max(1, Math.min(4, 1800 / maxDim));
  const w = Math.round(img.naturalWidth * k), h = Math.round(img.naturalHeight * k);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
  g.drawImage(img, 0, 0, w, h);
  return { data: g.getImageData(0, 0, w, h), k: w / img.naturalWidth };
}

async function run() {
  if (!state.img) return;
  const id = ++state.job;
  $('busy').hidden = false;
  // 표시 갱신 기회만 주고 진행 (rAF 는 백그라운드 탭에서 멈추므로 사용하지 않음)
  await new Promise((r) => setTimeout(r, 30));
  const { data, k } = rasterize(state.img);
  const payload = { img: { width: data.width, height: data.height, data: data.data }, k, opts: opts(), id };
  let res;
  try {
    if (worker) {
      res = await new Promise((resolve, reject) => {
        const done = () => { worker.removeEventListener('message', onMsg); worker.removeEventListener('error', onErr); };
        const onMsg = (e) => {
          if (e.data.id !== id) return;
          done();
          e.data.error ? reject(new Error(e.data.error)) : resolve(e.data.res);
        };
        const onErr = (e) => { done(); reject(Object.assign(new Error(e.message || 'worker error'), { worker: true })); };
        worker.addEventListener('message', onMsg);
        worker.addEventListener('error', onErr);
        worker.postMessage(payload, [data.data.buffer]);
      });
    } else {
      const { convert } = await import('./engine.js');
      res = convert(payload.img, k, payload.opts);
    }
  } catch (err) {
    if (err.worker) {
      // 워커를 쓸 수 없는 환경: 메인 스레드에서 재시도
      worker = null;
      return run();
    }
    console.error(err);
    if (id === state.job) { $('busy').hidden = true; alert('변환 실패: ' + err.message); }
    return;
  }
  if (id !== state.job) return;
  state.res = res;
  state.removedCanvas = maskCanvas(res.removed, res.maskW, res.maskH);
  $('busy').hidden = true;
  $('download').disabled = false;
  updateStats();
  draw();
}

function maskCanvas(mask, w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  const id = g.createImageData(w, h);
  for (let i = 0; i < w * h; i++) if (mask[i]) { id.data[i * 4] = 255; id.data[i * 4 + 1] = 40; id.data[i * 4 + 2] = 70; id.data[i * 4 + 3] = 255; }
  g.putImageData(id, 0, 0);
  return c;
}

function scale() {
  const r = state.res;
  const wmm = parseFloat($('realWidth').value);
  if (!r || !(wmm > 0)) return 1;
  const b = bounds(final());
  return wmm / Math.max(1e-6, b.x1 - b.x0);
}
function bounds(r) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (x, y) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
  r.lines.forEach((l) => { add(l.x1, l.y1); add(l.x2, l.y2); });
  r.rects.forEach((q) => { add(q.x0, q.y0); add(q.x1, q.y1); });
  r.arcs.forEach((a) => { add(a.cx - a.r, a.cy - a.r); add(a.cx + a.r, a.cy + a.r); });
  r.circles.forEach((a) => { add(a.cx - a.r, a.cy - a.r); add(a.cx + a.r, a.cy + a.r); });
  if (x0 === Infinity) return { x0: 0, y0: 0, x1: r.width, y1: r.height };
  return { x0, y0, x1, y1 };
}

function updateStats() {
  if (!state.res) return;
  const r = final();
  const s = scale();
  const b = bounds(r);
  $('scaleInfo').textContent = `1 px = ${s.toFixed(4)} mm · 도면 ${((b.x1 - b.x0) * s).toFixed(1)} × ${((b.y1 - b.y0) * s).toFixed(1)} mm`;
  const pins = r.rects.filter((q) => q.pin).length;
  const manual = r.rects.filter((q) => q.manual).length;
  const rows = [
    ['원본 크기', `${Math.round(r.width)} × ${Math.round(r.height)} px`],
    ['선 (LINE)', r.lines.length],
    ['호 (ARC)', r.arcs.length],
    ['원 (CIRCLE)', r.circles.length],
    ['핀 사각형', manual ? `${pins} (직접 지정 ${manual})` : pins],
    ['기타 사각형', r.rects.length - pins],
    ['제거된 원문자', r.balloons.length],
    ['선 두께 추정', r.info.stroke.toFixed(2) + ' px'],
    ['처리 시간', r.info.ms + ' ms'],
  ];
  $('stats').innerHTML = rows.map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join('');
}

$('download').addEventListener('click', () => {
  if (!state.res) return;
  const blob = new Blob([toDXF(final(), scale())], { type: 'application/dxf' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = state.name + '.dxf';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});

// ───────── 핀 구멍 직접 지정 ─────────
function setPinMode(on) {
  state.pinMode = on;
  $('pinMode').classList.toggle('on', on);
  $('pinMode').textContent = on ? '■ 지정 모드 켜짐 (Esc 로 끄기)' : '□ 핀 구멍 지정 모드';
  views.classList.toggle('pinmode', on);
  $('foot').textContent = on
    ? '지정 모드 · 드래그: 핀 구멍 사각형 그리기 · 클릭: 사각형 삭제 · 오른쪽/가운데 버튼 드래그: 이동 · 휠: 확대 · Ctrl+Z: 되돌리기 · Esc: 끄기'
    : '휠: 확대/축소 · 드래그: 이동 · 더블클릭: 화면 맞춤 · Ctrl+V: 이미지 붙여넣기 — 두 미리보기는 같이 움직입니다. 모든 처리는 브라우저 안에서만 이뤄집니다.';
  draw();
}
$('pinMode').addEventListener('click', () => {
  if (!state.res) { toast('먼저 이미지를 불러오세요'); return; }
  setPinMode(!state.pinMode);
});
function commit(mutator) {
  state.history.push(JSON.stringify(state.edits));
  mutator(state.edits);
  updateEditButtons(); updateStats(); draw();
}
function updateEditButtons() {
  $('undoEdit').disabled = !state.history.length;
  $('clearEdits').disabled = !(state.edits.add.length || state.edits.del.length);
}
function undo() {
  if (!state.history.length) return;
  state.edits = JSON.parse(state.history.pop());
  updateEditButtons(); updateStats(); draw();
}
$('undoEdit').addEventListener('click', undo);
$('clearEdits').addEventListener('click', () => commit((e) => { e.add = []; e.del = []; }));
window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement) return;
  if (e.key === 'Escape' && state.pinMode) setPinMode(false);
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
});

function toImage(cv, e) {
  const r = cv.getBoundingClientRect(), v = state.view;
  return [(e.clientX - r.left - v.tx) / v.s, (e.clientY - r.top - v.ty) / v.s];
}

function addBox(a, b) {
  let box = { x0: Math.min(a[0], b[0]), y0: Math.min(a[1], b[1]), x1: Math.max(a[0], b[0]), y1: Math.max(a[1], b[1]) };
  if ($('snapEdit').checked) {
    if (!state.dark) state.dark = darknessOf(state.img);
    box = snapRect(state.dark, box);
  }
  commit((ed) => ed.add.push(box));
}

function clickAt(p) {
  const hit = rectAt(final().rects, p);
  if (!hit) { toast('삭제할 사각형이 없습니다. 드래그해서 그리세요'); return; }
  commit((ed) => {
    const i = ed.add.findIndex((m) => Math.abs(m.x0 - hit.x0) < 1e-6 && Math.abs(m.y0 - hit.y0) < 1e-6 && Math.abs(m.x1 - hit.x1) < 1e-6);
    if (i >= 0) ed.add.splice(i, 1);
    else ed.del.push([(hit.x0 + hit.x1) / 2, (hit.y0 + hit.y1) / 2]);
  });
}

// ───────── 미리보기 (동기화된 확대/이동) ─────────
function fitView() {
  const r = state.res || (state.img && { width: state.img.naturalWidth, height: state.img.naturalHeight });
  if (!r) return;
  const W = cvSrc.clientWidth, H = cvSrc.clientHeight;
  const s = Math.min(W / r.width, H / r.height) * 0.92;
  state.view = { s, tx: (W - r.width * s) / 2, ty: (H - r.height * s) / 2 };
}

function prep(cv) {
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  return g;
}

function drawEditOverlay(g, r, v) {
  if (!state.pinMode) return;
  g.lineWidth = 1.5 / v.s;
  // 지정 모드에서는 사각형을 구분해 보여줌 (저장은 한 색상)
  for (const q of r.rects) {
    g.strokeStyle = q.manual ? '#ffb547' : 'rgba(55,226,160,.9)';
    g.setLineDash(q.manual ? [] : [4 / v.s, 3 / v.s]);
    g.strokeRect(q.x0, q.y0, q.x1 - q.x0, q.y1 - q.y0);
  }
  g.setLineDash([]);
  if (state.draft) {
    const [a, b] = state.draft;
    g.strokeStyle = '#ffb547'; g.setLineDash([5 / v.s, 4 / v.s]);
    g.fillStyle = 'rgba(255,181,71,.12)';
    g.fillRect(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]));
    g.strokeRect(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]));
    g.setLineDash([]);
  }
}

function draw() {
  if (!state.img) return;
  if (!state.view) fitView();
  const v = state.view;
  const r = state.res ? final() : null;
  // 변환 전
  let g = prep(cvSrc);
  g.save();
  g.translate(v.tx, v.ty); g.scale(v.s, v.s);
  g.imageSmoothingEnabled = v.s < 2;
  g.drawImage(state.img, 0, 0);
  if (r && $('showRemoved').checked && state.removedCanvas) {
    g.globalAlpha = 0.85;
    g.drawImage(state.removedCanvas, 0, 0, r.width, r.height);
    g.globalAlpha = 1;
  }
  if (r) drawEditOverlay(g, r, v);
  g.restore();

  // 변환 후 — DXF 와 같게 한 색상
  g = prep(cvDst);
  if (!r) return;
  g.save();
  g.translate(v.tx, v.ty); g.scale(v.s, v.s);
  if ($('ghost').checked) { g.globalAlpha = 0.18; g.filter = 'invert(1)'; g.drawImage(state.img, 0, 0); g.filter = 'none'; g.globalAlpha = 1; }
  g.lineWidth = 1.4 / v.s; g.lineCap = 'round';
  g.strokeStyle = '#e9eef4';
  g.beginPath();
  for (const l of r.lines) { g.moveTo(l.x1, l.y1); g.lineTo(l.x2, l.y2); }
  for (const a of r.arcs) { g.moveTo(a.cx + a.r * Math.cos(a.a0), a.cy + a.r * Math.sin(a.a0)); g.arc(a.cx, a.cy, a.r, a.a0, a.a0 + a.sweep, a.sweep < 0); }
  for (const c of r.circles) { g.moveTo(c.cx + c.r, c.cy); g.arc(c.cx, c.cy, c.r, 0, Math.PI * 2); }
  for (const q of r.rects) g.rect(q.x0, q.y0, q.x1 - q.x0, q.y1 - q.y0);
  g.stroke();
  if ($('showNodes').checked) {
    g.fillStyle = '#ffb547';
    const d = 2.2 / v.s;
    for (const l of r.lines) { g.fillRect(l.x1 - d, l.y1 - d, 2 * d, 2 * d); g.fillRect(l.x2 - d, l.y2 - d, 2 * d, 2 * d); }
  }
  drawEditOverlay(g, r, v);
  g.restore();
}

for (const cv of [cvSrc, cvDst]) {
  cv.addEventListener('wheel', (e) => {
    if (!state.view) return;
    e.preventDefault();
    const rect = cv.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    const f = Math.exp(-e.deltaY * 0.0015);
    const v = state.view;
    v.tx = mx - (mx - v.tx) * f; v.ty = my - (my - v.ty) * f; v.s *= f;
    draw();
  }, { passive: false });
  cv.addEventListener('contextmenu', (e) => e.preventDefault());
  let drag = null;
  cv.addEventListener('pointerdown', (e) => {
    if (!state.view) return;
    cv.setPointerCapture(e.pointerId);
    const boxing = state.pinMode && e.button === 0 && state.res;
    drag = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, boxing, start: boxing ? toImage(cv, e) : null };
  });
  cv.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (drag.boxing) {
      state.draft = [drag.start, toImage(cv, e)];
    } else {
      state.view.tx += e.clientX - drag.x; state.view.ty += e.clientY - drag.y;
      drag.x = e.clientX; drag.y = e.clientY;
    }
    draw();
  });
  cv.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const moved = Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy);
    if (drag.boxing) {
      state.draft = null;
      if (moved < 5) clickAt(toImage(cv, e));
      else addBox(drag.start, toImage(cv, e));
    }
    drag = null;
    draw();
  });
  cv.addEventListener('dblclick', () => { if (!state.pinMode) { fitView(); draw(); } });
}
new ResizeObserver(() => draw()).observe($('views'));
labels();
