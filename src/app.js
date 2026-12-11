import { toDXF } from './dxf.js';
import { darknessOf, snapRect, applyEdits, rectAt, transformEdits, guessGrid, outlineBounds, nearestLine, fillet, arc3 } from './manual.js';
import { pick, arcEnds, rectEdges, rectTarget } from './cad.js';
import { openPdf, isPdf, renderPage, extractVectors, renderRegion, textInBox } from './pdf.js';

const $ = (id) => document.getElementById(id);
const cvSrc = $('cvSrc'), cvDst = $('cvDst');
const views = $('views');

const state = {
  pdf: null, vec: null, mode: 'raster', // PDF 입력 (mode: vector | raster)
  work: null,                          // 편집 중인 원본 이미지 (canvas)
  name: 'drawing', res: null, removedCanvas: null, view: null, job: 0,
  dark: null,                          // 스냅용 어두움 맵 (work 기준, 편집 시 무효화)
  edits: newEdits(),
  undo: [], redo: [],
  tool: 'pan',
  draft: null,                         // 드래그 중 미리보기 {kind, a, b}
  hover: null,                         // 지우개 커서 위치
};
function newEdits() { return { add: [], del: [], grid: null, area: null, ops: [] }; }
const final = () => applyEdits(state.res, state.edits);
if (location.hostname === "localhost") window.__state = state; // 개발용 점검

let worker = null;
try { worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }); } catch { worker = null; }

const toastEl = Object.assign(document.createElement('div'), { className: 'toast' });
document.body.appendChild(toastEl);
let toastT;
function toast(msg) {
  toastEl.textContent = msg; toastEl.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => toastEl.classList.remove('show'), 2400);
}

// ───────── 입력 (파일 · 끌어놓기 · 클립보드) ─────────
function cloneCanvas(src, w = src.width, h = src.height) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  g.drawImage(src, 0, 0);
  return c;
}

function loadCanvas(c, name) {
  resetDocs();
  state.original = c;
  state.work = cloneCanvas(c);
  state.name = (name || 'drawing').replace(/\.[^.]+$/, '');
  state.view = null;
  state.dark = null;
  state.edits = newEdits();
  state.undo = []; state.redo = [];
  state.gridGuessed = false;
  updateEditButtons();
  updateModeUI();
  $('drop').classList.add('hidden');
  run();
}
function loadBlob(blob, name) {
  state.pdf = null; state.vec = null; state.mode = 'raster'; state.pdfSrc = state.pdfSrc0 = null; state.cleanMask = null;
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0);
    loadCanvas(c, name);
  };
  img.onerror = () => alert('이미지를 읽을 수 없습니다.');
  img.src = url;
}
function loadFile(f) { if (!$('ocrDlg').hidden) closeOcr(); if (isPdf(f)) loadPdf(f); else loadBlob(f, f.name); }

// ───────── PDF ─────────
// 벡터 모드: PDF 안의 선·곡선을 그대로 도형으로 (글자는 PDF 에서 별도라 자동 제외)
// 이미지 모드: 페이지를 이미지로 그려 기존 인식 과정에 넣음 (스캔 PDF 용)
async function loadPdf(file) {
  $('busy').hidden = false; $('busy').textContent = 'PDF 읽는 중…';
  try {
    const doc = await openPdf(await file.arrayBuffer());
    state.pdf = { doc, n: doc.numPages, page: 1, name: file.name.replace(/\.[^.]+$/, ''), auto: true };
    await showPdfPage(1);
  } catch (err) {
    console.error(err);
    alert('PDF 를 읽을 수 없습니다: ' + err.message);
  } finally { $('busy').textContent = '변환 중…'; }
}
async function showPdfPage(n) {
  const P = state.pdf;
  if (!P) return;
  P.page = Math.max(1, Math.min(P.n, n));
  $('busy').hidden = false; $('busy').textContent = `PDF ${P.page}/${P.n} 쪽 분석 중…`;
  const page = await P.doc.getPage(P.page);
  const { canvas, viewport } = await renderPage(page, 1800); // 이미지 인식 기준 해상도와 같게
  let vec = null;
  try { vec = await extractVectors(page, viewport); } catch (err) { console.warn('벡터 추출 실패', err); }
  const nVec = vec ? vec.lines.length + vec.arcs.length + vec.circles.length + vec.rects.length : 0;
  state.vec = nVec ? { ...vec, width: canvas.width, height: canvas.height } : null;
  P.nVec = nVec;
  // 처음 열 때만 자동 선택: 벡터가 충분하면 벡터, 아니면(스캔본) 이미지 인식
  if (P.auto) { state.mode = nVec >= 3 ? 'vector' : 'raster'; P.auto = false; }
  if (!state.vec) state.mode = 'raster';
  state.pdfSrc = state.pdfSrc0 = { page, s0: viewport.scale, ox: 0, oy: 0 }; // 확대 시·인식 시 고해상도로 다시 그리는 데 사용
  state.cleanMask = null;
  loadCanvas(canvas, `${P.name}${P.n > 1 ? '_p' + P.page : ''}`);
  toast(state.mode === 'vector' ? `PDF 벡터 ${nVec}개 도형을 읽었습니다` : (nVec ? 'PDF 를 이미지로 인식합니다' : '벡터가 없는 PDF(스캔본) — 이미지로 인식합니다'));
}
function updateModeUI() {
  const P = state.pdf, vec = state.mode === 'vector';
  const symPdf = !P && !!state.pdfSrc0; // PDF 에서 만든 심벌 탭: 쪽 이동 없이 방식만 고름
  $('pdfBox').hidden = !P && !symPdf;
  $('pdfBox').querySelector('.pdfnav').hidden = !P;
  if (symPdf) {
    $('pdfModeVec').disabled = !state.vec;
    $('pdfModeVec').checked = vec; $('pdfModeRas').checked = !vec;
    $('pdfInfo').textContent = vec ? '심벌 영역의 PDF 선·곡선을 그대로 사용 중 — 글자가 선으로 그려진 PDF 면 [이미지로 인식] 이 글자를 지우고 곡선을 호로 맞춥니다' : 'PDF 원본에서 이 영역을 고해상도로 다시 그려 인식 중';
  }
  if (P) {
    $('pdfPage').textContent = `${P.page} / ${P.n}`;
    $('pdfPrev').disabled = P.page <= 1; $('pdfNext').disabled = P.page >= P.n;
    $('pdfModeVec').disabled = !state.vec;
    $('pdfModeVec').checked = vec; $('pdfModeRas').checked = !vec;
    $('pdfInfo').textContent = state.vec ? `벡터 도형 ${P.nVec}개 발견` : '벡터 도형 없음 (스캔본)';
  }
  // 벡터 모드에서는 이미지 자체를 바꾸는 도구 대신 오른쪽 CAD 도구 사용
  for (const id of ['rotL', 'rotR']) $(id).disabled = vec;
  document.querySelectorAll('#tools .tool[data-tool]').forEach((b) => {
    const off = vec && ['brush', 'line', 'crop'].includes(b.dataset.tool);
    b.disabled = off; b.title = b.title.replace(/ \(벡터 모드에서는 사용 안 함\)$/, '') + (off ? ' (벡터 모드에서는 사용 안 함)' : '');
  });
  for (const id of optIds) if ($(id)) $(id).disabled = vec;
}
$('pdfPrev').addEventListener('click', () => showPdfPage(state.pdf.page - 1));
$('pdfNext').addEventListener('click', () => showPdfPage(state.pdf.page + 1));
for (const id of ['pdfModeVec', 'pdfModeRas']) $(id).addEventListener('change', () => {
  state.mode = $('pdfModeVec').checked ? 'vector' : 'raster';
  if (['brush', 'line', 'crop'].includes(state.tool) && state.mode === 'vector') setTool('pan');
  state.edits = newEdits(); state.undo = []; state.redo = []; state.gridGuessed = false;
  state.work = cloneCanvas(state.original);
  state.pdfSrc = state.pdfSrc0 || state.pdfSrc; state.hires = null;
  updateEditButtons(); updateModeUI(); run();
});

for (const id of ['file', 'file2']) $(id).addEventListener('change', (e) => { const f = e.target.files[0]; if (f) loadFile(f); e.target.value = ''; });
$('paste2').addEventListener('click', () => $('pasteBtn').click());

// ───────── 화면 모드 (다크/미디엄/라이트) ─────────
const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
function syncThemeSeg() {
  const t = document.documentElement.dataset.theme;
  document.querySelectorAll('#themeSeg button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.theme === t)));
}
document.querySelectorAll('#themeSeg button').forEach((b) => b.addEventListener('click', () => window.setAppTheme(b.dataset.theme)));
window.addEventListener('themechange', () => { syncThemeSeg(); draw(); });
syncThemeSeg();
window.addEventListener('paste', (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
  const items = e.clipboardData ? [...e.clipboardData.items] : [];
  const it = items.find((x) => x.type.startsWith('image/'));
  if (it) { e.preventDefault(); loadBlob(it.getAsFile(), 'pasted'); toast('클립보드 이미지를 불러왔습니다'); }
  else if (items.length) toast('클립보드에 이미지가 없습니다');
});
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
['dragenter', 'dragover'].forEach((t) => views.addEventListener(t, (e) => { e.preventDefault(); $('drop').classList.remove('hidden'); $('drop').classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => views.addEventListener(t, (e) => {
  e.preventDefault(); $('drop').classList.remove('over');
  if (state.work) $('drop').classList.add('hidden');
}));
views.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f && (f.type.startsWith('image/') || isPdf(f))) loadFile(f); });

