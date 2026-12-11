// PDF to CAD 벡터화 엔진 (순수 JS, 브라우저/워커/Node 공용)
// 입력: 업스케일된 RGBA 이미지 + 배율 k
// 출력: 원본 픽셀 좌표계(y 아래 방향)의 lines / arcs / circles / rects

export const DEFAULTS = {
  threshold: 0,          // 0 = Otsu 자동
  removeAnnotations: true,
  removeText: true,      // 글자(핀 번호·로고 문자) 제거
  textMax: 0,            // 원본 px: 글자 최대 크기 (0 = 자동)
  mergeGap: 1.0,         // 원본 px: 이 간격 이하로 붙은 선은 1개로 병합 (모폴로지 closing 반경)
  detectRects: true,
  fitArcs: true,
  tolerance: 1.0,        // 원본 px: 단순화 허용오차
  snapAngle: 3.0,        // deg: 수평/수직 스냅
  joinGap: 8,            // 원본 px: 끊어진 선을 이어 줄 최대 틈
  straighten: true,      // 찌그러진 선 바로잡기 (각도 스냅 확대 + 같은 높이/위치로 정렬)
};

// 거의 같은 높이(수평)·위치(수직)의 선들을 한 좌표로 정렬 — 계단처럼 어긋난 선을 곧게
function alignHV(lines, tol) {
  for (const o of ['h', 'v']) {
    const L = lines.filter((l) => l.o === o).sort((a, b) => (o === 'h' ? a.y1 - b.y1 : a.x1 - b.x1));
    let i = 0;
    while (i < L.length) {
      let j = i + 1;
      const pos = (l) => (o === 'h' ? l.y1 : l.x1);
      while (j < L.length && pos(L[j]) - pos(L[j - 1]) <= tol && pos(L[j]) - pos(L[i]) <= 1.5 * tol) j++;
      if (j - i > 1) {
        let sw = 0, sp = 0;
        for (let q = i; q < j; q++) { const l = L[q]; const w = Math.hypot(l.x2 - l.x1, l.y2 - l.y1); sw += w; sp += pos(l) * w; }
        const v = sp / (sw || 1);
        for (let q = i; q < j; q++) { if (o === 'h') L[q].y1 = L[q].y2 = v; else L[q].x1 = L[q].x2 = v; }
      }
      i = j;
    }
  }
}

// ───────────────────────── 기본 유틸 ─────────────────────────
function toGray(rgba, n) {
  const g = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const a = rgba[j + 3] / 255;
    const v = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
    g[i] = Math.round(v * a + 255 * (1 - a));
  }
  return g;
}

function otsu(gray) {
  const hist = new Float64Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; thr = t; }
  }
  return thr;
}

// 연결요소 라벨링. target: 1이면 잉크, 0이면 배경. conn: 4|8
function label(mask, w, h, target, conn) {
  const labels = new Int32Array(w * h).fill(-1);
  const stats = [];
  const stack = new Int32Array(w * h);
  for (let s = 0; s < w * h; s++) {
    if (labels[s] !== -1 || mask[s] !== target) continue;
    const id = stats.length;
    const st = { area: 0, minx: w, miny: h, maxx: -1, maxy: -1, touch: false, sx: 0, sy: 0, p0: s };
    let sp = 0;
    stack[sp++] = s;
    labels[s] = id;
    while (sp) {
      const p = stack[--sp];
      const x = p % w, y = (p - x) / w;
      st.area++; st.sx += x; st.sy += y;
      if (x < st.minx) st.minx = x; if (x > st.maxx) st.maxx = x;
      if (y < st.miny) st.miny = y; if (y > st.maxy) st.maxy = y;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) st.touch = true;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          if (conn === 4 && dx && dy) continue;
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const q = yy * w + xx;
          if (labels[q] === -1 && mask[q] === target) { labels[q] = id; stack[sp++] = q; }
        }
      }
    }
    stats.push(st);
  }
  return { labels, stats };
}

// 선 두께 추정: 잉크 픽셀의 min(수평 런, 수직 런) 하위 분위값 (굵은 벽이 많아도 가는 선 기준)
function strokeWidth(mask, w, h, q = 0.25) {
  const hr = new Uint16Array(w * h), vr = new Uint16Array(w * h);
  for (let y = 0; y < h; y++) {
    let x = 0;
    while (x < w) {
      if (!mask[y * w + x]) { x++; continue; }
      let e = x;
      while (e < w && mask[y * w + e]) e++;
      for (let i = x; i < e; i++) hr[y * w + i] = e - x;
      x = e;
    }
  }
  for (let x = 0; x < w; x++) {
    let y = 0;
    while (y < h) {
      if (!mask[y * w + x]) { y++; continue; }
      let e = y;
      while (e < h && mask[e * w + x]) e++;
      for (let i = y; i < e; i++) vr[i * w + x] = e - y;
      y = e;
    }
  }
  const hist = new Uint32Array(256);
  let n = 0;
  for (let i = 0; i < w * h; i++) if (mask[i]) { hist[Math.min(255, Math.min(hr[i], vr[i]))]++; n++; }
  let acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * q) return Math.max(1, v); }
  return 1;
}

// 정사각 커널 팽창/침식 (분리형)
function morph(mask, w, h, r, dilate) {
  if (r <= 0) return mask.slice();
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  const v = dilate ? 1 : 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let res = dilate ? 0 : 1;
      for (let d = -r; d <= r; d++) {
        const xx = x + d;
        const m = xx < 0 || xx >= w ? 0 : mask[y * w + xx];
        if (m === v) { res = v; break; }
      }
      tmp[y * w + x] = res;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let res = dilate ? 0 : 1;
      for (let d = -r; d <= r; d++) {
        const yy = y + d;
        const m = yy < 0 || yy >= h ? 0 : tmp[yy * w + x];
        if (m === v) { res = v; break; }
      }
      out[y * w + x] = res;
    }
  }
  return out;
}

// ───────────────────────── 지시선 + 원문자 제거 ─────────────────────────
function removeAnnotations(ink, w, h, sw, removed) {
  const holes = label(ink, w, h, 0, 4);
  const minDim = Math.min(w, h);
  const balloons = [];
  for (let id = 0; id < holes.stats.length; id++) {
    const s = holes.stats[id];
    if (s.touch) continue;
    const bw = s.maxx - s.minx + 1, bh = s.maxy - s.miny + 1;
    if (bw < 5 * sw || bw > 0.45 * minDim) continue;
    const asp = bw / bh;
    if (asp < 0.8 || asp > 1.25) continue;
    const fill = s.area / (bw * bh);
    if (fill < 0.35 || fill > 0.84) continue;
    const cx = (s.minx + s.maxx + 1) / 2, cy = (s.miny + s.maxy + 1) / 2;
    const rIn = (bw + bh) / 4;
    // 모서리는 원 밖이어야 함
    let cornerIn = 0;
    for (const [fx, fy] of [[0.08, 0.08], [0.92, 0.08], [0.08, 0.92], [0.92, 0.92]]) {
      const px = Math.floor(s.minx + fx * bw), py = Math.floor(s.miny + fy * bh);
      if (holes.labels[py * w + px] === id) cornerIn++;
    }
    if (cornerIn > 0) continue;
    // 원 둘레가 잉크인지 확인
    const rr = rIn + sw / 2;
    let on = 0;
    const N = 72;
    for (let i = 0; i < N; i++) {
      const a = (i / N) * Math.PI * 2;
      let hit = false;
      for (let dr = -sw; dr <= sw && !hit; dr++) {
        const px = Math.round(cx + (rr + dr) * Math.cos(a) - 0.5), py = Math.round(cy + (rr + dr) * Math.sin(a) - 0.5);
        if (px >= 0 && py >= 0 && px < w && py < h && ink[py * w + px]) hit = true;
      }
      if (hit) on++;
    }
    if (on / N < 0.8) continue;
    balloons.push({ cx, cy, r: rIn + sw });
  }

  const eraseAt = makeEraser(ink, w, removed);
  for (const b of balloons) eraseBalloon(ink, w, h, sw, b, eraseAt);
  return balloons;
}

function makeEraser(ink, w, removed) {
  return (x, y) => {
    const p = y * w + x;
    if (ink[p]) { ink[p] = 0; removed[p] = 1; }
  };
}

