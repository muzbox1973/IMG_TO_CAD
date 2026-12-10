import { readFileSync, writeFileSync } from 'fs';
import { convert } from '../src/engine.js';
const meta = JSON.parse(readFileSync(process.argv[2] + '.json', 'utf8'));
const data = new Uint8ClampedArray(readFileSync(process.argv[2]));
const r = convert({ width: meta.w, height: meta.h, data }, meta.k, { debug: true });
const out = new Uint8Array(meta.w * meta.h);
for (let i = 0; i < out.length; i++) out[i] = r.debug.sk[i] ? 2 : r.debug.ink[i] ? 1 : 0;
writeFileSync(process.argv[3], out);