// ───────── 설정 ─────────
const optIds = ['threshold', 'mergeGap', 'tolerance', 'joinGap', 'removeAnnotations', 'removeText', 'detectRects', 'fitArcs', 'straighten'];
function opts() {
  return {
    threshold: +$('threshold').value,
    mergeGap: +$('mergeGap').value,
    tolerance: +$('tolerance').value,
    removeAnnotations: $('removeAnnotations').checked,
    removeText: $('removeText').checked,
    detectRects: $('detectRects').checked,
    fitArcs: $('fitArcs').checked,
    joinGap: +$('joinGap').value,
    straighten: $('straighten').checked,
  };
}
function labels() {
  const o = opts();
  $('thrVal').textContent = o.threshold ? o.threshold : '자동';
  $('gapVal').textContent = o.mergeGap.toFixed(1) + ' px';
  $('tolVal').textContent = o.tolerance.toFixed(1) + ' px';
  $('joinVal').textContent = o.joinGap ? o.joinGap + ' px' : '끔';
  $('brushVal').textContent = $('brushSize').value + ' px';
}
let deb;
optIds.forEach((id) => $(id).addEventListener('input', () => { labels(); clearTimeout(deb); deb = setTimeout(run, 250); }));
['showRemoved', 'ghost', 'showNodes'].forEach((id) => $(id).addEventListener('change', draw));
$('brushSize').addEventListener('input', () => { labels(); draw(); });
$('realWidth').addEventListener('input', () => { updateStats(); if (state.gridPx) fillGridInputs(state.gridPx); });

// ───────── 변환 ─────────
function rasterize(src) {
  const maxDim = Math.max(src.width, src.height);
  const k = Math.max(1, Math.min(4, 1800 / maxDim));
  const w = Math.round(src.width * k), h = Math.round(src.height * k);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
  g.drawImage(src, 0, 0, w, h);
  return { data: g.getImageData(0, 0, w, h), k: w / src.width };
}

// 인식용 이미지: PDF 와 일치하는 상태면 PDF 원본에서 인식 배율로 직접 그려 선명하게 (작은 심벌 영역도 흐리지 않게)
async function rasterizeBest() {
  const W = state.work, src = state.pdfSrc;
  const kk = Math.max(1, Math.min(4, 1800 / Math.max(W.width, W.height)));
  if (src && kk > 1.05) {
    try {
      const c = await renderRegion(src, 0, 0, W.width, W.height, kk, false);
      const g = c.getContext('2d', { willReadFrequently: true });
      if (state.cleanMask) g.drawImage(state.cleanMask, 0, 0, c.width, c.height);
      return { data: g.getImageData(0, 0, c.width, c.height), k: c.width / W.width };
    } catch (err) { console.warn('PDF 고해상도 인식 실패 → 이미지 사용', err); }
  }
  return rasterize(W);
}

async function run() {
  if (!state.work) return;
  const id = ++state.job;
  state.dirty = true;
  $('busy').hidden = false;
  // 표시 갱신 기회만 주고 진행 (rAF 는 백그라운드 탭에서 멈추므로 사용하지 않음)
  await new Promise((r) => setTimeout(r, 30));
  if (state.mode === 'vector' && state.vec) {
    const t0 = performance.now(), v = state.vec, L = (x) => ({ ...x, layer: 'OUTLINE' });
    state.res = {
      width: v.width, height: v.height,
      lines: v.lines.map(L), arcs: v.arcs.map(L), circles: v.circles.map(L), rects: v.rects.map(L),
      balloons: [], removed: new Uint8Array(1), maskW: 1, maskH: 1,
      info: { threshold: 0, stroke: 1, k: 1, ms: Math.round(performance.now() - t0), vector: true },
    };
    state.removedCanvas = null;
    state.dirty = false;
    $('busy').hidden = true;
    $('download').disabled = false;
    if (!state.gridGuessed) { fillGridInputs(guessGrid(state.res)); state.gridGuessed = true; }
    updateStats(); draw();
    return;
  }
  let { data, k } = await rasterizeBest();
  if (id !== state.job) return;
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
    if (err.worker) { worker = null; return run(); }
    console.error(err);
    if (id === state.job) { $('busy').hidden = true; alert('변환 실패: ' + err.message); }
    return;
  }
  if (id !== state.job) return;
  state.res = res;
  state.dirty = false;
  state.removedCanvas = maskCanvas(res.removed, res.maskW, res.maskH);
  $('busy').hidden = true;
  $('download').disabled = false;
  if (!state.gridGuessed) { fillGridInputs(guessGrid(res)); state.gridGuessed = true; }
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

// 단위/px (도면 실제 폭이 있으면 mm/px, 없으면 1)
function scale() {
  const r = state.res;
  const wmm = parseFloat($('realWidth').value);
  if (!r || !(wmm > 0)) return 1;
  const b = outlineBounds(r);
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
  const unit = parseFloat($('realWidth').value) > 0 ? 'mm' : 'px';
  $('scaleInfo').textContent = unit === 'mm'
    ? `1 px = ${s.toFixed(4)} mm · 도면 ${((b.x1 - b.x0) * s).toFixed(1)} × ${((b.y1 - b.y0) * s).toFixed(1)} mm`
    : `1 px = 1 mm (실제 폭을 넣으면 맞춰 줍니다) · 도면 ${(b.x1 - b.x0).toFixed(0)} × ${(b.y1 - b.y0).toFixed(0)}`;
  $('gridUnit').textContent = unit;
  $('filletUnit').textContent = unit;
  const pins = r.rects.filter((q) => q.pin).length;
  const manual = r.rects.filter((q) => q.manual && !q.grid).length;
  const grid = r.rects.filter((q) => q.grid).length;
  const extra = [manual && `직접 ${manual}`, grid && `배열 ${grid}`].filter(Boolean).join(', ');
  const nFree = freeEnds(r).length;
  const rows = [
    ['원본 크기', `${state.work.width} × ${state.work.height} px`],
    ['선 (LINE)', r.lines.length],
    ['호 (ARC)', r.arcs.length],
    ['원 (CIRCLE)', r.circles.length],
    ['핀 사각형', extra ? `${pins} (${extra})` : pins],
    ['기타 사각형', r.rects.length - pins],
    ['제거된 원문자', r.balloons.length],
    ['끊긴 끝점', nFree],
    r.info.vector ? ['입력', 'PDF 벡터'] : ['선 두께 추정', r.info.stroke.toFixed(2) + ' px'],
    ['처리 시간', r.info.ms + ' ms'],
  ];
  $('expTab').textContent = activeDoc && activeDoc !== docs[0] ? activeDoc.title : '전체 도면';
  $('expWarn').hidden = !nFree;
  if (nFree) $('expWarn').innerHTML = `<svg class="ic"><use href="#i-warn"/></svg><span>끊긴 끝 ${nFree}곳 — 닫힌 외곽이 필요하면 저장 전에 확인</span><button class="btn sm" id="expShow">보기</button>`;
  if (nFree) $('expShow').addEventListener('click', () => { if (!$('showNodes').checked) $('nodesBtn').click(); });
  $('stats').innerHTML = rows.map(([a, v]) => `<dt>${a}</dt><dd${a === '끊긴 끝점' && nFree ? ' class="warn"' : ''}>${v}</dd>`).join('');
  // 미리보기 머리의 결과 요약 — 끊긴 끝이 있으면 경고 칩 (누르면 끝점 표시)
  const parts = [[r.lines.length, '선'], [r.arcs.length, '호'], [r.circles.length, '원'], [pins, '핀']].filter(([n], i) => n || i < 2);
  $('sumChip').innerHTML = parts.map(([n, t]) => `<b>${n}</b> ${t}`).join('<span class="dot"> · </span>') +
    (nFree ? ` <button class="warnchip" id="freeChip" title="끊긴 끝점 표시 (N)"><svg class="ic"><use href="#i-warn"/></svg>끊긴 끝 ${nFree}</button>` : ' <span class="okchip" title="모든 선·호 끝이 이어져 있음">✓ 끊김 없음</span>');
  if (nFree) $('freeChip').addEventListener('click', () => { if (!$('showNodes').checked) $('nodesBtn').click(); });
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

// ───────── 편집 이력 (되돌리기/다시) ─────────
function snapshot(raster) {
  return { work: raster ? cloneCanvas(state.work) : null, edits: JSON.stringify(state.edits) };
}
// raster=true 이면 이미지 자체를 바꾸는 편집 (다시 변환 필요)
function begin(raster) {
  if (raster) state.pdfSrc = null; // 이미지를 고치면 PDF 와 달라지므로 고해상도 다시 그리기 중단
  state.undo.push(snapshot(raster));
  if (state.undo.length > 60) state.undo.shift();
  state.redo = [];
}
function afterEdit(raster) {
  if (raster) state.dark = null;
  updateEditButtons();
  if (raster) run(); else { updateStats(); draw(); }
}
function restore(from, to) {
  const s = from.pop();
  if (!s) return;
  to.push(snapshot(!!s.work));
  if (s.work) state.work = s.work;
  state.edits = JSON.parse(s.edits);
  if (s.work) { state.view = null; }
  afterEdit(!!s.work);
}
const undo = () => restore(state.undo, state.redo);
const redo = () => restore(state.redo, state.undo);
function updateEditButtons() {
  $('undoEdit').disabled = !state.undo.length;
  $('redoEdit').disabled = !state.redo.length;
  $('resetEdits').disabled = !state.undo.length;
  $('gridClear').disabled = !state.edits.grid && !state.edits.area;
}
$('undoEdit').addEventListener('click', undo);
$('redoEdit').addEventListener('click', redo);
$('resetEdits').addEventListener('click', () => {
  if (!state.original) return;
  begin(true);
  state.work = cloneCanvas(state.original);
  state.pdfSrc = state.pdfSrc0 || null; // 처음 상태면 PDF 와 다시 일치
  state.edits = newEdits();
  state.view = null;
  afterEdit(true);
  toast('원본 이미지로 되돌렸습니다 (되돌리기 가능)');
});

// ───────── 도구 ─────────
const HINTS = {
  pan: '이동 · 휠: 확대/축소 · 드래그: 이동 · 더블클릭: 화면 맞춤 · Ctrl+V: 이미지 붙여넣기 · N: 끝점 표시 · 단축키 V E B L P C R',
  erase: '영역 지우기 · 지울 부분을 드래그하면 흰색으로 지우고 다시 변환합니다 · Esc: 이동 도구',
  brush: '지우개 · 문지르면 지워집니다. 크기는 캔버스 위 옵션 막대 · Esc: 이동 도구',
  line: '선 그리기 · 끊긴 선을 드래그로 이어 그립니다 (수평/수직 자동 맞춤) · Esc: 이동 도구',
  pin: '핀 구멍 · 드래그: 사각형 추가(벽 중심에 맞춤) · 클릭: 사각형 삭제 · Esc: 이동 도구',
  crop: '자르기 · 남길 영역을 드래그합니다 · Esc: 이동 도구',
  ocr: '텍스트 인식 · 글자가 있는 영역을 드래그하면 오른쪽 위 창에 글자가 나타나고 고칠 수 있습니다 (PDF 는 글자 정보를 그대로, 이미지는 OCR) · Esc: 이동 도구',
  symbol: '하우징 심벌 · 심벌로 쓸 영역을 드래그하면 오른쪽에 새 탭이 열리고 그 부분만 따로 인식합니다. 심벌 탭에서 편집·DXF 저장 · Esc: 이동 도구',
  area: '핀 영역 · 핀을 넣을 빈 영역을 드래그하면 연한 파란 사각형으로 표시되고, 왼쪽 [핀 구멍 배열] 설정대로 그 높이(세로 가운데)에 외곽 폭 가운데 정렬로 놓입니다 · Esc: 이동 도구',
  circle: '원 · 중심에서 바깥으로 드래그하면 결과 도면에 원이 추가됩니다 (선 끝점에 자동 맞춤) · Esc: 이동 도구',
  arc: '호 · 시작점 → 경유점 → 끝점을 차례로 클릭합니다 · Esc: 취소',
  cline: 'CAD 선 · 드래그로 결과 도면에 선을 그립니다 (끝점·수평/수직 자동 맞춤) · Esc: 이동 도구',
  trim: '트림 · 잘라낼 부분을 클릭하면 다른 선과 만나는 점 사이(또는 끝까지)가 잘립니다 · Esc: 이동 도구',
  join: '잇기 · 두 부분을 차례로 클릭 — 선↔선: 한 줄로 합치거나 모서리로 만남, 선↔사각형: 클릭한 변까지 늘이거나 모서리(꼭짓점 근처 클릭)에 연결 · Esc: 취소',
  delete: '삭제 · 지울 선·호·원·사각형을 클릭합니다 · Esc: 이동 도구',
  fillet: '모서리 라운드 · 둥글게 할 선 두 개를 차례로 클릭합니다 (남길 쪽을 클릭). 반지름은 캔버스 위 옵션 막대 · Esc: 취소',
};
function setTool(t) {
  if (t !== 'pan' && !state.res) { toast('먼저 이미지를 불러오세요'); return; }
  if (state.mode === 'vector' && ['brush', 'line', 'crop'].includes(t)) { toast('PDF 벡터 모드에서는 오른쪽 CAD 도구를 쓰세요'); return; }
  if (t === 'symbol' && activeDoc !== docs[0]) { switchDoc(docs[0]); toast('전체 도면에서 심벌 영역을 고르세요'); }
  state.tool = t;
  state.pick = [];
  views.dataset.tool = t;
  // 고른 도구의 옵션만 캔버스 위 막대에 표시
  for (const bar of document.querySelectorAll('.optbar')) {
    let any = false;
    bar.querySelectorAll('[data-for]').forEach((el) => { const on = el.dataset.for.split(' ').includes(t); el.hidden = !on; any ||= on; });
    bar.hidden = !any;
  }
  document.querySelectorAll('.tool[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === t));
  $('foot').textContent = HINTS[t] + ' — 모든 처리는 브라우저 안에서만 이뤄집니다.';
  draw();
}
document.querySelectorAll('.tool[data-tool]').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));
setTool('pan');

