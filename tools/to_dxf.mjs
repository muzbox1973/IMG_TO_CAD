import { readFileSync, writeFileSync } from 'fs';
import { convert } from '../src/engine.js';
import { toDXF } from '../src/dxf.js';
const meta = JSON.parse(readFileSync(process.argv[2] + '.json', 'utf8'));
const r = convert({ width: meta.w, height: meta.h, data: new Uint8ClampedArray(readFileSync(process.argv[2])) }, meta.k, {});
writeFileSync(process.argv[3], toDXF(r, 0.1));