// 원(문자 포함) 지우고, 원에서 뻗어나간 지시선 추적 제거
function eraseBalloon(ink, w, h, sw, b, eraseAt) {
  const R = b.r + 1.5;
  for (let y = Math.floor(b.cy - R - 1); y <= Math.ceil(b.cy + R + 1); y++) {
    for (let x = Math.floor(b.cx - R - 1); x <= Math.ceil(b.cx + R + 1); x++) {
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      if (Math.hypot(x + 0.5 - b.cx, y + 0.5 - b.cy) <= R) eraseAt(x, y);
    }
  }
  const N = 180;
  const hits = [];
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2;
    let hit = false;
    for (let dr = 1; dr <= 3 && !hit; dr++) {
      const px = Math.floor(b.cx + (R + dr) * Math.cos(a)), py = Math.floor(b.cy + (R + dr) * Math.sin(a));
      if (px >= 0 && py >= 0 && px < w && py < h && ink[py * w + px]) hit = true;
    }
    hits.push(hit);
  }
  const start = hits.indexOf(false);
  if (start === -1) return;
  const clusters = [];
  for (let k = 1; k <= N; k++) {
    const i = (start + k) % N;
    if (hits[i] && !hits[(i - 1 + N) % N]) clusters.push({ s: i, e: i });
    else if (hits[i] && clusters.length) clusters[clusters.length - 1].e = i;
  }
  for (const c of clusters) {
    const span = (c.e - c.s + N) % N;
    if (span > N / 6) continue; // 너무 넓으면 지시선이 아님
    const a = ((c.s + span / 2) / N) * Math.PI * 2;
    const sx = b.cx + (R + 2) * Math.cos(a), sy = b.cy + (R + 2) * Math.sin(a);
    traceLeader(ink, w, h, sw, sx, sy, Math.cos(a), Math.sin(a), eraseAt);
  }
}

// ───────────────────────── 글자 제거 ─────────────────────────
// 수평/수직 런 길이와 런의 시작·끝 좌표
function runs(mask, w, h) {
  const hr = new Uint16Array(w * h), vr = new Uint16Array(w * h);
  const hs = new Int32Array(w * h), he = new Int32Array(w * h), vs = new Int32Array(w * h), ve = new Int32Array(w * h);
  for (let y = 0; y < h; y++) {
    let x = 0;
    while (x < w) {
      if (!mask[y * w + x]) { x++; continue; }
      let e = x;
      while (e < w && mask[y * w + e]) e++;
      for (let i = x; i < e; i++) { const p = y * w + i; hr[p] = e - x; hs[p] = x; he[p] = e - 1; }
      x = e;
    }
  }
  for (let x = 0; x < w; x++) {
    let y = 0;
    while (y < h) {
      if (!mask[y * w + x]) { y++; continue; }
      let e = y;
      while (e < h && mask[e * w + x]) e++;
      for (let i = y; i < e; i++) { const p = i * w + x; vr[p] = e - y; vs[p] = y; ve[p] = e - 1; }
      y = e;
    }
  }
  return { hr, vr, hs, he, vs, ve };
}

function median(a) { if (!a.length) return 0; const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; }