function rotate(dir) {
  if (!state.work) return;
  begin(true);
  const W = state.work.width, H = state.work.height;
  const c = document.createElement('canvas');
  c.width = H; c.height = W;
  const g = c.getContext('2d');
  if (dir > 0) { g.translate(H, 0); g.rotate(Math.PI / 2); } else { g.translate(0, W); g.rotate(-Math.PI / 2); }
  g.drawImage(state.work, 0, 0);
  state.work = c;
  state.edits = transformEdits(state.edits, dir > 0 ? (x, y) => [H - y, x] : (x, y) => [y, W - x]);
  state.view = null;
  afterEdit(true);
}
$('rotR').addEventListener('click', () => rotate(1));
$('rotL').addEventListener('click', () => rotate(-1));

function workCtx() { return state.work.getContext('2d'); }

function normBox(a, b) {
  return { x0: Math.min(a[0], b[0]), y0: Math.min(a[1], b[1]), x1: Math.max(a[0], b[0]), y1: Math.max(a[1], b[1]) };
}

function eraseBox(a, b) {
  const r = normBox(a, b);
  if (state.mode === 'vector') {
    // 벡터 모드: 영역 안에 완전히 들어간 도형을 지움
    commitOp({ type: 'erase', box: r }, '영역 안의 도형을 지웠습니다', '영역 안에 완전히 들어간 도형이 없습니다');
    return;
  }
  begin(true);
  const g = workCtx();
  g.fillStyle = '#fff';
  g.fillRect(Math.floor(r.x0), Math.floor(r.y0), Math.ceil(r.x1 - r.x0) + 1, Math.ceil(r.y1 - r.y0) + 1);
  afterEdit(true);
}

function cropBox(a, b) {
  const r = normBox(a, b);
  const x0 = Math.max(0, Math.floor(r.x0)), y0 = Math.max(0, Math.floor(r.y0));
  const x1 = Math.min(state.work.width, Math.ceil(r.x1)), y1 = Math.min(state.work.height, Math.ceil(r.y1));
  if (x1 - x0 < 8 || y1 - y0 < 8) { toast('자를 영역이 너무 작습니다'); return; }
  begin(true);
  const c = document.createElement('canvas');
  c.width = x1 - x0; c.height = y1 - y0;
  c.getContext('2d').drawImage(state.work, -x0, -y0);
  state.work = c;
  state.edits = transformEdits(state.edits, (x, y) => [x - x0, y - y0]);
  state.view = null;
  afterEdit(true);
  setTool('pan');
}

function lineEnd(a, b) {
  if (!$('snapLine').checked) return b;
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const ang = Math.abs(Math.atan2(dy, dx) * 180 / Math.PI) % 180;
  if (ang < 8 || ang > 172) return [b[0], a[1]];
  if (Math.abs(ang - 90) < 8) return [a[0], b[1]];
  return b;
}
function drawLine(a, b) {
  b = lineEnd(a, b);
  if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 2) return;
  begin(true);
  const g = workCtx();
  g.strokeStyle = '#000';
  g.lineWidth = Math.max(1, Math.round(state.res?.info?.stroke || 1.5));
  g.lineCap = 'square';
  g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke();
  afterEdit(true);
}

function brushTo(p) {
  const g = workCtx();
  g.strokeStyle = '#fff'; g.fillStyle = '#fff';
  g.lineWidth = +$('brushSize').value; g.lineCap = 'round'; g.lineJoin = 'round';
  const last = state.brushLast || p;
  g.beginPath(); g.moveTo(last[0], last[1]); g.lineTo(p[0], p[1]); g.stroke();
  state.brushLast = p;
}

function addPin(a, b) {
  let box = normBox(a, b);
  if (box.x1 - box.x0 < 2 || box.y1 - box.y0 < 2) return;
  if ($('snapEdit').checked) {
    if (!state.dark) state.dark = darknessOf(state.work);
    box = snapRect(state.dark, box);
  }
  begin(false);
  state.edits.add.push(box);
  afterEdit(false);
}
function clickPin(p) {
  const hit = rectAt(final().rects, p);
  if (!hit) { toast('삭제할 사각형이 없습니다. 드래그해서 그리세요'); return; }
  if (hit.grid) { toast('배열로 만든 사각형입니다. [배열 지우기] 또는 배열 값을 바꿔주세요'); return; }
  begin(false);
  const i = state.edits.add.findIndex((m) => Math.abs(m.x0 - hit.x0) < 1e-6 && Math.abs(m.y0 - hit.y0) < 1e-6 && Math.abs(m.x1 - hit.x1) < 1e-6);
  if (i >= 0) state.edits.add.splice(i, 1);
  else state.edits.del.push([(hit.x0 + hit.x1) / 2, (hit.y0 + hit.y1) / 2]);
  afterEdit(false);
}

