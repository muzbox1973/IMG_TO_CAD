// 변환 결과 → DXF (R12 ASCII, 대부분의 CAD에서 열림)
// 이미지 좌표(y 아래)를 CAD 좌표(y 위)로 뒤집고 scale(단위/px)을 곱한다.

// 모든 도형은 한 레이어, 한 색상
const LAYERS = [{ name: 'OUTLINE', color: 7 }];

const deg = (r) => (r * 180) / Math.PI;
const f = (v) => (Math.abs(v) < 1e-9 ? 0 : +v.toFixed(6));

export function toDXF(res, scale = 1) {
  const H = res.height;
  const X = (x) => f(x * scale);
  const Y = (y) => f((H - y) * scale);
  const o = [];
  const p = (code, val) => o.push(String(code), String(val));

  p(0, 'SECTION'); p(2, 'HEADER');
  p(9, '$ACADVER'); p(1, 'AC1009');
  p(9, '$INSUNITS'); p(70, 4);
  p(0, 'ENDSEC');

  p(0, 'SECTION'); p(2, 'TABLES');
  p(0, 'TABLE'); p(2, 'LAYER'); p(70, LAYERS.length);
  for (const l of LAYERS) { p(0, 'LAYER'); p(2, l.name); p(70, 0); p(62, l.color); p(6, 'CONTINUOUS'); }
  p(0, 'ENDTAB');
  p(0, 'ENDSEC');

  p(0, 'SECTION'); p(2, 'ENTITIES');
  for (const l of res.lines) {
    p(0, 'LINE'); p(8, 'OUTLINE'); p(62, 256);
    p(10, X(l.x1)); p(20, Y(l.y1)); p(30, 0);
    p(11, X(l.x2)); p(21, Y(l.y2)); p(31, 0);
  }
  for (const a of res.arcs) {
    // 이미지 각도 → CAD 각도: 부호 반전
    const s = -a.a0, sweep = -a.sweep;
    let start, end;
    if (sweep > 0) { start = s; end = s + sweep; } else { start = s + sweep; end = s; }
    p(0, 'ARC'); p(8, 'OUTLINE'); p(62, 256);
    p(10, X(a.cx)); p(20, Y(a.cy)); p(30, 0); p(40, f(a.r * scale));
    p(50, f(((deg(start) % 360) + 360) % 360)); p(51, f(((deg(end) % 360) + 360) % 360));
  }
  for (const c of res.circles) {
    p(0, 'CIRCLE'); p(8, 'OUTLINE'); p(62, 256);
    p(10, X(c.cx)); p(20, Y(c.cy)); p(30, 0); p(40, f(c.r * scale));
  }
  for (const r of res.rects) {
    p(0, 'POLYLINE'); p(8, 'OUTLINE'); p(62, 256); p(66, 1); p(10, 0); p(20, 0); p(30, 0); p(70, 1);
    for (const [x, y] of [[r.x0, r.y0], [r.x1, r.y0], [r.x1, r.y1], [r.x0, r.y1]]) {
      p(0, 'VERTEX'); p(8, 'OUTLINE'); p(10, X(x)); p(20, Y(y)); p(30, 0);
    }
    p(0, 'SEQEND'); p(8, 'OUTLINE');
  }
  p(0, 'ENDSEC');
  p(0, 'EOF');
  return o.join('\r\n') + '\r\n';
}