// 1) 떨어져 있는 작은 덩어리(숫자·문자) 제거  2) 선에 겹친 글자 제거 (선은 보존)
//    글자 주위에 원 고리가 있으면 원문자로 보고 지시선까지 제거
function removeText(ink, w, h, sw, removed, o, k) {
  const eraseAt = makeEraser(ink, w, removed);
  const minDim = Math.min(w, h);
  const Tmax = o.textMax > 0 ? o.textMax * k : Math.max(0.065 * minDim, 10 * k);
  const comps = label(ink, w, h, 1, 8);
  const holes = label(ink, w, h, 0, 4);
  // 사각형 테두리(작은 사각형 등)는 도형이므로 보호
  const protect = new Uint8Array(comps.stats.length);
  for (const hs of holes.stats) {
    if (hs.touch) continue;
    const up = hs.p0 - w;
    if (up < 0) continue;
    const cid = comps.labels[up];
    if (cid < 0) continue;
    const c = comps.stats[cid];
    const hw = hs.maxx - hs.minx + 1, hh = hs.maxy - hs.miny + 1;
    const cw = c.maxx - c.minx + 1, ch = c.maxy - c.miny + 1;
    if (hs.area / (hw * hh) >= 0.85 && hw >= 0.5 * cw && hh >= 0.5 * ch) protect[cid] = 1;
  }
  // 네 변이 모두 잉크로 둘러싸인 덩어리 = 상자(핀 사각형·로고 테두리). 글자가 붙어 있어도 테두리는 도형
  const band = Math.max(2, Math.ceil(1.6 * sw));
  // 덩어리 안에서 사각 테두리(틀)를 찾는다: 가장 바깥의 '꽉 찬' 행·열. 글자가 틀 밖으로 삐져나와도 틀만 잡힌다
  const frameOf = (c, id) => {
    const cw = c.maxx - c.minx + 1, ch = c.maxy - c.miny + 1;
    if (cw < 4 * band || ch < 4 * band) return null;
    const rowN = new Int32Array(ch);
    for (let y = c.miny; y <= c.maxy; y++) for (let x = c.minx; x <= c.maxx; x++) if (comps.labels[y * w + x] === id) rowN[y - c.miny]++;
    const rmax = Math.max(...rowN);
    let y0 = -1, y1 = -1;
    for (let i = 0; i < ch; i++) if (rowN[i] >= 0.7 * rmax) { if (y0 < 0) y0 = i; y1 = i; }
    y0 += c.miny; y1 += c.miny;
    const fh = y1 - y0 + 1;
    if (fh < 4 * band) return null;
    const colN = new Int32Array(cw);
    for (let y = y0; y <= y1; y++) for (let x = c.minx; x <= c.maxx; x++) if (comps.labels[y * w + x] === id) colN[x - c.minx]++;
    let x0 = -1, x1 = -1;
    for (let i = 0; i < cw; i++) if (colN[i] >= 0.7 * fh) { if (x0 < 0) x0 = i; x1 = i; }
    if (x0 < 0) return null;
    x0 += c.minx; x1 += c.minx;
    const fw = x1 - x0 + 1;
    if (fw < 4 * band) return null;
    const f = { minx: x0, miny: y0, maxx: x1, maxy: y1 };
    const n = 24;
    const cover = (side) => {
      let hit = 0;
      for (let i = 0; i < n; i++) {
        const t = 0.1 + 0.8 * (i / (n - 1));
        let ok = false;
        for (let d = 0; d < band && !ok; d++) {
          let x, y;
          if (side === 0) { x = Math.floor(f.minx + t * fw); y = f.miny + d; }
          else if (side === 1) { x = Math.floor(f.minx + t * fw); y = f.maxy - d; }
          else if (side === 2) { y = Math.floor(f.miny + t * fh); x = f.minx + d; }
          else { y = Math.floor(f.miny + t * fh); x = f.maxx - d; }
          if (comps.labels[y * w + x] === id) ok = true;
        }
        if (ok) hit++;
      }
      return hit / n;
    };
    // 틀 밖으로 나온 부분이 크면(다른 도형에 붙은 경우) 상자로 보지 않음
    if (c.minx < x0 - 1.6 * ht0 || c.maxx > x1 + 1.6 * ht0 || c.miny < y0 - 1.6 * ht0 || c.maxy > y1 + 1.6 * ht0) return null;
    // 모서리가 각져 있어야 상자 (둥근 글자 '0' 등 제외)
    // 모서리에서 대각선 안쪽으로 조금만 들어가면 테두리에 닿아야 함 (살짝 둥근 모서리는 허용)
    const reach = band + 0.12 * Math.min(fw, fh);
    const corner = (cx, cy, sx, sy) => {
      for (let d = 0; d <= reach; d++) if (comps.labels[(cy + sy * d) * w + (cx + sx * d)] === id) return true;
      return false;
    };
    if (!(corner(f.minx, f.miny, 1, 1) && corner(f.maxx, f.miny, -1, 1) && corner(f.minx, f.maxy, 1, -1) && corner(f.maxx, f.maxy, -1, -1))) return null;
    return cover(0) >= 0.8 && cover(1) >= 0.8 && cover(2) >= 0.8 && cover(3) >= 0.8 ? f : null;
  };
  const ht0 = 0.6 * Tmax;
  const frames = new Map();
  const cand = [], boxes = [];
  for (let id = 0; id < comps.stats.length; id++) {
    const c = comps.stats[id];
    const cw = c.maxx - c.minx + 1, ch = c.maxy - c.miny + 1;
    // 상자 판정이 먼저: 글자가 안을 나눠도(구멍 보호 여부와 무관하게) 테두리는 지키고 글자만 뗀다
    if (Math.max(cw, ch) <= 2.5 * Tmax) {
      const f = frameOf(c, id);
      if (f) { frames.set(id, f); boxes.push(id); continue; }
    }
    if (protect[id]) continue;
    if (Math.max(cw, ch) > Tmax) continue;
    cand.push(id);
  }
  // 상자 틀 안에 갇힌 작은 덩어리(로고 글자 등)는 구멍이 있어도 글자로 본다
  for (let id = 0; id < comps.stats.length; id++) {
    if (cand.includes(id)) continue;
    const c = comps.stats[id];
    if (Math.max(c.maxx - c.minx, c.maxy - c.miny) > Tmax) continue;
    for (const [fid, f] of frames) {
      if (fid === id) continue;
      if (c.minx > f.minx && c.maxx < f.maxx && c.miny > f.miny && c.maxy < f.maxy) {
        cand.push(id);
        if (frames.has(id)) { frames.delete(id); boxes.splice(boxes.indexOf(id), 1); }
        break;
      }
    }
  }
  const heights = cand.map((id) => comps.stats[id].maxy - comps.stats[id].miny + 1).filter((v) => v >= 0.35 * Tmax);
  const ht = median(heights) || 0.6 * Tmax;

  const pixelsOf = new Map(cand.concat(boxes).map((id) => [id, []]));
  for (let i = 0; i < w * h; i++) { const id = comps.labels[i]; if (id >= 0 && pixelsOf.has(id)) pixelsOf.get(id).push(i); }
  // 상자 안 글자: 테두리 띠를 뺀 안쪽 조각 중 글자 크기인 것만 제거 (안쪽의 긴 선은 유지)
  const keep = new Uint8Array(w * h); // 상자 테두리 — 아래 2) 단계에서도 지우지 않음
  for (const id of boxes) {
    const c = frames.get(id);
    // 테두리 두께를 변마다 실측 (굵은 테두리의 안쪽 줄이 글자로 지워지지 않게)
    const bw = c.maxx - c.minx + 1, bh = c.maxy - c.miny + 1;
    const thick = (side) => {
      const v = [];
      for (let i = 1; i < 12; i++) {
        const t = 0.15 + 0.7 * (i / 12);
        let n = 0;
        for (let d = 0; d < 0.3 * Math.min(bw, bh); d++) {
          let x, y;
          if (side === 0) { x = Math.floor(c.minx + t * bw); y = c.miny + d; }
          else if (side === 1) { x = Math.floor(c.minx + t * bw); y = c.maxy - d; }
          else if (side === 2) { y = Math.floor(c.miny + t * bh); x = c.minx + d; }
          else { y = Math.floor(c.miny + t * bh); x = c.maxx - d; }
          const on = comps.labels[y * w + x] === id;
          if (on) n = d + 1; else if (n) break;
        }
        v.push(n);
      }
      return median(v) + 1;
    };
    const bt = Math.max(band, thick(0)), bb = Math.max(band, thick(1)), bl = Math.max(band, thick(2)), br = Math.max(band, thick(3));
    const inner = new Set(), outer = new Set();
    for (const p of pixelsOf.get(id)) {
      const x = p % w, y = (p - x) / w;
      if (x < c.minx || x > c.maxx || y < c.miny || y > c.maxy) outer.add(p);
      else if (x - c.minx >= bl && c.maxx - x >= br && y - c.miny >= bt && c.maxy - y >= bb) inner.add(p);
      else keep[p] = 1;
    }
    const iw = bw - bl - br;
    const seen = new Set();
    for (const s0 of [...inner, ...outer]) {
      if (seen.has(s0)) continue;
      const piece = [s0]; seen.add(s0);
      for (let qi = 0; qi < piece.length; qi++) {
        const p = piece[qi], x = p % w, y = (p - x) / w;
        for (const [dx, dy] of N8) {
          const q = (y + dy) * w + (x + dx);
          const set = inner.has(s0) ? inner : outer;
          if (set.has(q) && !seen.has(q)) { seen.add(q); piece.push(q); }
        }
      }
      let minx = w, maxx = -1, miny = h, maxy = -1;
      for (const p of piece) { const x = p % w, y = (p - x) / w; minx = Math.min(minx, x); maxx = Math.max(maxx, x); miny = Math.min(miny, y); maxy = Math.max(maxy, y); }
      const pw = maxx - minx + 1, ph = maxy - miny + 1;
      const lineLike = (pw >= 0.85 * iw && ph <= 2 * band) || (ph >= 0.85 * (bh - bt - bb) && pw <= 2 * band);
      if (lineLike || ph > 1.6 * ht || pw > 3.5 * ht) continue;
      for (const p of piece) { ink[p] = 0; removed[p] = 1; }
    }
  }

  // 상자(핀 사각형) 테두리는 원문자 고리가 아니다
  const boxSet = new Set(boxes);
  const balloons = [];
  for (const id of cand) {
    const c = comps.stats[id];
    const ch = c.maxy - c.miny + 1;
    const cx = (c.minx + c.maxx + 1) / 2, cy = (c.miny + c.maxy + 1) / 2;
    // 원문자 고리 탐색
    let ring = 0;
    if (ch >= 0.3 * ht) {
      for (let r = 0.55 * ch; r <= 1.7 * ch && !ring; r += 0.5) {
        // 원이면 모든 방향에 고르게 잉크가 있어야 함 (사각형 테두리는 4방향만 걸림)
        const N = 96, oct = new Uint8Array(8);
        let on = 0;
        for (let i = 0; i < N; i++) {
          const a = (i / N) * Math.PI * 2;
          for (let dr = -0.6 * sw; dr <= 0.6 * sw; dr += 0.5) {
            const px = Math.floor(cx + (r + dr) * Math.cos(a)), py = Math.floor(cy + (r + dr) * Math.sin(a));
            if (px < 0 || py < 0 || px >= w || py >= h) continue;
            const q = py * w + px;
            if (ink[q] && comps.labels[q] !== id && !boxSet.has(comps.labels[q])) { on++; oct[(i * 8 / N) | 0]++; break; }
          }
        }
        const full = [...oct].filter((c) => c >= 0.5 * (N / 8)).length;
        if (on / N >= 0.6 && full >= 6) ring = r;
      }
    }
    for (const p of pixelsOf.get(id)) { if (ink[p]) { ink[p] = 0; removed[p] = 1; } }
    if (ring) {
      const b = { cx, cy, r: ring + sw };
      balloons.push(b);
      eraseBalloon(ink, w, h, sw, b, eraseAt);
    }
  }
  if (heights.length < 2) return balloons;
  // 2) 선과 겹친 글자: 긴 수평/수직 선 픽셀을 빼고 남은 조각을 글자 크기로 판정
  const L = Math.max(1.12 * ht, 6 * sw);
  const R = runs(ink, w, h);
  const comps2 = label(ink, w, h, 1, 8);
  const holes2 = label(ink, w, h, 0, 4);
  const protect2 = new Uint8Array(comps2.stats.length);
  for (const hs of holes2.stats) {
    if (hs.touch) continue;
    const up = hs.p0 - w;
    const cid = up >= 0 ? comps2.labels[up] : -1;
    if (cid < 0) continue;
    const c = comps2.stats[cid];
    const hw = hs.maxx - hs.minx + 1, hh = hs.maxy - hs.miny + 1;
    if (hs.area / (hw * hh) >= 0.85 && hw >= 0.5 * (c.maxx - c.minx + 1) && hh >= 0.5 * (c.maxy - c.miny + 1) && Math.max(c.maxx - c.minx, c.maxy - c.miny) < L) protect2[cid] = 1;
  }
  const isLong = (p) => R.hr[p] >= L || R.vr[p] >= L;
  const resid = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) if (ink[i] && !keep[i] && !isLong(i) && !protect2[comps2.labels[i]]) resid[i] = 1;
  const grow = morph(resid, w, h, Math.max(1, Math.ceil(sw)), true);
  const cl = label(grow, w, h, 1, 8);
  const members = cl.stats.map(() => []);
  for (let i = 0; i < w * h; i++) if (resid[i]) members[cl.labels[i]].push(i);
  for (let id = 0; id < cl.stats.length; id++) {
    const px = members[id];
    if (!px.length) continue;
    let minx = w, miny = h, maxx = -1, maxy = -1;
    for (const p of px) { const x = p % w, y = (p - x) / w; if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y; }
    const bw = maxx - minx + 1, bh = maxy - miny + 1;
    if (bh < 0.6 * ht || bh > 1.45 * ht || bw > 3.5 * ht) continue;
    // 선의 끝에 붙은 조각(모따기·모서리)은 도형 → 제외. 선 중간을 지나가는 접촉만 허용
    let ok = true;
    const near = 2 * sw + 1;
    for (const p of px) {
      const x = p % w, y = (p - x) / w;
      for (const [dx, dy] of N8) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (!ink[q] || !isLong(q)) continue;
        let pass = false;
        if (R.hr[q] >= L && xx - R.hs[q] > near && R.he[q] - xx > near) pass = true;
        if (R.vr[q] >= L && yy - R.vs[q] > near && R.ve[q] - yy > near) pass = true;
        if (!pass) { ok = false; break; }
      }
      if (!ok) break;
    }
    if (!ok) continue;
    for (const p of px) { ink[p] = 0; removed[p] = 1; }
  }
  return balloons;
}