// ───────── 벡터 그리기 (원 · 호 · 모서리 라운드) — 결과 도면에 바로 반영 ─────────
const vecTools = new Set(['circle', 'arc', 'fillet', 'cline', 'trim', 'join', 'delete']);
function snapPt(p) {
  if (!$('snapPt').checked || !state.res || !state.view) return p;
  const r = final(), lim = 9 / state.view.s;
  let best = p, bd = lim;
  const tryP = (x, y) => { const d = Math.hypot(x - p[0], y - p[1]); if (d < bd) { bd = d; best = [x, y]; } };
  for (const l of r.lines) { tryP(l.x1, l.y1); tryP(l.x2, l.y2); }
  for (const a of r.arcs) { tryP(a.cx + a.r * Math.cos(a.a0), a.cy + a.r * Math.sin(a.a0)); tryP(a.cx + a.r * Math.cos(a.a0 + a.sweep), a.cy + a.r * Math.sin(a.a0 + a.sweep)); }
  for (const q of r.rects) { tryP(q.x0, q.y0); tryP(q.x1, q.y0); tryP(q.x0, q.y1); tryP(q.x1, q.y1); }
  return best;
}
function filletRadiusPx() {
  const v = parseFloat($('filletR').value);
  return v > 0 ? v / scale() : 0;
}
function addCircle(c, p) {
  const r = Math.hypot(p[0] - c[0], p[1] - c[1]);
  if (r < 1) return;
  begin(false);
  state.edits.ops.push({ type: 'circle', cx: c[0], cy: c[1], r });
  afterEdit(false);
}
function clickArc(p) {
  state.pick.push(snapPt(p));
  if (state.pick.length < 3) { draw(); return; }
  const a = arc3(...state.pick);
  state.pick = [];
  if (!a) { toast('세 점이 한 줄 위에 있어 호를 만들 수 없습니다'); draw(); return; }
  begin(false);
  state.edits.ops.push({ type: 'arc', cx: a.cx, cy: a.cy, r: a.r, a0: a.a0, sweep: a.sweep });
  afterEdit(false);
}
function clickFillet(p) {
  const lines = final().lines;
  const lim = 12 / state.view.s;
  const i = nearestLine(lines, p, -1, lim);
  if (i < 0) { toast('선을 클릭하세요 (사각형·호는 라운드 대상이 아닙니다)'); return; }
  if (!state.pick.length) { state.pick = [p]; draw(); return; }
  const first = state.pick[0];
  const i1 = nearestLine(lines, first, -1, lim);
  const i2 = nearestLine(lines, p, i1, lim);
  state.pick = [];
  if (i2 < 0) { toast('두 번째 선을 다른 선으로 클릭하세요'); draw(); return; }
  const r = filletRadiusPx();
  if (!(r > 0)) { toast('라운드 반지름을 입력하세요'); draw(); return; }
  const out = fillet(lines[i1], lines[i2], r, first, p);
  if (!out) { toast('라운드를 만들 수 없습니다 (평행한 선이거나 반지름이 선보다 큽니다)'); draw(); return; }
  begin(false);
  state.edits.ops.push({ type: 'fillet', p1: first, p2: p, r, tol: lim });
  afterEdit(false);
  toast('모서리를 라운드 처리했습니다');
}
$('filletR').addEventListener('keydown', (e) => e.stopPropagation());

// 작업 하나를 시험 적용해 결과가 바뀔 때만 확정 (안 바뀌면 안내)
const geomKey = (r) => JSON.stringify([r.lines, r.arcs, r.circles, r.rects]);
function commitOp(op, okMsg, failMsg) {
  const before = geomKey(final());
  state.edits.ops.push(op);
  const changed = geomKey(final()) !== before;
  state.edits.ops.pop();
  if (!changed) { toast(failMsg); draw(); return false; }
  begin(false);
  state.edits.ops.push(op);
  afterEdit(false);
  if (okMsg) toast(okMsg);
  return true;
}
const pickTol = () => 12 / state.view.s;
function addCLine(a, b) {
  b = snapPt(lineEnd(a, b));
  if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1) return;
  begin(false);
  state.edits.ops.push({ type: 'line', a, b });
  afterEdit(false);
}
function clickTrim(p) {
  if (!pick(final(), p, pickTol())) { toast('잘라낼 선·호·원을 클릭하세요'); return; }
  commitOp({ type: 'trim', p, tol: pickTol() }, '', '다른 선과 만나는 점이 없어 자를 수 없습니다 (지우려면 ✕ 삭제)');
}
function clickDelete(p) {
  if (!pick(final(), p, pickTol())) { toast('지울 개체를 클릭하세요'); return; }
  commitOp({ type: 'delete', p, tol: pickTol() }, '', '지울 수 없습니다');
}
const JOINABLE = ['lines', 'arcs', 'rects'];
function clickJoin(p) {
  const sel = pick(final(), p, pickTol(), JOINABLE);
  if (!sel) { toast('이을 선·호 또는 사각형의 변/모서리를 클릭하세요'); return; }
  if (!state.pick.length) { state.pick = [p]; draw(); return; }
  const first = state.pick[0];
  state.pick = [];
  const s1 = pick(final(), first, pickTol(), JOINABLE);
  if (s1 && s1.kind === sel.kind && s1.i === sel.i) { toast('다른 선을 두 번째로 클릭하세요'); draw(); return; }
  const jtol = Math.max(3, 1.5 * (state.res?.info?.stroke || 2));
  commitOp({ type: 'join', p1: first, p2: p, tol: pickTol(), jtol }, '두 부분을 이었습니다', '이을 수 없습니다');
}

window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && key === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if ((e.ctrlKey || e.metaKey) && key === 'y') { e.preventDefault(); redo(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Escape' && !$('ocrDlg').hidden && state.tool !== 'ocr') { closeOcr(); return; }
  if (e.key === 'Escape') { state.draft = null; if (state.pick && state.pick.length) { state.pick = []; draw(); return; } setTool('pan'); return; }
  const map = { v: 'pan', e: 'erase', b: 'brush', l: 'line', p: 'pin', c: 'crop', o: 'circle', a: 'arc', f: 'fillet', g: 'area', s: 'symbol', k: 'ocr', d: 'cline', t: 'trim', j: 'join', x: 'delete', delete: 'delete' };
  if (map[key]) setTool(map[key]);
  if (key === 'r' && state.mode !== 'vector') rotate(1);
  if (key === 'n') $('nodesBtn').click();
});

// ───────── 핀 배열 자동 추가 ─────────
function parseRC(text) {
  const m = String(text).match(/(\d+)\s*[xX×*]\s*(\d+)/);
  if (!m) return null;
  const rows = +m[1], cols = +m[2];
  if (!(rows >= 1 && cols >= 1 && rows * cols <= 400)) return null;
  return { rows, cols };
}
const pad2 = (n) => String(n).padStart(2, '0');
function fillGridInputs(g) {
  if (!g) return;
  state.gridPx = g;
  const s = scale();
  const v = (x) => +(x * s).toFixed(2);
  $('gridRC').value = `${pad2(g.rows)} X ${pad2(g.cols)}`;
  $('gW').value = v(g.w); $('gH').value = v(g.h);
  $('gPX').value = v(g.px); $('gPY').value = v(g.py);
  $('gCY').value = v(g.cy); $('gDX').value = v(g.dx || 0);
}
// 입력값(현재 단위) → 원본 px 기준 grid
function gridFromInputs() {
  const rc = parseRC($('gridRC').value);
  if (!rc) return null;
  const s = scale();
  const n = (id) => parseFloat($(id).value) / s;
  const g = { ...rc, w: n('gW'), h: n('gH'), px: n('gPX'), py: n('gPY'), cy: n('gCY'), dx: n('gDX') || 0 };
  if (![g.w, g.h, g.px, g.py, g.cy].every((x) => isFinite(x) && x >= 0) || g.w <= 0 || g.h <= 0) return null;
  return g;
}
function applyGrid(live) {
  if (!state.res) { toast('먼저 이미지를 불러오세요'); return; }
  const g = gridFromInputs();
  if (!g) { toast('배열은 "행 X 열" 형식(예: 02 X 06)과 크기·피치 값을 입력하세요'); return; }
  if (g.cols > 1 && g.px < g.w) toast('가로 피치가 핀 폭보다 작아 사각형이 겹칩니다');
  if (!live) begin(false);
  state.edits.grid = g;
  state.gridPx = g;
  afterEdit(false);
  if (!live) toast(`핀 ${g.rows * g.cols}개를 외곽 폭 가운데에 배치했습니다`);
}
$('gridApply').addEventListener('click', () => applyGrid(false));
$('gridClear').addEventListener('click', () => { begin(false); state.edits.grid = null; state.edits.area = null; afterEdit(false); });
// 핀 영역: 드래그한 연한 파란 사각형의 세로 가운데에 배열을 놓음
function setArea(a, b) {
  const box = normBox(a, b);
  if (box.y1 - box.y0 < 2) return;
  const s = scale();
  $('gCY').value = +(((box.y0 + box.y1) / 2) * s).toFixed(2);
  const g = gridFromInputs();
  if (!g) { toast('먼저 [핀 구멍 배열]에 "행 X 열"과 크기·피치를 입력하세요'); return; }
  begin(false);
  state.edits.area = box;
  state.edits.grid = g;
  state.gridPx = g;
  afterEdit(false);
  const hh = (g.rows - 1) * g.py + g.h;
  toast(hh > box.y1 - box.y0 + 1 ? `핀 ${g.rows * g.cols}개 배치 — 배열 높이가 영역보다 큽니다` : `핀 ${g.rows * g.cols}개를 영역 높이에 배치했습니다`);
}
$('gridGuess').addEventListener('click', () => {
  if (!state.res) { toast('먼저 이미지를 불러오세요'); return; }
  fillGridInputs(guessGrid(state.res, state.edits.add));
  toast('인식된 핀에서 값을 채웠습니다');
});
// 배열이 적용된 상태에서 값을 바꾸면 바로 반영 (되돌리기 항목은 만들지 않음)
['gridRC', 'gW', 'gH', 'gPX', 'gPY', 'gCY', 'gDX'].forEach((id) => $(id).addEventListener('input', () => {
  const g = gridFromInputs();
  if (g) state.gridPx = g;
  if (state.edits.grid && g) applyGrid(true);
}));

