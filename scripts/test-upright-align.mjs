/**
 * Auto-align of scans that share only a part of a place
 * (src/align/upright-align.ts and the cascade in src/align/global-align.ts)
 * on a constructed flat with known truth:
 *
 *   node scripts/test-upright-align.mjs        (NOTES=1 prints what the search decided)
 *
 * The flat has four rooms off a hall. Scan A holds two rooms and the hall,
 * scan B the hall and the other two rooms: they share the hall, about a
 * fifth of each. B is turned any way round (it does not even stand upright)
 * and moved away. Expected: the vertical of both scans is found, B comes
 * back to within 5 cm, and the search says it is sure. A flat with another
 * layout must not be taken for the same place.
 *
 * The walls are 14 cm thick and each scan sees the wall between its rooms and
 * the other's from its own side only: a pose 14 cm off, with those two faces
 * on each other, must lose against the true one.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import ts from 'typescript';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'node_modules', '.cache', 'upright-test');
for (const name of ['align/global-align', 'align/upright-align', 'align/icp', 'align/point-align']) {
    const code = readFileSync(join(root, 'src', `${name}.ts`), 'utf8');
    let js = ts.transpileModule(code, {
        compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: false }
    }).outputText;
    js = js.replace(/from '(\.\.?\/[^']+)'/g, 'from \'$1.mjs\'');
    const file = join(out, `${name}.mjs`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, js);
}
const { autoAlign } = await import(pathToFileURL(join(out, 'align', 'global-align.mjs')).href);
const { uprightAlign, verticalOf } = await import(pathToFileURL(join(out, 'align', 'upright-align.mjs')).href);

let seed = 11;
const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
};

// ---------------------------------------------------------------- the flat

const STEP = 0.05;
const HEIGHT = 2.5;

// surfaces as point lists, tagged by the part of the flat they belong to
const flat = (layout) => {
    const parts = new Map();
    const put = (part, x, y, z) => {
        if (!parts.has(part)) parts.set(part, []);
        // 4 mm of scan noise
        parts.get(part).push(x + (rand() - 0.5) * 0.008, y + (rand() - 0.5) * 0.008, z + (rand() - 0.5) * 0.008);
    };
    // floor and ceiling of a rectangle
    const slab = (part, x0, y0, x1, y1) => {
        for (let x = x0; x < x1; x += STEP) {
            for (let y = y0; y < y1; y += STEP) {
                put(part, x + rand() * STEP, y + rand() * STEP, 0);
                if (rand() < 0.6) put(part, x + rand() * STEP, y + rand() * STEP, HEIGHT);
            }
        }
    };
    // wall from a to b, with an optional door (from..to along the wall)
    const wall = (part, ax, ay, bx, by, door = null) => {
        const len = Math.hypot(bx - ax, by - ay);
        for (let t = 0; t < len; t += STEP) {
            for (let z = 0; z < HEIGHT; z += STEP) {
                if (door && t > door[0] && t < door[1] && z < 2) continue;
                const u = (t + rand() * STEP) / len;
                put(part, ax + (bx - ax) * u, ay + (by - ay) * u, z + rand() * STEP);
            }
        }
    };
    // a box standing on the floor
    const box = (part, x0, y0, x1, y1, h) => {
        wall(part, x0, y0, x1, y0); wall(part, x1, y0, x1, y1); wall(part, x1, y1, x0, y1); wall(part, x0, y1, x0, y0);
        const list = parts.get(part);
        // cut the box walls down to its height, add its top
        for (let i = list.length - 3; i >= 0; i -= 3) {
            const x = list[i], y = list[i + 1];
            if (list[i + 2] > h && x > x0 - 0.02 && x < x1 + 0.02 && y > y0 - 0.02 && y < y1 + 0.02) list.splice(i, 3);
        }
        for (let x = x0; x < x1; x += STEP) for (let y = y0; y < y1; y += STEP) put(part, x + rand() * STEP, y + rand() * STEP, h);
    };
    layout({ slab, wall, box });
    return parts;
};

// hall along x (0..12, y 3.4..4.8), rooms of different size on both sides.
// Walls are 14 cm thick: each room shows its own face of a wall, and its
// floor ends there
const T = 0.07;
const home = ({ slab, wall, box }) => {
    slab('hall', 0, 3.4 + T, 12, 4.8 - T);
    wall('hall', 0, 3.4, 0, 4.8);
    wall('hall', 12, 3.4, 12, 4.8);
    wall('hall', 0, 3.4 + T, 5.2, 3.4 + T, [1.2, 2.1]);
    wall('hall', 5.2, 3.4 + T, 12, 3.4 + T, [3.0, 3.9]);
    wall('hall', 0, 4.8 - T, 7.4, 4.8 - T, [5.0, 5.9]);
    wall('hall', 7.4, 4.8 - T, 12, 4.8 - T, [1.5, 2.4]);
    // rooms below the hall: r1 (0..5.2), r3 (5.2..12)
    slab('r1', 0, 0, 5.2 - T, 3.4 - T);
    wall('r1', 0, 0, 5.2 - T, 0); wall('r1', 0, 0, 0, 3.4 - T); wall('r1', 5.2 - T, 0, 5.2 - T, 3.4 - T);
    wall('r1', 0, 3.4 - T, 5.2, 3.4 - T, [1.2, 2.1]);
    box('r1', 0.3, 0.3, 2.3, 1.2, 0.5);
    slab('r3', 5.2 + T, 0, 12, 3.4 - T);
    wall('r3', 5.2 + T, 0, 12, 0); wall('r3', 12, 0, 12, 3.4 - T); wall('r3', 5.2 + T, 0, 5.2 + T, 3.4 - T);
    wall('r3', 5.2, 3.4 - T, 12, 3.4 - T, [3.0, 3.9]);
    box('r3', 9.5, 0.4, 11.6, 1.3, 0.8);
    // rooms above the hall: r2 (0..7.4), r4 (7.4..12), deeper
    slab('r2', 0, 4.8 + T, 7.4 - T, 9.1);
    wall('r2', 0, 9.1, 7.4 - T, 9.1); wall('r2', 0, 4.8 + T, 0, 9.1); wall('r2', 7.4 - T, 4.8 + T, 7.4 - T, 9.1);
    wall('r2', 0, 4.8 + T, 7.4, 4.8 + T, [5.0, 5.9]);
    box('r2', 0.4, 7.2, 1.8, 8.7, 1.9);
    slab('r4', 7.4 + T, 4.8 + T, 12, 9.1);
    wall('r4', 7.4 + T, 9.1, 12, 9.1); wall('r4', 12, 4.8 + T, 12, 9.1); wall('r4', 7.4 + T, 4.8 + T, 7.4 + T, 9.1);
    wall('r4', 7.4, 4.8 + T, 12, 4.8 + T, [1.5, 2.4]);
    box('r4', 10.4, 7.6, 11.7, 8.8, 0.45);
};

// another flat: same size, other walls
const other = ({ slab, wall, box }) => {
    slab('all', 0, 0, 12, 9.1);
    wall('all', 0, 0, 12, 0); wall('all', 12, 0, 12, 9.1); wall('all', 12, 9.1, 0, 9.1); wall('all', 0, 9.1, 0, 0);
    wall('all', 4.1, 0, 4.1, 6.0, [2.0, 2.9]);
    wall('all', 4.1, 6.0, 12, 6.0, [1.0, 1.9]);
    wall('all', 8.3, 0, 8.3, 6.0, [4.0, 4.9]);
    box('all', 5.0, 7.0, 7.5, 8.6, 0.7);
};

const cloud = (parts, names) => new Float32Array(names.flatMap(n => parts.get(n)));

// ---------------------------------------------------------------- poses

const mul4 = (a, b) => {
    const r = new Array(16).fill(0);
    for (let c = 0; c < 4; c++) {
        for (let row = 0; row < 4; row++) {
            let s = 0;
            for (let k = 0; k < 4; k++) s += a[k * 4 + row] * b[c * 4 + k];
            r[c * 4 + row] = s;
        }
    }
    return r;
};
const pose = (ax, ay, az, deg, tx, ty, tz) => {
    const l = Math.hypot(ax, ay, az);
    ax /= l; ay /= l; az /= l;
    const t = deg * Math.PI / 180, c = Math.cos(t), s = Math.sin(t), C = 1 - c;
    return [c + ax * ax * C, ay * ax * C + az * s, az * ax * C - ay * s, 0, ax * ay * C - az * s, c + ay * ay * C, az * ay * C + ax * s, 0, ax * az * C + ay * s, ay * az * C - ax * s, c + az * az * C, 0, tx, ty, tz, 1];
};
const apply = (m, p) => {
    const o = new Float32Array(p.length);
    for (let i = 0; i < p.length; i += 3) {
        const x = p[i], y = p[i + 1], z = p[i + 2];
        o[i] = m[0] * x + m[4] * y + m[8] * z + m[12];
        o[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
        o[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
    }
    return o;
};
// how far pose m leaves the points from where they were (rms)
const errorOf = (m, pre, p) => {
    const back = apply(mul4(m, pre), p);
    let sq = 0;
    for (let i = 0; i < p.length; i++) sq += (back[i] - p[i]) ** 2;
    return Math.sqrt(sq / (p.length / 3));
};

// ---------------------------------------------------------------- checks

let failed = 0;
const check = (ok, text) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${text}`);
    if (!ok) failed++;
};

const parts = flat(home);
const A = cloud(parts, ['hall', 'r1', 'r2']);
const B = cloud(parts, ['hall', 'r3', 'r4']);
console.log(`scan A ${A.length / 3} points, scan B ${B.length / 3} points, shared: the hall (${parts.get('hall').length / 3})`);

const pre = pose(0.4, 1, 0.3, 127, 25, -8, 6);
const moved = apply(pre, B);

// ONLY=other skips to the last case
const only = process.env.ONLY;
let t0 = 0;
let e = 0;
if (only !== 'other') {
    const va = verticalOf(A);
    check(!!va && Math.abs(va.dir[2]) > Math.cos(2 * Math.PI / 180), `vertical of A within 2 degrees (${va?.dir.map(v => v.toFixed(3)).join(' ')})`);
    const vb = verticalOf(moved);
    const upB = [pre[8], pre[9], pre[10]];
    check(!!vb && Math.abs(vb.dir[0] * upB[0] + vb.dir[1] * upB[1] + vb.dir[2] * upB[2]) > Math.cos(2 * Math.PI / 180), 'vertical of the turned B within 2 degrees');

    t0 = Date.now();
    const up = uprightAlign(moved, A);
    e = up.candidates.length ? errorOf(up.candidates[0].matrix, pre, B) : Infinity;
    check(e < 0.05, `upright search: B back to within 5 cm (${(e * 100).toFixed(1)} cm, ${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    check(up.confident, 'upright search: sure');
    if (process.env.NOTES) {
        // the true pose (pre undone) as the search rates it
        const truth = [pre[0], pre[4], pre[8], 0, pre[1], pre[5], pre[9], 0, pre[2], pre[6], pre[10], 0, 0, 0, 0, 1];
        for (let k = 0; k < 3; k++) truth[12 + k] = -(truth[k] * pre[12] + truth[4 + k] * pre[13] + truth[8 + k] * pre[14]);
        console.log(`     the true pose rates ${JSON.stringify(up.rate(truth))}; found: ${up.candidates.map(c => `${c.score} (${(errorOf(c.matrix, pre, B) * 100).toFixed(0)} cm off)`).join(', ')}`);
    }
    check(up.candidates.length < 2 || up.candidates[0].score > up.candidates[1].score * 1.8, `upright search: clear of the next pose (${up.candidates.map(c => c.score).join(', ')})`);

    t0 = Date.now();
    const notes = [];
    const auto = autoAlign(moved, A, { scale: true, onNote: n => notes.push(n) });
    if (process.env.NOTES) {
        console.log(notes.map(n => `     ${n}`).join('\n'));
        for (const c of auto.candidates) console.log(`     candidate: ${(errorOf(c.matrix, pre, B) * 100).toFixed(0)} cm off, walls ${c.walls?.match} on walls, ${c.walls?.conflict} in open floor, fit ${(c.fitness * 100).toFixed(0)} %`);
    }
    e = auto.candidates.length ? errorOf(auto.candidates[0].matrix, pre, B) : Infinity;
    check(e < 0.05, `auto-align with scale: B back to within 5 cm (${(e * 100).toFixed(1)} cm, ${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    check(auto.confident === true && !auto.ambiguous, 'auto-align: sure');
    check(auto.method === 'upright', `auto-align: found by the upright search (${auto.method})`);
    check(Math.abs((auto.candidates[0]?.scale ?? 0) - 1) < 0.005, `auto-align: scale stays 1 (${auto.candidates[0]?.scale.toFixed(4)})`);

    t0 = Date.now();
    const rigid = autoAlign(moved, A, { scale: false });
    e = rigid.candidates.length ? errorOf(rigid.candidates[0].matrix, pre, B) : Infinity;
    check(e < 0.05 && rigid.confident === true, `auto-align without scale: within 5 cm and sure (${(e * 100).toFixed(1)} cm)`);
}

// another flat is not this one
t0 = Date.now();
const stranger = apply(pose(0, 0.2, 1, 40, 3, 3, 0), cloud(flat(other), ['all']));
const strangerNotes = [];
const wrong = autoAlign(stranger, A, { scale: false, onNote: n => strangerNotes.push(n) });
if (process.env.NOTES) console.log(strangerNotes.map(n => `     ${n}`).join('\n'));
check(wrong.confident !== true, `another flat: not sure (${((Date.now() - t0) / 1000).toFixed(0)} s)`);

console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