function traceLeader(ink, w, h, sw, sx, sy, dx0, dy0, eraseAt) {
  const at = (x, y) => {
    const ix = Math.floor(x), iy = Math.floor(y);
    return ix >= 0 && iy >= 0 && ix < w && iy < h && ink[iy * w + ix] === 1;
  };
  // PCA 로 방향 보정
  const L = Math.max(12 * sw, 20);
  let mx = 0, my = 0, n = 0;
  const pts = [];
  for (let y = Math.floor(sy - L); y <= sy + L; y++) {
    for (let x = Math.floor(sx - L); x <= sx + L; x++) {
      if (!at(x, y)) continue;
      const vx = x + 0.5 - sx, vy = y + 0.5 - sy;
      const along = vx * dx0 + vy * dy0, lat = Math.abs(-vx * dy0 + vy * dx0);
      if (along < 0 || along > L || lat > 2 * sw + 2) continue;
      pts.push([x + 0.5, y + 0.5]); mx += x + 0.5; my += y + 0.5; n++;
    }
  }
  let dx = dx0, dy = dy0;
  if (n > 5) {
    mx /= n; my /= n;
    let sxx = 0, syy = 0, sxy = 0;
    for (const [x, y] of pts) { sxx += (x - mx) ** 2; syy += (y - my) ** 2; sxy += (x - mx) * (y - my); }
    const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    let ex = Math.cos(th), ey = Math.sin(th);
    if (ex * dx0 + ey * dy0 < 0) { ex = -ex; ey = -ey; }
    dx = ex; dy = ey;
  }
  const px = -dy, py = dx;
  const leaderAng = Math.atan2(dy, dx);
  const protectLen = 4 * sw + 3;
  const dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];
  // 다른 방향으로 길게 이어진 선(지시선이 가로지르는 도형 선)은 보호
  const isProtected = (x, y) => {
    for (const [ux, uy] of dirs) {
      let ang = Math.abs(Math.atan2(uy, ux) - leaderAng) % Math.PI;
      if (ang > Math.PI / 2) ang = Math.PI - ang;
      if (ang < Math.PI / 6) continue;
      let run = 1;
      for (let t = 1; t < protectLen && at(x + ux * t, y + uy * t); t++) run++;
      for (let t = 1; t < protectLen && at(x - ux * t, y - uy * t); t++) run++;
      if (run >= protectLen) return true;
    }
    return false;
  };
  const maxLat = 5 * sw + 3;
  const maxGap = Math.max(4, 2.5 * sw);
  let gap = 0;
  // 시작점을 원 경계 쪽으로 조금 당겨 잔여 픽셀도 제거
  for (let t = -3; t < w + h; t += 0.5) {
    const cx = sx + dx * t, cy = sy + dy * t;
    if (cx < 0 || cy < 0 || cx >= w || cy >= h) break;
    let found = false;
    for (const side of [1, -1]) {
      for (let l = 0; l <= maxLat; l += 0.5) {
        const x = cx + px * l * side, y = cy + py * l * side;
        if (!at(x, y)) { if (l > sw + 1) break; else continue; }
        found = true;
        const ix = Math.floor(x), iy = Math.floor(y);
        if (!isProtected(ix, iy)) eraseAt(ix, iy);
      }
    }
    if (found) gap = 0; else if (t > 0 && ++gap > maxGap * 2) break;
  }
}

// 선 두께 추정 (견고): 중심선 위 거리변환값(×2)의 하위 분위 → "대표 가는 선" 두께
function distTransform(mask, w, h) {
  const INF = 1e9, d = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) d[i] = mask[i] ? INF : 0;
  const A = 1, B = Math.SQRT2;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x; if (!d[i]) continue;
    let v = d[i];
    v = Math.min(v, x > 0 ? d[i - 1] + A : A, y > 0 ? d[i - w] + A : A);
    v = Math.min(v, x > 0 && y > 0 ? d[i - w - 1] + B : B, x < w - 1 && y > 0 ? d[i - w + 1] + B : B);
    d[i] = v;
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x; if (!d[i]) continue;
    let v = d[i];
    v = Math.min(v, x < w - 1 ? d[i + 1] + A : A, y < h - 1 ? d[i + w] + A : A);
    v = Math.min(v, x < w - 1 && y < h - 1 ? d[i + w + 1] + B : B, x > 0 && y < h - 1 ? d[i + w - 1] + B : B);
    d[i] = v;
  }
  return d;
}
function strokeBySkeleton(mask, w, h, q = 0.3) {
  const sk = thin(mask, w, h);
  const dt = distTransform(mask, w, h);
  const v = [];
  for (let i = 0; i < w * h; i++) if (sk[i]) v.push(2 * dt[i] - 1);
  if (!v.length) return 1;
  v.sort((a, b) => a - b);
  return Math.max(1, v[Math.floor(v.length * q)]);
}

// ───────────────────────── 세선화 (Zhang-Suen) ─────────────────────────
function thin(mask, w, h) {
  const img = mask.slice();
  for (let x = 0; x < w; x++) { img[x] = 0; img[(h - 1) * w + x] = 0; }
  for (let y = 0; y < h; y++) { img[y * w] = 0; img[y * w + w - 1] = 0; }
  let cand = [];
  for (let i = 0; i < w * h; i++) if (img[i]) cand.push(i);
  let changed = true;
  const del = [];
  while (changed) {
    changed = false;
    for (let step = 0; step < 2; step++) {
      del.length = 0;
      for (const p of cand) {
        if (!img[p]) continue;
        const p2 = img[p - w], p3 = img[p - w + 1], p4 = img[p + 1], p5 = img[p + w + 1];
        const p6 = img[p + w], p7 = img[p + w - 1], p8 = img[p - 1], p9 = img[p - w - 1];
        const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
        if (B < 2 || B > 6) continue;
        const A = (!p2 && p3) + (!p3 && p4) + (!p4 && p5) + (!p5 && p6) + (!p6 && p7) + (!p7 && p8) + (!p8 && p9) + (!p9 && p2);
        if (A !== 1) continue;
        if (step === 0) { if (p2 * p4 * p6 || p4 * p6 * p8) continue; }
        else { if (p2 * p4 * p8 || p2 * p6 * p8) continue; }
        del.push(p);
      }
      if (del.length) changed = true;
      for (const p of del) img[p] = 0;
    }
    cand = cand.filter((p) => img[p]);
  }
  // 계단 모서리 제거 (8-연결 유지하며 4-연결 중복 픽셀 삭제)
  for (const p of cand) {
    if (!img[p]) continue;
    const n = img[p - w], s = img[p + w], e = img[p + 1], wv = img[p - 1];
    const ne = img[p - w + 1], nw = img[p - w - 1], se = img[p + w + 1], sw_ = img[p + w - 1];
    if ((n && e && !s && !wv && !sw_) || (n && wv && !s && !e && !se) || (s && e && !n && !wv && !nw) || (s && wv && !n && !e && !ne)) {
      img[p] = 0;
    }
  }
  return img;
}

// ───────────────────────── 스켈레톤 → 경로 ─────────────────────────
const N8 = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];

function tracePaths(sk, w, h) {
  const deg = new Uint8Array(w * h);
  const pix = [];
  for (let i = 0; i < w * h; i++) {
    if (!sk[i]) continue;
    pix.push(i);
    const x = i % w, y = (i - x) / w;
    let d = 0;
    for (const [dx, dy] of N8) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < w && yy < h && sk[yy * w + xx]) d++;
    }
    deg[i] = d;
  }
  const isNode = (i) => deg[i] !== 2;
  const visited = new Uint8Array(w * h);
  const usedEdge = new Set();
  const paths = [];
  const nbrs = (i) => {
    const x = i % w, y = (i - x) / w, out = [];
    for (const [dx, dy] of N8) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < w && yy < h && sk[yy * w + xx]) out.push(yy * w + xx);
    }
    return out;
  };
  const walk = (start, next) => {
    const path = [start];
    let prev = start, cur = next;
    while (true) {
      path.push(cur);
      if (isNode(cur)) break;
      visited[cur] = 1;
      const nb = nbrs(cur).filter((q) => q !== prev && !(visited[q] && !isNode(q)));
      if (!nb.length) break;
      // 4-이웃 우선
      nb.sort((a, b) => Math.abs((a % w) - (cur % w)) + Math.abs(Math.floor(a / w) - Math.floor(cur / w)) - (Math.abs((b % w) - (cur % w)) + Math.abs(Math.floor(b / w) - Math.floor(cur / w))));
      prev = cur; cur = nb[0];
      if (cur === start) { path.push(cur); break; }
    }
    return path;
  };
  for (const i of pix) {
    if (!isNode(i) || deg[i] === 0) continue;
    for (const q of nbrs(i)) {
      if (isNode(q)) {
        const key = Math.min(i, q) + ',' + Math.max(i, q);
        if (usedEdge.has(key)) continue;
        usedEdge.add(key);
        paths.push([i, q]);
        continue;
      }
      if (visited[q]) continue;
      paths.push(walk(i, q));
    }
  }
  // 고리(노드 없는 폐곡선)
  for (const i of pix) {
    if (visited[i] || isNode(i)) continue;
    visited[i] = 1;
    const nb = nbrs(i);
    const p = walk(i, nb[0]);
    p.closed = true;
    paths.push(p);
  }
  return paths.map((p) => {
    const pts = p.map((i) => { const x = i % w; return [x + 0.5, (i - x) / w + 0.5]; });
    pts.closed = !!p.closed || (p.length > 3 && p[0] === p[p.length - 1]);
    pts.d0 = deg[p[0]]; pts.d1 = deg[p[p.length - 1]];
    return pts;
  });
}