// ───────── 미리보기 (동기화된 확대/이동) ─────────
function fitView() {
  const src = state.work;
  if (!src) return;
  const W = cvSrc.clientWidth, H = cvSrc.clientHeight;
  const s = Math.min(W / src.width, H / src.height) * 0.92;
  state.view = { s, tx: (W - src.width * s) / 2, ty: (H - src.height * s) / 2 };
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

function drawOverlay(g, r, v) {
  const t = state.tool;
  if (ocr.box && !$('ocrDlg').hidden && ocr.doc === activeDoc) {
    const b = ocr.box;
    g.strokeStyle = '#f5c400'; g.lineWidth = 2 / v.s; g.setLineDash([6 / v.s, 4 / v.s]);
    g.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0); g.setLineDash([]);
  }
  if (activeDoc === docs[0]) {
    g.font = `${12 / v.s}px "Segoe UI", sans-serif`;
    for (const d of docs) if (d.box) {
      const b = d.box;
      g.strokeStyle = '#a78bfa'; g.lineWidth = 1.5 / v.s; g.setLineDash([6 / v.s, 4 / v.s]);
      g.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0); g.setLineDash([]);
      const w = g.measureText(d.title).width + 8 / v.s;
      g.fillStyle = '#a78bfa'; g.fillRect(b.x0, b.y0 - 16 / v.s, w, 16 / v.s);
      g.fillStyle = '#fff'; g.fillText(d.title, b.x0 + 4 / v.s, b.y0 - 4 / v.s);
    }
  }
  const ar = state.edits.area;
  if (ar) {
    g.fillStyle = 'rgba(76,195,255,.16)'; g.fillRect(ar.x0, ar.y0, ar.x1 - ar.x0, ar.y1 - ar.y0);
    g.strokeStyle = 'rgba(76,195,255,.85)'; g.lineWidth = 1 / v.s; g.strokeRect(ar.x0, ar.y0, ar.x1 - ar.x0, ar.y1 - ar.y0);
  }
  if ((t === 'pin' || t === 'area') && r) {
    g.lineWidth = 1.5 / v.s;
    for (const q of r.rects) {
      g.strokeStyle = q.grid ? '#4cc3ff' : q.manual ? '#ffb547' : 'rgba(55,226,160,.9)';
      g.setLineDash(q.manual ? [] : [4 / v.s, 3 / v.s]);
      g.strokeRect(q.x0, q.y0, q.x1 - q.x0, q.y1 - q.y0);
    }
    g.setLineDash([]);
  }
  const d = state.draft;
  if (d && d.kind !== 'circle' && d.kind !== 'cline') {
    g.lineWidth = 1.5 / v.s;
    if (d.kind === 'line') {
      const b = lineEnd(d.a, d.b);
      g.strokeStyle = '#ff4d6d';
      g.beginPath(); g.moveTo(d.a[0], d.a[1]); g.lineTo(b[0], b[1]); g.stroke();
    } else {
      const q = normBox(d.a, d.b);
      const col = { erase: ['rgba(255,77,109,.18)', '#ff4d6d'], crop: ['rgba(76,195,255,.10)', '#4cc3ff'], pin: ['rgba(255,181,71,.12)', '#ffb547'], area: ['rgba(76,195,255,.16)', '#4cc3ff'], symbol: ['rgba(167,139,250,.14)', '#a78bfa'], ocr: ['rgba(245,196,0,.14)', '#f5c400'] }[d.kind];
      if (d.kind === 'crop') {
        // 잘려나갈 바깥을 어둡게
        g.fillStyle = 'rgba(0,0,0,.45)';
        const W = state.work.width, H = state.work.height;
        g.fillRect(0, 0, W, q.y0); g.fillRect(0, q.y1, W, H - q.y1);
        g.fillRect(0, q.y0, q.x0, q.y1 - q.y0); g.fillRect(q.x1, q.y0, W - q.x1, q.y1 - q.y0);
      } else {
        g.fillStyle = col[0]; g.fillRect(q.x0, q.y0, q.x1 - q.x0, q.y1 - q.y0);
      }
      g.strokeStyle = col[1]; g.setLineDash([5 / v.s, 4 / v.s]);
      g.strokeRect(q.x0, q.y0, q.x1 - q.x0, q.y1 - q.y0);
      g.setLineDash([]);
    }
  }
  if (vecTools.has(t) && r) {
    g.lineWidth = 2 / v.s;
    // 직접 그린 원·호·라운드는 파란색으로 표시
    g.strokeStyle = '#4cc3ff';
    g.beginPath();
    for (const c of r.circles) if (c.manual) { g.moveTo(c.cx + c.r, c.cy); g.arc(c.cx, c.cy, c.r, 0, Math.PI * 2); }
    for (const a of r.arcs) if (a.manual) { g.moveTo(a.cx + a.r * Math.cos(a.a0), a.cy + a.r * Math.sin(a.a0)); g.arc(a.cx, a.cy, a.r, a.a0, a.a0 + a.sweep, a.sweep < 0); }
    for (const l of r.lines) if (l.manual) { g.moveTo(l.x1, l.y1); g.lineTo(l.x2, l.y2); }
    g.stroke();
    const lim = 12 / v.s;
    // 트림·삭제·잇기: 마우스 아래 개체 강조
    const hlEnt = (sel, col, w) => {
      if (!sel) return;
      const e = r[sel.kind][sel.i];
      g.strokeStyle = col; g.lineWidth = w / v.s; g.beginPath();
      if (sel.kind === 'lines') { g.moveTo(e.x1, e.y1); g.lineTo(e.x2, e.y2); }
      else if (sel.kind === 'arcs') { const [p0] = arcEnds(e); g.moveTo(p0[0], p0[1]); g.arc(e.cx, e.cy, e.r, e.a0, e.a0 + e.sweep, e.sweep < 0); }
      else if (sel.kind === 'circles') { g.moveTo(e.cx + e.r, e.cy); g.arc(e.cx, e.cy, e.r, 0, Math.PI * 2); }
      else for (const ed of rectEdges(e)) { g.moveTo(ed.x1, ed.y1); g.lineTo(ed.x2, ed.y2); }
      g.stroke();
    };
    if ((t === 'trim' || t === 'delete') && state.hover) hlEnt(pick(r, state.hover, lim), t === 'trim' ? 'rgba(255,77,109,.9)' : 'rgba(255,77,109,.6)', 3);
    if (t === 'join') {
      // 사각형은 클릭될 변(선) 또는 모서리(점)만 강조
      const hlJoin = (pt, col) => {
        const sel = pick(r, pt, lim, ['lines', 'arcs', 'rects']);
        if (!sel) return;
        if (sel.kind !== 'rects') { hlEnt(sel, col, 3); return; }
        const tg = rectTarget(r.rects[sel.i], pt, lim);
        g.strokeStyle = col; g.fillStyle = col; g.lineWidth = 3 / v.s;
        if (tg.corner) { g.beginPath(); g.arc(tg.corner[0], tg.corner[1], 5 / v.s, 0, Math.PI * 2); g.fill(); }
        else { g.beginPath(); g.moveTo(tg.edge.x1, tg.edge.y1); g.lineTo(tg.edge.x2, tg.edge.y2); g.stroke(); }
      };
      if (state.hover) hlJoin(state.hover, 'rgba(255,181,71,.85)');
      if (state.pick.length) hlJoin(state.pick[0], '#ff4d6d');
    }
    if (t === 'cline' && state.draft && state.draft.kind === 'cline') {
      const b = snapPt(lineEnd(state.draft.a, state.draft.b));
      g.strokeStyle = '#ff4d6d'; g.lineWidth = 1.5 / v.s; g.beginPath(); g.moveTo(state.draft.a[0], state.draft.a[1]); g.lineTo(b[0], b[1]); g.stroke();
    }
    if (t === 'fillet') {
      const hl = (pt, col) => { const i = nearestLine(r.lines, pt, -1, lim); if (i < 0) return; const l = r.lines[i]; g.strokeStyle = col; g.lineWidth = 3 / v.s; g.beginPath(); g.moveTo(l.x1, l.y1); g.lineTo(l.x2, l.y2); g.stroke(); };
      if (state.hover) hl(state.hover, 'rgba(255,181,71,.8)');
      if (state.pick.length) hl(state.pick[0], '#ff4d6d');
    }
    const dot = (pt) => { g.fillStyle = '#ff4d6d'; g.beginPath(); g.arc(pt[0], pt[1], 3.5 / v.s, 0, Math.PI * 2); g.fill(); };
    if (t === 'arc') {
      state.pick.forEach(dot);
      if (state.hover && state.pick.length === 2) {
        const a = arc3(state.pick[0], state.pick[1], snapPt(state.hover));
        if (a) { g.strokeStyle = '#ff4d6d'; g.lineWidth = 1.5 / v.s; g.beginPath(); g.arc(a.cx, a.cy, a.r, a.a0, a.a0 + a.sweep, a.sweep < 0); g.stroke(); }
      } else if (state.hover && state.pick.length === 1) {
        const h = snapPt(state.hover); g.strokeStyle = '#ff4d6d'; g.setLineDash([4 / v.s, 3 / v.s]); g.beginPath(); g.moveTo(state.pick[0][0], state.pick[0][1]); g.lineTo(h[0], h[1]); g.stroke(); g.setLineDash([]);
      }
      if (state.hover) dot(snapPt(state.hover));
    }
    if (t === 'circle' && state.draft && state.draft.kind === 'circle') {
      const c = state.draft.a, rr = Math.hypot(state.draft.b[0] - c[0], state.draft.b[1] - c[1]);
      g.strokeStyle = '#ff4d6d'; g.lineWidth = 1.5 / v.s; g.beginPath(); g.arc(c[0], c[1], rr, 0, Math.PI * 2); g.stroke(); dot(c);
    } else if ((t === 'circle' || t === 'cline') && state.hover && !state.draft) dot(snapPt(state.hover));
  }
  if (t === 'brush' && state.hover) {
    g.lineWidth = 1 / v.s; g.strokeStyle = '#ff4d6d';
    g.beginPath(); g.arc(state.hover[0], state.hover[1], +$('brushSize').value / 2, 0, Math.PI * 2); g.stroke();
  }
}

