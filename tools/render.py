"""usage: python tools/render.py prep img.png out.raw | python tools/render.py draw img.png res.json out.png scale"""
import sys, json, math
import cv2, numpy as np
mode = sys.argv[1]
im = cv2.imdecode(np.fromfile(sys.argv[2], np.uint8), cv2.IMREAD_COLOR)
H, W = im.shape[:2]
if mode == 'prep':
    k = max(1, min(4, 1800 / max(W, H)))
    w, h = round(W * k), round(H * k)
    big = cv2.resize(im, (w, h), interpolation=cv2.INTER_CUBIC)
    rgba = cv2.cvtColor(big, cv2.COLOR_BGR2RGBA)
    rgba.tofile(sys.argv[3])
    json.dump({'w': w, 'h': h, 'k': w / W}, open(sys.argv[3] + '.json', 'w'))
else:
    r = json.load(open(sys.argv[3]))
    S = float(sys.argv[5])
    base = cv2.resize(im, (round(W * S), round(H * S)), interpolation=cv2.INTER_NEAREST)
    out = cv2.addWeighted(base, 0.3, np.full_like(base, 255), 0.7, 0)
    P = lambda x, y: (int(round(x * S * 16)), int(round(y * S * 16)))
    for l in r['lines']:
        cv2.line(out, P(l['x1'], l['y1']), P(l['x2'], l['y2']), (0, 0, 220), 1, cv2.LINE_AA, 4)
    for q in r['rects']:
        cv2.rectangle(out, P(q['x0'], q['y0']), P(q['x1'], q['y1']), (0, 160, 0), 1, cv2.LINE_AA, 4)
    for a in r['arcs']:
        pts = [P(a['cx'] + a['r'] * math.cos(a['a0'] + a['sweep'] * t / 20), a['cy'] + a['r'] * math.sin(a['a0'] + a['sweep'] * t / 20)) for t in range(21)]
        cv2.polylines(out, [np.array(pts, np.int32)], False, (220, 100, 0), 1, cv2.LINE_AA, 4)
    for c in r['circles']:
        cv2.circle(out, P(c['cx'], c['cy']), int(c['r'] * S * 16), (220, 0, 220), 1, cv2.LINE_AA, 4)
    for l in r['lines']:
        for x, y in ((l['x1'], l['y1']), (l['x2'], l['y2'])):
            cv2.circle(out, P(x, y), 2 * 16, (0, 140, 255), -1, cv2.LINE_AA, 4)
    cv2.imencode('.png', out)[1].tofile(sys.argv[4])