// ───────────────────────── 기하 유틸 ─────────────────────────
function rdp(pts, eps) {
  if (pts.length < 3) return pts.map((_, i) => i);
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) {
    const [a, b] = st.pop();
    const [ax, ay] = pts[a], [bx, by] = pts[b];
    const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1e-9;
    let md = -1, mi = -1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / L;
      if (d > md) { md = d; mi = i; }
    }
    if (md > eps) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
  }
  const idx = [];
  for (let i = 0; i < pts.length; i++) if (keep[i]) idx.push(i);
  return idx;
}

function fitCircle(pts) {
  // Kasa 최소제곱
  let mx = 0, my = 0;
  for (const [x, y] of pts) { mx += x; my += y; }
  mx /= pts.length; my /= pts.length;
  let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const [x, y] of pts) {
    const u = x - mx, v = y - my;
    suu += u * u; svv += v * v; suv += u * v;
    suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-9) return null;
  const b1 = 0.5 * (suuu + suvv), b2 = 0.5 * (svvv + svuu);
  const uc = (b1 * svv - b2 * suv) / det, vc = (suu * b2 - suv * b1) / det;
  const cx = uc + mx, cy = vc + my;
  const r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / pts.length);
  let maxErr = 0;
  for (const [x, y] of pts) maxErr = Math.max(maxErr, Math.abs(Math.hypot(x - cx, y - cy) - r));
  return { cx, cy, r, maxErr };
}

const ang = (x, y) => Math.atan2(y, x);
function normAng(a) { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; }

// 경로를 선/호로 변환
function vectorizePath(pts, o) {
  const out = { lines: [], arcs: [], circles: [] };
  const { k, sw } = o;
  const tol = o.tolerance * k;
  if (pts.length < 2) return out;
  // 폐곡선 원 판정
  if (pts.closed && pts.length > 12 && o.fitArcs) {
    const c = fitCircle(pts);
    if (c && c.maxErr <= Math.max(tol * 1.2, 1.5) && c.r > 2 * sw) { out.circles.push(c); return out; }
  }
  const fine = rdp(pts, Math.max(0.7, 0.45 * k));
  const shortLen = Math.max(5 * k, 2.5 * sw);
  // 짧은 세그먼트 연속 구간 찾기
  const segs = [];
  for (let i = 0; i < fine.length - 1; i++) {
    const a = pts[fine[i]], b = pts[fine[i + 1]];
    segs.push({ i0: fine[i], i1: fine[i + 1], len: Math.hypot(b[0] - a[0], b[1] - a[1]) });
  }
  const pieces = []; // {type:'poly'|'arc', i0, i1}
  let i = 0;
  while (i < segs.length) {
    if (o.fitArcs && segs[i].len < shortLen) {
      let j = i;
      while (j + 1 < segs.length && segs[j + 1].len < shortLen) j++;
      if (j > i) {
        const arc = tryArc(pts, segs[i].i0, segs[j].i1, tol, sw);
        if (arc) { pieces.push({ type: 'arc', i0: segs[i].i0, i1: segs[j].i1, arc }); i = j + 1; continue; }
      }
    }
    // 일반 구간: 다음 짧은 연속 구간 전까지 묶음
    let j = i;
    while (j + 1 < segs.length && !(o.fitArcs && segs[j + 1].len < shortLen && j + 2 < segs.length && segs[j + 2].len < shortLen)) j++;
    pieces.push({ type: 'poly', i0: segs[i].i0, i1: segs[j].i1 });
    i = j + 1;
  }
  for (const pc of pieces) {
    if (pc.type === 'arc') { out.arcs.push(pc.arc); continue; }
    const sub = pts.slice(pc.i0, pc.i1 + 1);
    const idx = rdp(sub, tol);
    for (let t = 0; t < idx.length - 1; t++) {
      const a = sub[idx[t]], b = sub[idx[t + 1]];
      out.lines.push({ x1: a[0], y1: a[1], x2: b[0], y2: b[1] });
    }
  }
  return out;
}

function tryArc(pts, i0, i1, tol, sw) {
  const sub = pts.slice(i0, i1 + 1);
  if (sub.length < 5) return null;
  const c = fitCircle(sub);
  if (!c || c.maxErr > Math.max(tol, 1.2) || c.r > 80 * sw || c.r < 1.5) return null;
  const a0 = ang(sub[0][0] - c.cx, sub[0][1] - c.cy);
  const am = ang(sub[sub.length >> 1][0] - c.cx, sub[sub.length >> 1][1] - c.cy);
  const a1 = ang(sub[sub.length - 1][0] - c.cx, sub[sub.length - 1][1] - c.cy);
  const sweep = normAng(am - a0) + normAng(a1 - am);
  if (Math.abs(sweep) < (20 * Math.PI) / 180) return null;
  return { cx: c.cx, cy: c.cy, r: c.r, a0, sweep, x1: sub[0][0], y1: sub[0][1], x2: sub[sub.length - 1][0], y2: sub[sub.length - 1][1] };
}

// ───────────────────────── 후처리 ─────────────────────────
function snapHV(lines, deg) {
  const lim = Math.tan((deg * Math.PI) / 180);
  for (const l of lines) {
    const dx = l.x2 - l.x1, dy = l.y2 - l.y1;
    if (Math.abs(dy) <= Math.abs(dx) * lim) { const y = (l.y1 + l.y2) / 2; l.y1 = l.y2 = y; l.o = 'h'; }
    else if (Math.abs(dx) <= Math.abs(dy) * lim) { const x = (l.x1 + l.x2) / 2; l.x1 = l.x2 = x; l.o = 'v'; }
    else l.o = 'd';
  }
}

// 겹치거나 거의 같은 위치의 수평/수직선을 1개로 병합
function mergeCollinear(lines, posTol, gapTol) {
  const res = lines.filter((l) => l.o === 'd');
  for (const o of ['h', 'v']) {
    const L = lines.filter((l) => l.o === o).map((l) => o === 'h'
      ? { p: l.y1, a: Math.min(l.x1, l.x2), b: Math.max(l.x1, l.x2), wgt: Math.abs(l.x2 - l.x1) }
      : { p: l.x1, a: Math.min(l.y1, l.y2), b: Math.max(l.y1, l.y2), wgt: Math.abs(l.y2 - l.y1) });
    let changed = true;
    while (changed) {
      changed = false;
      L.sort((m, n) => m.p - n.p || m.a - n.a);
      for (let i = 0; i < L.length && !changed; i++) {
        for (let j = i + 1; j < L.length; j++) {
          if (L[j].p - L[i].p > posTol) break;
          const A = L[i], B = L[j];
          if (B.a <= A.b + gapTol && A.a <= B.b + gapTol) {
            const wsum = A.wgt + B.wgt || 1;
            A.p = (A.p * A.wgt + B.p * B.wgt) / wsum;
            A.a = Math.min(A.a, B.a); A.b = Math.max(A.b, B.b); A.wgt = A.b - A.a;
            L.splice(j, 1); changed = true; break;
          }
        }
      }
    }
    for (const m of L) res.push(o === 'h' ? { x1: m.a, y1: m.p, x2: m.b, y2: m.p, o } : { x1: m.p, y1: m.a, x2: m.p, y2: m.b, o });
  }
  return res;
}

function segDist(px, py, l) {
  const dx = l.x2 - l.x1, dy = l.y2 - l.y1, L2 = dx * dx + dy * dy || 1e-9;
  let t = ((px - l.x1) * dx + (py - l.y1) * dy) / L2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (l.x1 + t * dx), py - (l.y1 + t * dy));
}
function lineIntersect(a, b) {
  const d1x = a.x2 - a.x1, d1y = a.y2 - a.y1, d2x = b.x2 - b.x1, d2y = b.y2 - b.y1;
  const den = d1x * d2y - d1y * d2x;
  if (Math.abs(den) < 1e-9 * (Math.hypot(d1x, d1y) * Math.hypot(d2x, d2y) + 1e-12)) return null;
  const t = ((b.x1 - a.x1) * d2y - (b.y1 - a.y1) * d2x) / den;
  return [a.x1 + t * d1x, a.y1 + t * d1y];
}