function draw() {
  if (!state.work) return;
  queueHires();
  if (!state.view) fitView();
  const v = state.view;
  const r = state.res ? final() : null;
  // 변환 전 (편집 중인 원본)
  let g = prep(cvSrc);
  g.save();
  g.translate(v.tx, v.ty); g.scale(v.s, v.s);
  g.imageSmoothingEnabled = v.s < 2;
  g.drawImage(state.work, 0, 0);
  const HR = state.hires;
  if (HR && state.pdfSrc && HR.src === state.pdfSrc) g.drawImage(HR.c, HR.x0, HR.y0, HR.x1 - HR.x0, HR.y1 - HR.y0);
  if (r && $('showRemoved').checked && state.removedCanvas && Math.abs(r.width - state.work.width) < 1) {
    g.globalAlpha = 0.85;
    g.drawImage(state.removedCanvas, 0, 0, r.width, r.height);
    g.globalAlpha = 1;
  }
  drawOverlay(g, r, v);
  g.restore();

  // 변환 후 — DXF 와 같게 한 색상
  g = prep(cvDst);
  if (!r) return;
  g.save();
  g.translate(v.tx, v.ty); g.scale(v.s, v.s);
  if ($('ghost').checked) { g.globalAlpha = 0.18; if (cssVar('--ghost-invert') === '1') g.filter = 'invert(1)'; g.drawImage(state.work, 0, 0); g.filter = 'none'; g.globalAlpha = 1; }
  g.lineWidth = 1.4 / v.s; g.lineCap = 'round';
  g.strokeStyle = cssVar('--cad-line') || '#e9eef4';
  g.beginPath();
  for (const l of r.lines) { g.moveTo(l.x1, l.y1); g.lineTo(l.x2, l.y2); }
  for (const a of r.arcs) { g.moveTo(a.cx + a.r * Math.cos(a.a0), a.cy + a.r * Math.sin(a.a0)); g.arc(a.cx, a.cy, a.r, a.a0, a.a0 + a.sweep, a.sweep < 0); }
  for (const c of r.circles) { g.moveTo(c.cx + c.r, c.cy); g.arc(c.cx, c.cy, c.r, 0, Math.PI * 2); }
  for (const q of r.rects) g.rect(q.x0, q.y0, q.x1 - q.x0, q.y1 - q.y0);
  g.stroke();
  if ($('showNodes').checked) {
    // 끝점: 이어진 끝은 주황 작은 점, 끊긴 끝(아무것에도 닿지 않음)은 빨간 원
    const d = 2.2 / v.s;
    g.fillStyle = '#ffb547';
    for (const l of r.lines) { g.fillRect(l.x1 - d, l.y1 - d, 2 * d, 2 * d); g.fillRect(l.x2 - d, l.y2 - d, 2 * d, 2 * d); }
    for (const a of r.arcs) for (const p of arcEnds(a)) g.fillRect(p[0] - d, p[1] - d, 2 * d, 2 * d);
    g.strokeStyle = '#ff4d6d'; g.lineWidth = 2 / v.s;
    g.beginPath();
    for (const p of freeEnds(r)) { g.moveTo(p[0] + 6 / v.s, p[1]); g.arc(p[0], p[1], 6 / v.s, 0, Math.PI * 2); }
    g.stroke();
  }
  drawOverlay(g, r, v);
  g.restore();
}

// 끊긴 끝점: 다른 어떤 도형에도 닿지 않는 선·호 끝 (격자로 빠르게 찾음, 결과는 도면·편집별로 기억)
let feMemo = { key: null, pts: [] };
function freeEnds(r) {
  const key = state.res && JSON.stringify(state.edits) + '|' + r.lines.length + '|' + r.arcs.length + '|' + r.rects.length;
  if (feMemo.res === state.res && feMemo.key === key) return feMemo.pts;
  const tol = Math.max(0.75, 0.6 * (r.info?.stroke || 1));
  const C = 24, cells = new Map();
  const put = (x0, y0, x1, y1, e) => {
    for (let cx = Math.floor((x0 - tol) / C); cx <= Math.floor((x1 + tol) / C); cx++)
      for (let cy = Math.floor((y0 - tol) / C); cy <= Math.floor((y1 + tol) / C); cy++) {
        const k = cx + ',' + cy; if (!cells.has(k)) cells.set(k, []); cells.get(k).push(e);
      }
  };
  const segs = [];
  const addSeg = (s) => { segs.push(s); put(Math.min(s.x1, s.x2), Math.min(s.y1, s.y2), Math.max(s.x1, s.x2), Math.max(s.y1, s.y2), s); };
  for (const l of r.lines) addSeg({ x1: l.x1, y1: l.y1, x2: l.x2, y2: l.y2, src: l });
  for (const q of r.rects) for (const e of rectEdges(q)) addSeg({ ...e, src: q });
  for (const a of r.arcs) put(a.cx - a.r, a.cy - a.r, a.cx + a.r, a.cy + a.r, { arc: a, src: a });
  for (const c of r.circles) put(c.cx - c.r, c.cy - c.r, c.cx + c.r, c.cy + c.r, { circ: c, src: c });
  const T = 2 * Math.PI, nm = (v) => ((v % T) + T) % T;
  const dist = (e, p) => {
    if (e.circ) return Math.abs(Math.hypot(p[0] - e.circ.cx, p[1] - e.circ.cy) - e.circ.r);
    if (e.arc) {
      const a = e.arc, ang = Math.atan2(p[1] - a.cy, p[0] - a.cx);
      const off = a.sweep >= 0 ? nm(ang - a.a0) : nm(a.a0 - ang);
      if (off <= Math.abs(a.sweep) + 1e-6) return Math.abs(Math.hypot(p[0] - a.cx, p[1] - a.cy) - a.r);
      return Math.min(...arcEnds(a).map((q) => Math.hypot(q[0] - p[0], q[1] - p[1])));
    }
    const dx = e.x2 - e.x1, dy = e.y2 - e.y1, L2 = dx * dx + dy * dy || 1e-12;
    const t = Math.max(0, Math.min(1, ((p[0] - e.x1) * dx + (p[1] - e.y1) * dy) / L2));
    return Math.hypot(e.x1 + t * dx - p[0], e.y1 + t * dy - p[1]);
  };
  const out = [];
  const chk = (self, p) => {
    const list = cells.get(Math.floor(p[0] / C) + ',' + Math.floor(p[1] / C)) || [];
    if (!list.some((e) => e.src !== self && dist(e, p) <= tol)) out.push(p);
  };
  for (const l of r.lines) { chk(l, [l.x1, l.y1]); chk(l, [l.x2, l.y2]); }
  for (const a of r.arcs) for (const p of arcEnds(a)) chk(a, p);
  feMemo = { res: state.res, key, pts: out };
  return out;
}
$('nodesBtn').addEventListener('click', () => { $('showNodes').checked = !$('showNodes').checked; syncNodesBtn(); draw(); });
$('showNodes').addEventListener('change', syncNodesBtn);
function syncNodesBtn() { const on = $('showNodes').checked; $('nodesBtn').classList.toggle('on', on); $('nodesBtn').setAttribute('aria-pressed', String(on)); }

function toImage(cv, e) {
  const rc = cv.getBoundingClientRect(), v = state.view;
  return [(e.clientX - rc.left - v.tx) / v.s, (e.clientY - rc.top - v.ty) / v.s];
}

for (const cv of [cvSrc, cvDst]) {
  cv.addEventListener('wheel', (e) => {
    if (!state.view) return;
    e.preventDefault();
    const rc = cv.getBoundingClientRect();
    const mx = e.clientX - rc.left, my = e.clientY - rc.top;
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
    let p = toImage(cv, e);
    const editing = e.button === 0 && state.tool !== 'pan' && state.res;
    if (editing && (state.tool === 'circle' || state.tool === 'cline')) p = snapPt(p);
    drag = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, editing, a: p };
    if (editing && state.tool === 'brush') { begin(true); state.brushLast = null; brushTo(p); draw(); }
  });
  cv.addEventListener('pointermove', (e) => {
    const p = state.view ? toImage(cv, e) : null;
    if (state.tool === 'brush' || vecTools.has(state.tool)) { state.hover = p; if (!drag) draw(); }
    if (!drag) return;
    if (drag.editing) {
      if (state.tool === 'brush') brushTo(p);
      else state.draft = { kind: state.tool, a: drag.a, b: p };
    } else {
      state.view.tx += e.clientX - drag.x; state.view.ty += e.clientY - drag.y;
      drag.x = e.clientX; drag.y = e.clientY;
    }
    draw();
  });
  cv.addEventListener('pointerleave', () => { if (state.hover) { state.hover = null; draw(); } });
  cv.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const d = drag; drag = null;
    state.draft = null;
    if (!d.editing) { draw(); return; }
    const p = toImage(cv, e);
    const moved = Math.hypot(e.clientX - d.sx, e.clientY - d.sy);
    const t = state.tool;
    if (t === 'brush') { state.brushLast = null; afterEdit(true); return; }
    if (t === 'pin') { moved < 5 ? clickPin(p) : addPin(d.a, p); }
    else if (t === 'arc') { if (moved < 5) clickArc(p); }
    else if (t === 'fillet') { if (moved < 5) clickFillet(p); }
    else if (t === 'circle') { if (moved >= 5) addCircle(d.a, snapPt(p)); }
    else if (t === 'cline') { if (moved >= 5) addCLine(d.a, p); }
    else if (t === 'trim') { if (moved < 5) clickTrim(p); }
    else if (t === 'delete') { if (moved < 5) clickDelete(p); }
    else if (t === 'join') { if (moved < 5) clickJoin(p); }
    else if (moved >= 5) {
      if (t === 'erase') eraseBox(d.a, p);
      else if (t === 'line') drawLine(d.a, p);
      else if (t === 'crop') cropBox(d.a, p);
      else if (t === 'symbol') createSymbol(d.a, p);
      else if (t === 'ocr') openOcr(d.a, p);
      else if (t === 'area') setArea(d.a, p);
    }
    draw();
  });
  cv.addEventListener('dblclick', () => { if (state.tool === 'pan') { fitView(); draw(); } });
}
new ResizeObserver(() => draw()).observe(views);
labels();
updateEditButtons();

