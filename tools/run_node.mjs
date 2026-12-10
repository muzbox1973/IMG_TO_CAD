// usage: node tools/run_node.mjs in.raw.json out.json [optsJSON]
import { readFileSync, writeFileSync } from 'fs';
import { convert } from '../src/engine.js';
const meta = JSON.parse(readFileSync(process.argv[2] + '.json', 'utf8'));
const data = new Uint8ClampedArray(readFileSync(process.argv[2]));
const opts = process.argv[4] ? JSON.parse(process.argv[4]) : {};
const r = convert({ width: meta.w, height: meta.h, data }, meta.k, opts);
delete r.removed;
writeFileSync(process.argv[3], JSON.stringify(r));
console.log(JSON.stringify(r.info), 'lines', r.lines.length, 'arcs', r.arcs.length, 'rects', r.rects.length, 'circles', r.circles.length);