// 끝점 연결: 선 방향은 유지한 채 근처 선과의 교점 / 호 끝점까지 연장·트림
function connectEndpoints(lines, arcs, tol, ptol) {
  const arcEnds = [];
  for (const a of arcs) arcEnds.push([a.x1, a.y1], [a.x2, a.y2]);
  for (let pass = 0; pass < 2; pass++) {
    for (const l of lines) {
      const L = Math.hypot(l.x2 - l.x1, l.y2 - l.y1) || 1e-9;
      const ux = (l.x2 - l.x1) / L, uy = (l.y2 - l.y1) / L;
      for (const end of [1, 2]) {
        const px = end === 1 ? l.x1 : l.x2, py = end === 1 ? l.y1 : l.y2;
        const sgn = end === 1 ? -1 : 1; // 바깥 방향
        let best = null, cost = Infinity;
        for (const e of arcEnds) {
          const vx = e[0] - px, vy = e[1] - py;
          const along = vx * ux + vy * uy, perp = Math.abs(-vx * uy + vy * ux);
          if (perp > ptol || Math.abs(along) > tol) continue;
          if (along * sgn < -L * 0.5) continue;
          const c = Math.hypot(along, perp);
          if (c < cost) { cost = c; best = l.o === 'd' ? [e[0], e[1]] : [px + along * ux, py + along * uy]; }
        }
        for (const m of lines) {
          if (m === l) continue;
          const ip = lineIntersect(l, m);
          if (!ip) continue;
          const mv = Math.hypot(ip[0] - px, ip[1] - py);
          if (mv > tol || mv >= cost) continue;
          if (segDist(ip[0], ip[1], m) > ptol) continue;
          // 선을 절반 이상 잘라먹는 트림은 금지
          if (((ip[0] - px) * ux + (ip[1] - py) * uy) * sgn < -L * 0.5) continue;
          cost = mv; best = ip;
        }
        if (best) {
          if (end === 1) { l.x1 = best[0]; l.y1 = best[1]; } else { l.x2 = best[0]; l.y2 = best[1]; }
        }
      }
    }
  }
}

// ── 끊긴 틈 메우기 (가까운 틈부터) ──
//  모서리: 둘 다 모자란 두 선을 교점까지 늘임 / 선 끝 → 다른 선·사각형 변까지 늘임
//  일직선: 같은 줄의 두 끝을 이음 / 호 끝·그 밖: 가까운 끝(또는 선 위 가장 가까운 점)까지 짧은 연결선
function closeGaps(lines, arcs, rects, gap, c, okPath = () => true, sw = 2) {
  if (!(gap > 0)) return;
  const edges = [];
  for (const r of rects) edges.push(
    { x1: r.x0, y1: r.y0, x2: r.x1, y2: r.y0 }, { x1: r.x1, y1: r.y0, x2: r.x1, y2: r.y1 },
    { x1: r.x1, y1: r.y1, x2: r.x0, y2: r.y1 }, { x1: r.x0, y1: r.y1, x2: r.x0, y2: r.y0 });
  const nearArc = (a, p) => {
    const ang = Math.atan2(p[1] - a.cy, p[0] - a.cx);
    const T = 2 * Math.PI, nm = (v) => ((v % T) + T) % T;
    const off = a.sweep >= 0 ? nm(ang - a.a0) : nm(a.a0 - ang);
    if (off <= Math.abs(a.sweep)) return Math.abs(Math.hypot(p[0] - a.cx, p[1] - a.cy) - a.r);
    return Math.min(Math.hypot(a.x1 - p[0], a.y1 - p[1]), Math.hypot(a.x2 - p[0], a.y2 - p[1]));
  };
  // 끝점이 다른 개체에 닿아 있는지
  const touching = (p, self) => {
    for (const l of lines) if (l !== self && segDist(p[0], p[1], l) <= c) return true;
    for (const e of edges) if (segDist(p[0], p[1], e) <= c) return true;
    for (const a of arcs) if (a !== self && nearArc(a, p) <= c) return true;
    return false;
  };
  const ends = []; // {ent, k(1|2), arc}
  for (const l of lines) for (const k of [1, 2]) ends.push({ ent: l, k, arc: false });
  for (const a of arcs) for (const k of [1, 2]) ends.push({ ent: a, k, arc: true });
  const pt = (e) => (e.k === 1 ? [e.ent.x1, e.ent.y1] : [e.ent.x2, e.ent.y2]);
  const setPt = (e, p) => { if (e.k === 1) { e.ent.x1 = p[0]; e.ent.y1 = p[1]; } else { e.ent.x2 = p[0]; e.ent.y2 = p[1]; } };
  const dirOut = (e) => { // 선 끝의 바깥 방향 단위벡터
    const l = e.ent, L = Math.hypot(l.x2 - l.x1, l.y2 - l.y1) || 1e-9;
    const u = [(l.x2 - l.x1) / L, (l.y2 - l.y1) / L];
    return e.k === 2 ? u : [-u[0], -u[1]];
  };
  const free = ends.filter((e) => !touching(pt(e), e.ent));
  // 모서리·끝점 앵커: 사각형 꼭짓점 + 모든 선·호 끝점 (연장선이 살짝 비껴가도 꼭짓점에 붙도록)
  const anchors = [];
  for (const r of rects) for (const q of [[r.x0, r.y0], [r.x1, r.y0], [r.x1, r.y1], [r.x0, r.y1]]) anchors.push({ p: q, ent: r, end: null });
  for (const e of ends) anchors.push({ p: pt(e), ent: e.ent, end: e });
  const anchorsAll = anchors;
  const cands = [];
  const isFree = new Set(free);
  for (const e of free) {
    const p = pt(e);
    if (!e.arc) {
      const u = dirOut(e), Lself = Math.hypot(e.ent.x2 - e.ent.x1, e.ent.y2 - e.ent.y1);
      // 늘여서 다른 선/변에 닿기
      for (const m of lines.concat(edges)) {
        if (m === e.ent) continue;
        const ip = lineIntersect({ x1: p[0], y1: p[1], x2: p[0] + u[0], y2: p[1] + u[1] }, m);
        if (!ip) continue;
        const along = (ip[0] - p[0]) * u[0] + (ip[1] - p[1]) * u[1];
        if (along < -c || along > gap || along < -0.5 * Lself) continue;
        if (segDist(ip[0], ip[1], m) > c) continue;
        // 늘인 끝 바로 옆에 꼭짓점·끝점이 있으면 그 점에 붙임
        let near = null, nd = Infinity;
        for (const a of anchorsAll) {
          if (a.ent === e.ent) continue;
          const dd = Math.hypot(a.p[0] - ip[0], a.p[1] - ip[1]);
          // 사각형 꼭짓점은 넉넉히, 다른 선 끝점은 아주 가까울 때만
          if (dd <= (a.end ? 0.5 * c : Math.max(2 * c, 1.5 * sw)) && dd < nd) { nd = dd; near = a; }
        }
        if (near && nd > 1e-6) cands.push({ cost: Math.abs(along), act: 'snapA', e, a: near });
        else cands.push({ cost: Math.abs(along), act: 'ext', e, to: ip });
      }
    }
    for (const f of free) {
      if (f === e || f.ent === e.ent) continue;
      const q = pt(f), d = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (d > gap) continue;
      if (!e.arc && !f.arc) {
        const u = dirOut(e), v = dirOut(f);
        const cr = u[0] * v[1] - u[1] * v[0];
        if (Math.abs(cr) > Math.sin((20 * Math.PI) / 180)) {
          const P = lineIntersect(e.ent, f.ent);
          if (P) {
            const a1 = (P[0] - p[0]) * u[0] + (P[1] - p[1]) * u[1], a2 = (P[0] - q[0]) * v[0] + (P[1] - q[1]) * v[1];
            if (a1 >= -c && a2 >= -c && a1 <= gap && a2 <= gap) { cands.push({ cost: Math.max(a1, a2), act: 'corner', e, f, to: P }); continue; }
          }
        } else {
          // 같은 줄(평행, 거의 일치): 마주 보는 끝끼리
          const perp = Math.abs((q[0] - p[0]) * u[1] - (q[1] - p[1]) * u[0]);
          const ahead = (q[0] - p[0]) * u[0] + (q[1] - p[1]) * u[1];
          if (perp <= 2 * c && ahead > 0 && (u[0] * v[0] + u[1] * v[1]) < 0) { cands.push({ cost: d, act: 'meet', e, f }); continue; }
        }
      }
      cands.push({ cost: d * 1.5 + c, act: 'bridge', e, f });
    }
    for (const a of anchors) {
      if (a.ent === e.ent) continue;
      const d = Math.hypot(a.p[0] - p[0], a.p[1] - p[1]);
      if (d > gap || d < 1e-6) continue;
      if (!e.arc) {
        const u = dirOut(e);
        const along = (a.p[0] - p[0]) * u[0] + (a.p[1] - p[1]) * u[1];
        const perp = Math.abs((a.p[0] - p[0]) * u[1] - (a.p[1] - p[1]) * u[0]);
        if (along >= -c && perp <= (a.end ? 0.5 * c : Math.max(2 * c, 1.5 * sw))) { cands.push({ cost: d, act: 'snapA', e, a }); continue; }
      }
      // 이미 이어진 끝점으로의 연결선은 아주 짧을 때만 (걸쇠 등 굵은 모양 안에서 사선이 생기는 것 방지)
      if (a.end && d > 4 * sw + 2 * c) continue;
      cands.push({ cost: d * 1.5 + c, act: 'bridgeA', e, a });
    }
    if (e.arc) {
      // 호 끝 → 가까운 선 위의 점
      for (const m of lines.concat(edges)) {
        if (segDist(p[0], p[1], m) > gap) continue;
        const dx = m.x2 - m.x1, dy = m.y2 - m.y1, L2 = dx * dx + dy * dy || 1e-9;
        const t = Math.max(0, Math.min(1, ((p[0] - m.x1) * dx + (p[1] - m.y1) * dy) / L2));
        const to = [m.x1 + t * dx, m.y1 + t * dy];
        cands.push({ cost: Math.hypot(to[0] - p[0], to[1] - p[1]) * 1.5 + c, act: 'bridgePt', e, to });
      }
    }
  }
  cands.sort((a, b) => a.cost - b.cost);
  const done = new Set();
  const add = [];
  for (const k of cands) {
    if (done.has(k.e) || (k.f && done.has(k.f))) continue;
    // 앞선 처리로 이미 다른 개체에 닿았으면 건너뜀
    if (touching(pt(k.e), k.e.ent)) { done.add(k.e); continue; }
    const p0 = pt(k.e);
    // 연결선이 기존 선과 겹치면(중복) 건너뜀
    const tgt = k.a ? k.a.p : k.f ? pt(k.f) : k.to;
    if ((k.act === 'bridge' || k.act === 'bridgeA' || k.act === 'bridgePt') && tgt) {
      const mid = [(p0[0] + tgt[0]) / 2, (p0[1] + tgt[1]) / 2];
      if (lines.concat(add).some((l) => segDist(mid[0], mid[1], l) <= c)) continue;
    }
    if (k.to && !okPath(p0, k.to)) continue;
    if (k.act === 'corner' && !okPath(pt(k.f), k.to)) continue;
    if ((k.act === 'bridge' || k.act === 'meet') && !okPath(p0, pt(k.f))) continue;
    if (k.a && (!okPath(p0, k.a.p) || (k.a.end && done.has(k.a.end)))) continue;
    if (k.act === 'ext') { setPt(k.e, k.to); done.add(k.e); }
    else if (k.act === 'corner') { setPt(k.e, k.to); setPt(k.f, k.to); done.add(k.e); done.add(k.f); }
    else if (k.act === 'meet') {
      // 두 끝을 가운데에서 만나게 (선 방향 유지: 각자 축 위로 투영)
      const p = pt(k.e), q = pt(k.f), mid = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
      const proj = (e) => { const l = e.ent, dx = l.x2 - l.x1, dy = l.y2 - l.y1, L2 = dx * dx + dy * dy || 1e-9; const t = ((mid[0] - l.x1) * dx + (mid[1] - l.y1) * dy) / L2; return [l.x1 + t * dx, l.y1 + t * dy]; };
      const a = proj(k.e), b = proj(k.f);
      setPt(k.e, a); setPt(k.f, b);
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) > 0.3) add.push({ x1: a[0], y1: a[1], x2: b[0], y2: b[1], o: 'd' });
      done.add(k.e); done.add(k.f);
    } else if (k.act === 'bridge') {
      const p = pt(k.e), q = pt(k.f);
      add.push({ x1: p[0], y1: p[1], x2: q[0], y2: q[1], o: 'd' });
      done.add(k.e); done.add(k.f);
    } else if (k.act === 'snapA') {
      // 선 끝을 꼭짓점에: 수평/수직선은 축을 꼭짓점 좌표로 맞춰 직각 유지
      const l = k.e.ent, q = k.a.p;
      if (l.o === 'h') { l.y1 = l.y2 = q[1]; }
      else if (l.o === 'v') { l.x1 = l.x2 = q[0]; }
      setPt(k.e, q);
      done.add(k.e); if (k.a.end) done.add(k.a.end);
    } else if (k.act === 'bridgeA') {
      const p = pt(k.e);
      add.push({ x1: p[0], y1: p[1], x2: k.a.p[0], y2: k.a.p[1], o: 'd' });
      done.add(k.e); if (k.a.end) done.add(k.a.end);
    } else if (k.act === 'bridgePt') {
      const p = pt(k.e);
      add.push({ x1: p[0], y1: p[1], x2: k.to[0], y2: k.to[1], o: 'd' });
      done.add(k.e);
    }
  }
  // 아주 짧은 연결선은 수평/수직 판정만 다시
  for (const l of add) {
    if (Math.abs(l.y2 - l.y1) < 0.05) l.o = 'h'; else if (Math.abs(l.x2 - l.x1) < 0.05) l.o = 'v';
    lines.push(l);
  }
}