// ───────── 결과 도면 탭 (전체 도면 · 하우징 심벌) ─────────
// 탭마다 원본·결과·편집 이력·보기를 따로 가짐. 바꿀 때 state 의 해당 값들을 통째로 교체
const DOC_KEYS = ['pdfSrc', 'pdfSrc0', 'cleanMask', 'pdf', 'vec', 'mode', 'original', 'work', 'name', 'res', 'removedCanvas', 'view', 'dark', 'edits', 'undo', 'redo', 'gridGuessed', 'gridPx', 'dirty'];
let docs = [], activeDoc = null, symSeq = 0;
function resetDocs() {
  docs = [{ id: 0, title: '전체 도면', data: null }];
  activeDoc = docs[0]; symSeq = 0;
  renderTabs();
}
function saveDoc(d) {
  d.data = Object.fromEntries(DOC_KEYS.map((k) => [k, state[k]]));
  d.realWidth = $('realWidth').value;
}
function switchDoc(d) {
  if (d === activeDoc) return;
  if (activeDoc) saveDoc(activeDoc);
  activeDoc = d;
  Object.assign(state, d.data);
  state.job++; state.draft = null; state.pick = []; state.hover = null;
  $('realWidth').value = d.realWidth || '';
  $('busy').hidden = true;
  $('srcTitle').textContent = d.box ? `원본 · ${d.title} 영역` : '변환 전 · 원본';
  if (state.tool === 'symbol' && d !== docs[0]) setTool('pan');
  updateEditButtons(); updateModeUI(); renderTabs();
  if (state.gridPx) fillGridInputs(state.gridPx);
  if (!state.res || state.dirty) run(); else { updateStats(); draw(); }
}
function renderTabs() {
  const el = $('docTabs');
  if (!el) return;
  el.innerHTML = docs.map((d, i) => `<button class="dtab ${i ? 'sym' : 'main'}" role="tab" data-i="${i}" aria-selected="${d === activeDoc}" title="${i ? d.title + ' — 이 심벌만 따로 편집·DXF 저장' : 'DXF · 불러온 도면 전체'}">` +
    `<svg class="ic"><use href="#${i ? 'i-symbol' : 'i-sheet'}"/></svg>${i ? '심벌 ' + d.id : '전체 도면'}` +
    (i ? `<span class="x" data-close="${i}" title="탭 닫기"><svg class="ic"><use href="#i-close"/></svg></span>` : '') + '</button>').join('') +
    `<button class="dtab-add" id="addSym" title="원본에서 하우징 심벌 영역을 드래그해 새 탭으로 (S)"><svg class="ic"><use href="#i-symbol"/></svg>+ 심벌</button>`;
}
$('docTabs').addEventListener('click', (e) => {
  const x = e.target.closest('[data-close]');
  if (x) { closeDoc(docs[+x.dataset.close]); return; }
  if (e.target.closest('#addSym')) { if (!state.work) { toast('먼저 이미지를 불러오세요'); return; } setTool('symbol'); toast('왼쪽 원본에서 하우징 심벌 영역을 드래그하세요'); return; }
  const b = e.target.closest('.dtab');
  if (b) switchDoc(docs[+b.dataset.i]);
});
function closeDoc(d) {
  if (!d || d === docs[0]) return;
  const edited = (d === activeDoc ? state.undo : d.data.undo).length;
  if (edited && !confirm(`${d.title} 탭을 닫을까요? 이 탭에서 편집한 내용은 사라집니다.`)) return;
  if (d === activeDoc) switchDoc(docs[0]);
  docs = docs.filter((x) => x !== d);
  renderTabs(); draw();
}
// 선을 사각 영역 안쪽 부분만 남김 (Liang–Barsky). 영역 밖이면 null
function clipLine(l, x0, y0, x1, y1) {
  const dx = l.x2 - l.x1, dy = l.y2 - l.y1;
  let t0 = 0, t1 = 1;
  for (const [p, q] of [[-dx, l.x1 - x0], [dx, x1 - l.x1], [-dy, l.y1 - y0], [dy, y1 - l.y1]]) {
    if (Math.abs(p) < 1e-12) { if (q < 0) return null; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r; } else { if (r < t0) return null; if (r < t1) t1 = r; }
  }
  if (t0 === 0 && t1 === 1) return l; // 영역 안에 다 들어간 선은 길이와 상관없이 그대로 (PDF 곡선·글자는 1px 미만 조각이 많음)
  if ((t1 - t0) * Math.hypot(dx, dy) < 0.05) return null;
  return { ...l, x1: l.x1 + t0 * dx, y1: l.y1 + t0 * dy, x2: l.x1 + t1 * dx, y2: l.y1 + t1 * dy };
}
// 호를 사각 영역 안쪽 부분들로 자름 (경계를 넘는 큰 호·원도 안쪽 조각은 남김)
function clipArc(q, x0, y0, x1, y1) {
  const tol = 0.5, inside = (t) => { const a = q.a0 + q.sweep * t, x = q.cx + q.r * Math.cos(a), y = q.cy + q.r * Math.sin(a); return x >= x0 - tol && x <= x1 + tol && y >= y0 - tol && y <= y1 + tol; };
  const n = Math.max(24, Math.min(720, Math.ceil(Math.abs(q.sweep) * q.r / 2)));
  const ins = []; for (let i = 0; i <= n; i++) ins.push(inside(i / n));
  if (ins.every(Boolean)) return [q];
  const edge = (lo, hi, loIn) => { for (let j = 0; j < 30; j++) { const m = (lo + hi) / 2; if (inside(m) === loIn) lo = m; else hi = m; } return (lo + hi) / 2; };
  const out = [];
  let i = 0;
  while (i <= n) {
    if (!ins[i]) { i++; continue; }
    let j = i; while (j < n && ins[j + 1]) j++;
    const t0 = i === 0 ? 0 : edge((i - 1) / n, i / n, false), t1 = j === n ? 1 : edge(j / n, (j + 1) / n, true);
    if ((t1 - t0) * Math.abs(q.sweep) * q.r >= 1) out.push({ ...q, a0: q.a0 + q.sweep * t0, sweep: q.sweep * (t1 - t0) });
    i = j + 1;
  }
  return out;
}
function clipShapes(f, x0, y0, x1, y1) {
  const inB = (x, y) => x >= x0 - 0.5 && x <= x1 + 0.5 && y >= y0 - 0.5 && y <= y1 + 0.5;
  const lines = f.lines.map((l) => clipLine(l, x0, y0, x1, y1)).filter(Boolean);
  const arcs = f.arcs.flatMap((q) => clipArc(q, x0, y0, x1, y1));
  const circles = [];
  for (const c of f.circles) {
    if (inB(c.cx - c.r, c.cy - c.r) && inB(c.cx + c.r, c.cy + c.r)) circles.push(c);
    else arcs.push(...clipArc({ ...c, a0: 0, sweep: 2 * Math.PI }, x0, y0, x1, y1));
  }
  const rects = [];
  for (const q of f.rects) {
    if (inB(q.x0, q.y0) && inB(q.x1, q.y1)) { rects.push(q); continue; }
    const L = (ax, ay, bx, by) => clipLine({ x1: ax, y1: ay, x2: bx, y2: by, layer: q.layer || 'OUTLINE' }, x0, y0, x1, y1);
    lines.push(...[L(q.x0, q.y0, q.x1, q.y0), L(q.x1, q.y0, q.x1, q.y1), L(q.x1, q.y1, q.x0, q.y1), L(q.x0, q.y1, q.x0, q.y0)].filter(Boolean));
  }
  const T = (o, ks) => { const c = { ...o }; for (const [kx, ky] of ks) { c[kx] -= x0; c[ky] -= y0; } return c; };
  return {
    lines: lines.map((l) => T(l, [['x1', 'y1'], ['x2', 'y2']])), arcs: arcs.map((q) => T(q, [['cx', 'cy']])),
    circles: circles.map((q) => T(q, [['cx', 'cy']])), rects: rects.map((q) => T(q, [['x0', 'y0'], ['x1', 'y1']])),
  };
}
function createSymbol(a, b) {
  if (activeDoc !== docs[0]) return;
  const r = normBox(a, b);
  const pad = Math.max(4, Math.round(2 * (state.res?.info?.stroke || 2)));
  const x0 = Math.max(0, Math.floor(r.x0) - pad), y0 = Math.max(0, Math.floor(r.y0) - pad);
  const x1 = Math.min(state.work.width, Math.ceil(r.x1) + pad), y1 = Math.min(state.work.height, Math.ceil(r.y1) + pad);
  if (x1 - x0 < 12 || y1 - y0 < 12) { toast('심벌 영역이 너무 작습니다'); return; }
  const W = x1 - x0, H = y1 - y0;
  const crop = document.createElement('canvas');
  crop.width = W; crop.height = H;
  const g = crop.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
  g.drawImage(state.work, -x0, -y0);
  // 전체 도면에서 지운 부분(지시선·원문자·글자)은 하얗게 — 영역이 지시선을 중간에서 잘라도 남지 않게
  let cleanMask = null;
  if (state.mode !== 'vector' && state.removedCanvas && state.res && $('removeAnnotations').checked) {
    const m = document.createElement('canvas');
    m.width = state.work.width; m.height = state.work.height;
    const mg = m.getContext('2d');
    for (const [dx, dy] of [[0, 0], [-1.5, 0], [1.5, 0], [0, -1.5], [0, 1.5]]) mg.drawImage(state.removedCanvas, dx, dy, m.width, m.height); // 가장자리 잔상까지 덮게 살짝 넓힘
    mg.globalCompositeOperation = 'source-in'; mg.fillStyle = '#fff'; mg.fillRect(0, 0, m.width, m.height);
    g.drawImage(m, -x0, -y0);
    cleanMask = document.createElement('canvas');
    cleanMask.width = W; cleanMask.height = H;
    cleanMask.getContext('2d').drawImage(m, -x0, -y0);
  }
  // 벡터: 전체 도면과 같은 도형을 영역 경계에서 잘라 가져옴 (선·호·원·사각형 모두). PDF 면 이미지 인식으로도 바꿀 수 있게 항상 준비
  let vec = null;
  const vsrc = state.mode === 'vector' && state.res ? final() : state.vec;
  if (vsrc) {
    vec = { ...clipShapes(vsrc, x0, y0, x1, y1), width: W, height: H };
    if (!(vec.lines.length + vec.arcs.length + vec.circles.length + vec.rects.length)) vec = null;
  }
  if (state.mode === 'vector' && !vec) { toast('영역 안에 도형이 없습니다'); return; }
  const src = state.pdfSrc ? { ...state.pdfSrc, ox: state.pdfSrc.ox + x0, oy: state.pdfSrc.oy + y0 } : null;
  saveDoc(activeDoc);
  const n = ++symSeq;
  const d = {
    id: n, title: `하우징 심벌 ${n}`, box: { x0, y0, x1, y1 }, realWidth: '',
    data: {
      pdfSrc: src, pdfSrc0: src, cleanMask,
      pdf: null, vec, mode: state.mode === 'vector' && vec ? 'vector' : 'raster', original: crop, work: cloneCanvas(crop),
      name: `${state.name}_symbol${n}`, res: null, removedCanvas: null, view: null, dark: null,
      edits: newEdits(), undo: [], redo: [], gridGuessed: false, gridPx: null, dirty: true,
    },
  };
  docs.push(d);
  setTool('pan');
  switchDoc(d);
  toast(`${d.title} 탭을 만들었습니다 — 이 탭의 편집·DXF 저장은 심벌에만 적용됩니다`);
}
resetDocs();