// 닫힌 사각형을 이루는 수평 2개 + 수직 2개 선 → 사각형 1개
function linesToRects(lines, tol) {
  const H = lines.filter((l) => l.o === 'h'), V = lines.filter((l) => l.o === 'v');
  const span = (l, o) => o === 'h' ? [Math.min(l.x1, l.x2), Math.max(l.x1, l.x2)] : [Math.min(l.y1, l.y2), Math.max(l.y1, l.y2)];
  const used = new Set(), rects = [];
  for (let i = 0; i < H.length; i++) {
    if (used.has(H[i])) continue;
    const [a0, a1] = span(H[i], 'h');
    for (let j = 0; j < H.length; j++) {
      if (i === j || used.has(H[j]) || used.has(H[i])) continue;
      const top = H[i], bot = H[j];
      if (bot.y1 <= top.y1 + 2 * tol) continue;
      const [b0, b1] = span(bot, 'h');
      if (Math.abs(a0 - b0) > tol || Math.abs(a1 - b1) > tol) continue;
      const x0 = (a0 + b0) / 2, x1 = (a1 + b1) / 2, y0 = top.y1, y1 = bot.y1;
      const side = (x) => V.find((v) => !used.has(v) && Math.abs(v.x1 - x) <= tol && Math.abs(span(v, 'v')[0] - y0) <= tol && Math.abs(span(v, 'v')[1] - y1) <= tol);
      const L = side(x0), R = side(x1);
      if (!L || !R || L === R) continue;
      used.add(top); used.add(bot); used.add(L); used.add(R);
      rects.push({ x0: (x0 + L.x1) / 2, y0, x1: (x1 + R.x1) / 2, y1, w: x1 - x0, h: y1 - y0 });
    }
  }
  return { rects, lines: lines.filter((l) => !used.has(l)) };
}

// ───────────────────────── 사각형 검출 ─────────────────────────
// 구멍 경계에서 바깥으로 잉크 두께 측정 (병합 전 마스크 기준, 변별 중앙값)
function wallThickness(raw, w, h, s, side, sw) {
  const vals = [];
  const bw = s.maxx - s.minx + 1, bh = s.maxy - s.miny + 1;
  const n = 15;
  for (let i = 1; i < n; i++) {
    let x, y, dx = 0, dy = 0;
    if (side === 'L') { x = s.minx - 1; y = Math.floor(s.miny + (i / n) * bh); dx = -1; }
    if (side === 'R') { x = s.maxx + 1; y = Math.floor(s.miny + (i / n) * bh); dx = 1; }
    if (side === 'T') { y = s.miny - 1; x = Math.floor(s.minx + (i / n) * bw); dy = -1; }
    if (side === 'B') { y = s.maxy + 1; x = Math.floor(s.minx + (i / n) * bw); dy = 1; }
    // 병합으로 메워진 1~2px 틈을 건너 실제 잉크 시작점 찾기
    let skip = 0;
    while (skip < 1 && x >= 0 && y >= 0 && x < w && y < h && !raw[y * w + x]) { x += dx; y += dy; skip++; }
    let t = 0;
    while (x >= 0 && y >= 0 && x < w && y < h && raw[y * w + x] && t < 12 * sw) { x += dx; y += dy; t++; }
    if (t) vals.push(skip + t);
  }
  if (!vals.length) return sw;
  vals.sort((a, b) => a - b);
  return vals[vals.length >> 1];
}

function detectRects(mask, raw, w, h, sw) {
  const holes = label(mask, w, h, 0, 4);
  const rects = [];
  for (let id = 0; id < holes.stats.length; id++) {
    const s = holes.stats[id];
    if (s.touch) continue;
    const bw = s.maxx - s.minx + 1, bh = s.maxy - s.miny + 1;
    if (bw < 4 * sw || bh < 4 * sw || bw > 0.95 * w || bh > 0.95 * h) continue;
    if (Math.max(bw, bh) / Math.min(bw, bh) > 6) continue; // 이중선 사이의 가늘고 긴 띠는 사각형이 아님
    if (s.area / (bw * bh) < 0.92) continue;
    let tL = wallThickness(mask, w, h, s, 'L', sw), tR = wallThickness(mask, w, h, s, 'R', sw);
    let tT = wallThickness(mask, w, h, s, 'T', sw), tB = wallThickness(mask, w, h, s, 'B', sw);
    // 이웃 벽과 붙어 두꺼워진 변은 가장 얇은 변 두께로 대체
    const tm = Math.min(tL, tR, tT, tB);
    if (tL > 1.4 * tm) tL = tm; if (tR > 1.4 * tm) tR = tm;
    if (tT > 1.4 * tm) tT = tm; if (tB > 1.4 * tm) tB = tm;
    const x0 = s.minx - tL / 2, x1 = s.maxx + 1 + tR / 2, y0 = s.miny - tT / 2, y1 = s.maxy + 1 + tB / 2;
    // 테두리가 실제로 잉크인지 확인
    let on = 0, tot = 0;
    const chk = (x, y) => { tot++; const ix = Math.floor(x), iy = Math.floor(y); if (ix >= 0 && iy >= 0 && ix < w && iy < h && mask[iy * w + ix]) on++; };
    for (let x = x0; x <= x1; x += 1) { chk(x, y0); chk(x, y1 - 0.01); }
    for (let y = y0; y <= y1; y += 1) { chk(x0, y); chk(x1 - 0.01, y); }
    if (on / tot < 0.9) continue;
    rects.push({ x0, y0, x1, y1, w: x1 - x0, h: y1 - y0, band: Math.max(tL, tR, tT, tB) / 2 + 2 });
  }
  // 비슷한 크기 2개 이상이면 핀(PINS) 레이어
  for (const r of rects) {
    r.pin = rects.some((q) => q !== r && Math.abs(q.w - r.w) < 0.15 * r.w && Math.abs(q.h - r.h) < 0.15 * r.h);
  }
  return rects;
}