$('openGrid').addEventListener('click', () => { const d = $('gridSec'); d.open = true; d.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); });

// ───────── PDF 확대 시 고해상도 다시 그리기 ─────────
// 확대·이동이 멈추면(0.18초) 보이는 영역만 화면 해상도로 PDF 를 다시 그려 원본 위에 덮음
let hiT = 0, hiBusy = false;
function queueHires() {
  clearTimeout(hiT);
  if (!state.pdfSrc) return;
  hiT = setTimeout(updateHires, 180);
}
async function updateHires() {
  const src = state.pdfSrc, v = state.view, W = state.work;
  if (!src || !v || !W) return;
  const dpr = window.devicePixelRatio || 1;
  let k = v.s * dpr;
  if (k <= 1.1) { if (state.hires) { state.hires = null; draw(); } return; }
  const cw = cvSrc.clientWidth, ch = cvSrc.clientHeight;
  const pad = 0.15 * Math.max(cw, ch) / v.s;
  const x0 = Math.max(0, -v.tx / v.s - pad), y0 = Math.max(0, -v.ty / v.s - pad);
  const x1 = Math.min(W.width, (cw - v.tx) / v.s + pad), y1 = Math.min(W.height, (ch - v.ty) / v.s + pad);
  if (x1 <= x0 || y1 <= y0) return;
  k = Math.min(k, Math.sqrt(16e6 / ((x1 - x0) * (y1 - y0)))); // 메모리 보호 (최대 약 1600만 화소)
  const H = state.hires;
  if (H && H.src === src && Math.abs(H.k - k) / k < 0.05 && H.x0 <= x0 + 0.5 && H.y0 <= y0 + 0.5 && H.x1 >= x1 - 0.5 && H.y1 >= y1 - 0.5) return;
  if (hiBusy) { hiT = setTimeout(updateHires, 120); return; }
  hiBusy = true;
  try {
    const c = await renderRegion(src, x0, y0, x1, y1, k);
    if (c && state.pdfSrc === src) { state.hires = { c, src, k, x0, y0, x1, y1 }; draw(); }
  } finally { hiBusy = false; }
}

// ───────── 텍스트 인식 (PDF 글자 정보 / OCR) ─────────
const ocr = { box: null, doc: null, worker: null, langs: '', busy: false };
const vendorUrl = (p) => new URL('../vendor/tesseract/' + p, import.meta.url).href;
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  return new Promise((res, rej) => {
    const sc = document.createElement('script');
    sc.src = vendorUrl('tesseract.min.js');
    sc.onload = () => res(window.Tesseract); sc.onerror = () => rej(new Error('OCR 엔진을 불러오지 못했습니다'));
    document.head.appendChild(sc);
  });
}
function ocrStatus(msg, pct) {
  $('ocrStatus').innerHTML = msg + (pct != null ? `<div class="bar"><i style="width:${Math.round(pct * 100)}%"></i></div>` : '');
}
async function getWorker(langs) {
  if (ocr.worker && ocr.langs === langs) return ocr.worker;
  if (ocr.worker) { try { await ocr.worker.terminate(); } catch {} ocr.worker = null; }
  const T = await loadTesseract();
  const LABEL = { 'loading tesseract core': 'OCR 엔진 준비', 'initializing tesseract': 'OCR 엔진 준비', 'loading language traineddata': '언어 데이터 읽는 중', 'initializing api': '준비 중', 'recognizing text': '글자 인식 중' };
  ocr.worker = await T.createWorker(langs, 1, {
    workerPath: vendorUrl('worker.min.js'), corePath: vendorUrl('core'), langPath: vendorUrl('lang'),
    workerBlobURL: false, gzip: true,
    logger: (m) => { if (ocr.busy) ocrStatus((LABEL[m.status] || m.status) + '…', m.progress); },
  });
  ocr.langs = langs;
  return ocr.worker;
}
// OCR 용 이미지: PDF 면 그 영역을 고해상도로, 아니면 작업 이미지를 확대해 잘라냄 (가장자리 여백 포함)
async function ocrImage(b) {
  const w = b.x1 - b.x0, h = b.y1 - b.y0;
  let k = Math.max(2, Math.min(6, 2400 / Math.max(w, h)));
  let src = null;
  if (state.pdfSrc) src = await renderRegion(state.pdfSrc, b.x0, b.y0, b.x1, b.y1, k);
  if (!src) {
    k = Math.max(1, Math.min(4, 2000 / Math.max(w, h)));
    src = document.createElement('canvas');
    src.width = Math.round(w * k); src.height = Math.round(h * k);
    const g = src.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(state.work, b.x0, b.y0, w, h, 0, 0, src.width, src.height);
  }
  const pad = 16, c = document.createElement('canvas');
  c.width = src.width + 2 * pad; c.height = src.height + 2 * pad;
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.drawImage(src, pad, pad);
  return c;
}
function showPreview(c) {
  const p = $('ocrPrev');
  p.width = c.width; p.height = c.height;
  p.getContext('2d').drawImage(c, 0, 0);
}
async function runOcr() {
  if (!ocr.box || ocr.busy) return;
  ocr.busy = true;
  $('ocrRun').disabled = true;
  $('ocrSrc').textContent = 'OCR'; $('ocrSrc').className = 'ocr-src';
  try {
    ocrStatus('OCR 준비 중…', 0);
    const img = await ocrImage(ocr.box);
    showPreview(img);
    const wk = await getWorker($('ocrLang').value);
    await wk.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' });
    const { data } = await wk.recognize(img);
    const text = data.text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    $('ocrText').value = text;
    ocrStatus(text ? `OCR 완료 · 신뢰도 ${Math.round(data.confidence)}% — 틀린 글자는 직접 고치세요` : '글자를 찾지 못했습니다. 영역을 글자에 더 맞추거나 언어를 바꿔 보세요');
  } catch (err) {
    console.error(err);
    ocrStatus('OCR 실패: ' + err.message);
  } finally { ocr.busy = false; $('ocrRun').disabled = false; }
}
async function openOcr(a, b) {
  const r = normBox(a, b);
  const box = { x0: Math.max(0, r.x0), y0: Math.max(0, r.y0), x1: Math.min(state.work.width, r.x1), y1: Math.min(state.work.height, r.y1) };
  if (box.x1 - box.x0 < 4 || box.y1 - box.y0 < 4) { toast('영역이 너무 작습니다'); return; }
  ocr.box = box; ocr.doc = activeDoc;
  $('ocrDlg').hidden = false;
  $('ocrText').value = '';
  draw();
  // PDF 에 글자 정보가 있으면 그대로 (정확) — 없으면 OCR
  if (state.pdfSrc) {
    try {
      const t = await textInBox(state.pdfSrc, box.x0, box.y0, box.x1, box.y1);
      if (t) {
        showPreview(await ocrImage(box));
        $('ocrText').value = t;
        $('ocrSrc').textContent = 'PDF 글자 정보'; $('ocrSrc').className = 'ocr-src pdf';
        ocrStatus('PDF 에 들어 있는 글자를 그대로 읽었습니다 (OCR 오차 없음). [다시 인식] 은 OCR 로 읽습니다');
        return;
      }
    } catch (err) { console.warn('PDF 글자 읽기 실패', err); }
  }
  runOcr();
}
function closeOcr() { $('ocrDlg').hidden = true; ocr.box = null; draw(); }
$('ocrClose').addEventListener('click', closeOcr);
$('ocrRun').addEventListener('click', runOcr);
$('ocrLang').addEventListener('change', () => { if (ocr.box) runOcr(); });
$('ocrCopy').addEventListener('click', async () => {
  const t = $('ocrText').value;
  try { await navigator.clipboard.writeText(t); toast('글자를 복사했습니다'); }
  catch { $('ocrText').select(); document.execCommand('copy'); toast('글자를 복사했습니다'); }
});
$('ocrSave').addEventListener('click', () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([$('ocrText').value], { type: 'text/plain;charset=utf-8' }));
  a.download = state.name + '_text.txt'; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});