function eraseRects(mask, w, h, rects, sw) {
  for (const r of rects) {
    const band = Math.max(r.band, sw / 2 + 2);
    for (let y = Math.floor(r.y0 - band); y <= Math.ceil(r.y1 + band); y++) {
      for (let x = Math.floor(r.x0 - band); x <= Math.ceil(r.x1 + band); x++) {
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const cx = x + 0.5, cy = y + 0.5;
        const inX = cx >= r.x0 - band && cx <= r.x1 + band, inY = cy >= r.y0 - band && cy <= r.y1 + band;
        if (!inX || !inY) continue;
        const nearV = Math.abs(cx - r.x0) <= band || Math.abs(cx - r.x1) <= band;
        const nearH = Math.abs(cy - r.y0) <= band || Math.abs(cy - r.y1) <= band;
        if (nearV || nearH) mask[y * w + x] = 0;
      }
    }
  }
}

// 사각형 변과 겹치는 선 제거
function dropOnRects(lines, rects, tol) {
  return lines.filter((l) => {
    for (const r of rects) {
      const edges = [
        { x1: r.x0, y1: r.y0, x2: r.x1, y2: r.y0 }, { x1: r.x1, y1: r.y0, x2: r.x1, y2: r.y1 },
        { x1: r.x1, y1: r.y1, x2: r.x0, y2: r.y1 }, { x1: r.x0, y1: r.y1, x2: r.x0, y2: r.y0 },
      ];
      for (const e of edges) {
        if (segDist(l.x1, l.y1, e) <= tol && segDist(l.x2, l.y2, e) <= tol) return false;
      }
    }
    return true;
  });
}

// ───────────────────────── 메인 ─────────────────────────
export function convert(img, k, opts = {}) {
  const o = { ...DEFAULTS, ...opts, k };
  const { width: w, height: h, data } = img;
  const t0 = Date.now();
  const gray = toGray(data, w * h);
  // 자동: Otsu
  const ot = otsu(gray);
  const thr = o.threshold > 0 ? o.threshold : ot;
  let ink = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) ink[i] = gray[i] <= thr ? 1 : 0;

  const sw0 = strokeBySkeleton(ink, w, h);
  const removed = new Uint8Array(w * h);
  let balloons = [];
  if (o.removeAnnotations) balloons = removeAnnotations(ink, w, h, sw0, removed);
  if (o.removeText) balloons.push(...removeText(ink, w, h, sw0, removed, o, k));
  const afterText = o.debug ? ink.slice() : null;

  // 작은 잡티 제거
  const comps = label(ink, w, h, 1, 8);
  const minArea = Math.max(4, sw0 * sw0 * 2);
  for (let i = 0; i < w * h; i++) {
    const id = comps.labels[i];
    if (id >= 0 && comps.stats[id].area < minArea) { ink[i] = 0; removed[i] = 1; }
  }

  // 겹친/근접 선 병합 (closing)
  const raw = ink.slice();
  const g = Math.round(o.mergeGap * k);
  if (g > 0) ink = morph(morph(ink, w, h, g, true), w, h, g, false);
  const inkRef = ink.slice(); // 틈 메우기 검증용 (사각형 띠를 지우기 전 잉크)
  const sw = strokeBySkeleton(ink, w, h);

  let rects = [];
  if (o.detectRects) {
    rects = detectRects(ink, raw, w, h, sw);
    eraseRects(ink, w, h, rects, sw);
  }

  const sk = thin(ink, w, h);
  const debug = o.debug ? { ink: ink.slice(), sk, afterText } : null;
  // 짧은 잔가지(한쪽 끝이 자유단, 다른 쪽이 분기점) 제거
  const spur = Math.max(3 * sw, 3 * k);
  const paths = tracePaths(sk, w, h).filter((p) => {
    if (p.closed) return true;
    const free = (p.d0 <= 1) !== (p.d1 <= 1);
    return !(free && p.length < spur);
  });
  let lines = [], arcs = [], circles = [];
  for (const p of paths) {
    const r = vectorizePath(p, { ...o, sw });
    lines.push(...r.lines); arcs.push(...r.arcs); circles.push(...r.circles);
  }
  const minLen = Math.max(1.5 * k, 0.8 * sw);
  lines = lines.filter((l) => Math.hypot(l.x2 - l.x1, l.y2 - l.y1) >= minLen);
  snapHV(lines, o.straighten ? Math.max(o.snapAngle, 6) : o.snapAngle);
  if (o.straighten) alignHV(lines, Math.max(sw * 0.9, 1.2 * k));
  // 큰 틈은 뒤의 closeGaps(잉크 검증)가 메우므로 여기서는 작은 허용치만
  const join = Math.min(Math.max(sw + 1, (o.joinGap || 0) * k), 3 * sw + 2 * k);
  lines = mergeCollinear(lines, Math.max(sw * 0.6, 1.2 * k), join);
  lines = dropOnRects(lines, rects, sw * 0.75 + 1);
  connectEndpoints(lines, arcs, Math.max(sw * 1.5 + 2 * k, join), sw * 0.6 + k);
  // 분기점 주변에 남는 짧은 사선 조각 제거
  const minDiag = 3 * sw + 2 * k;
  lines = lines.filter((l) => {
    const len = Math.hypot(l.x2 - l.x1, l.y2 - l.y1);
    return len >= minLen * 0.5 && !(l.o === 'd' && len < minDiag);
  });
  snapHV(lines, 0.5);
  {
    const r2 = linesToRects(lines, sw + 1.5 * k);
    lines = r2.lines;
    rects.push(...r2.rects);
    for (const r of rects) r.pin = rects.some((q) => q !== r && Math.abs(q.w - r.w) < 0.15 * r.w && Math.abs(q.h - r.h) < 0.15 * r.h);
  }
  // 끊긴 틈 메우기 (모서리·선→변·호 끝 포함)
  {
    // 짧은 틈은 그대로, 긴 틈은 원본 잉크 위를 지나는 경우만 메움 (빈 공간을 가로지르는 엉뚱한 연결 방지)
    const R = Math.max(1, Math.ceil(sw));
    const inkNear = (x, y) => {
      const ix = Math.round(x), iy = Math.round(y);
      for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
        const xx = ix + dx, yy = iy + dy;
        if (xx >= 0 && yy >= 0 && xx < w && yy < h && inkRef[yy * w + xx]) return true;
      }
      return false;
    };
    const shortGap = 3 * sw + 2 * k;
    const okPath = (a, b) => {
      const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (d <= shortGap) return true;
      const n = Math.ceil(d);
      let on = 0;
      for (let i = 0; i <= n; i++) if (inkNear(a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n)) on++;
      return on / (n + 1) >= 0.75;
    };
    closeGaps(lines, arcs, rects, (o.joinGap || 0) * k, Math.max(0.8 * k, 0.6 * sw), okPath, sw);
  }

  // 원본 좌표계로 축소
  const S = 1 / k;
  const sc = (v) => v * S;
  const result = {
    width: w * S, height: h * S,
    lines: lines.map((l) => ({ x1: sc(l.x1), y1: sc(l.y1), x2: sc(l.x2), y2: sc(l.y2), layer: 'OUTLINE' })),
    arcs: arcs.map((a) => ({ cx: sc(a.cx), cy: sc(a.cy), r: sc(a.r), a0: a.a0, sweep: a.sweep, layer: 'OUTLINE' })),
    circles: circles.map((c) => ({ cx: sc(c.cx), cy: sc(c.cy), r: sc(c.r), layer: 'OUTLINE' })),
    rects: rects.map((r) => ({ x0: sc(r.x0), y0: sc(r.y0), x1: sc(r.x1), y1: sc(r.y1), pin: !!r.pin, layer: 'OUTLINE' })),
    balloons: balloons.map((b) => ({ cx: sc(b.cx), cy: sc(b.cy), r: sc(b.r) })),
    removed, maskW: w, maskH: h, debug,
    info: { threshold: thr, stroke: sw / k, k, ms: Date.now() - t0 },
  };
  return result;
}

