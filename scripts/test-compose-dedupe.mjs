/**
 * "Doppelte Flächen bereinigen" (src/compose/compose-dedupe-core.ts) on a
 * constructed room with known truth:
 *
 *   node scripts/test-compose-dedupe.mjs
 *
 * Scan A is fine and walked through the room, scan B is coarse and stood
 * outside. Both show the floor; each has a wall of its own; a thin wall is
 * seen by each from its side (15 cm apart); B leaves blurry blobs hanging in
 * the room. Expected: B loses its floor and, with the paths, its blobs;
 * everything else stays.
 */
import { dedupeScans } from '../src/compose/compose-dedupe-core.ts';
import { hazeOver } from '../src/compose/compose-haze.ts';

let seed = 7;
const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
};

const make = () => ({ p: [], f: [], o: [], tag: [] });
const add = (s, tag, x, y, z, fp, alpha = 0.9) => {
    s.p.push(x, y, z);
    s.f.push(fp);
    s.o.push(Math.round(alpha * 255));
    s.tag.push(tag);
};
// a plane patch: origin, two edge vectors, spacing, jitter
const plane = (s, tag, o, u, v, step, fp, jitter = 0.3) => {
    const lu = Math.hypot(...u), lv = Math.hypot(...v);
    for (let a = step / 2; a < lu; a += step) {
        for (let b = step / 2; b < lv; b += step) {
            const ja = a + (rand() - 0.5) * step * jitter, jb = b + (rand() - 0.5) * step * jitter;
            add(s, tag, o[0] + u[0] * ja / lu + v[0] * jb / lv, o[1] + u[1] * ja / lu + v[1] * jb / lv, o[2] + u[2] * ja / lu + v[2] * jb / lv, fp);
        }
    }
};

const A = make(), B = make();
// floor 4 x 4 m at y = 0: A fine, B coarse and 1 cm higher
plane(A, 'floor', [0, 0, 0], [4, 0, 0], [0, 0, 4], 0.02, 0.012);
plane(B, 'floor', [0, 0.01, 0], [4, 0, 0], [0, 0, 4], 0.05, 0.035);
// own walls
plane(A, 'own', [0, 0, 0], [4, 0, 0], [0, 2.4, 0], 0.02, 0.012);
plane(B, 'own', [0, 0, 6], [4, 0, 0], [0, 2.4, 0], 0.05, 0.035);
// a thin wall at z = 4: A sees its room side, B the far side, 15 cm apart
plane(A, 'thin', [0, 0, 4], [4, 0, 0], [0, 2.4, 0], 0.02, 0.012);
plane(B, 'thin', [0, 0, 4.15], [4, 0, 0], [0, 2.4, 0], 0.03, 0.02);
// B's veil: blurry blobs in the room, 0.5 m above the floor
for (let i = 0; i < 400; i++) add(B, 'veil', 0.5 + rand() * 3, 0.45 + rand() * 0.1, 0.5 + rand() * 3, 0.08, 0.6);

// A walked through the room at 1.2 m, B stood beyond the thin wall
const pathA = [];
for (let x = 0.5; x <= 3.5; x += 0.25) {
    for (const z of [1, 2, 3]) pathA.push(x, 1.2, z);
}
const pathB = [];
for (let x = 0.5; x <= 3.5; x += 0.25) pathB.push(x, 1.2, 5.2);

const scan = (s, path) => ({
    positions: Float32Array.from(s.p),
    footprint: Float32Array.from(s.f),
    opacity: Uint8Array.from(s.o),
    path: path ? Float32Array.from(path) : null
});
const options = { tolerance: 0.05, block: 0.5, minDistance: 0.3, pathWeight: 1, sightCell: 0.1, sightRange: 6, sightBeyond: 8 };

const share = (s, remove, tag) => {
    let n = 0, hit = 0;
    s.tag.forEach((t, r) => {
        if (t !== tag) return;
        n++;
        if (remove[r]) hit++;
    });
    return n ? hit / n : 0;
};

let failed = 0;
const check = (name, ok, detail) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`);
    if (!ok) failed++;
};
const pct = v => `${(v * 100).toFixed(1)} %`;

const withPaths = dedupeScans([scan(A, pathA), scan(B, pathB)], options);
const [ra, rb] = withPaths.remove;
check('with paths: the paths are used', withPaths.usedPath);
check('B loses the floor A shows finer', share(B, rb, 'floor') > 0.9, pct(share(B, rb, 'floor')));
check('A keeps its floor', share(A, ra, 'floor') === 0, pct(share(A, ra, 'floor')));
check('own walls stay', share(A, ra, 'own') === 0 && share(B, rb, 'own') === 0, `${pct(share(A, ra, 'own'))}, ${pct(share(B, rb, 'own'))}`);
check('both sides of the thin wall stay', share(A, ra, 'thin') < 0.02 && share(B, rb, 'thin') < 0.02, `${pct(share(A, ra, 'thin'))}, ${pct(share(B, rb, 'thin'))}`);
check('B loses the veil A saw through', share(B, rb, 'veil') > 0.8, pct(share(B, rb, 'veil')));
check('the veil is counted as seen through', withPaths.seenThrough[1] > 300 && withPaths.seenThrough[0] === 0, `${withPaths.seenThrough}`);

const noPaths = dedupeScans([scan(A, null), scan(B, null)], options);
check('without paths: fineness alone decides the floor', !noPaths.usedPath && share(B, noPaths.remove[1], 'floor') > 0.9 && share(A, noPaths.remove[0], 'floor') === 0, pct(share(B, noPaths.remove[1], 'floor')));
check('without paths: the veil stays (nothing saw through it)', share(B, noPaths.remove[1], 'veil') === 0, pct(share(B, noPaths.remove[1], 'veil')));

// the blur haze (src/compose/compose-haze.ts) needs no paths: B's blobs hang
// over the floor A shows finely
const hazeOptions = { cell: 0.1, maxReach: 8 };
const haze = hazeOver([scan(A, null), scan(B, null)], noPaths.remove, hazeOptions);
check('haze: B loses the blobs over A\'s floor without paths', share(B, haze.remove[1], 'veil') > 0.9, pct(share(B, haze.remove[1], 'veil')));
check('haze: nothing else goes', haze.removed[0] === 0 && ['floor', 'own', 'thin'].every(t => share(B, haze.remove[1], t) === 0), `${haze.removed}`);
const twin = hazeOver([scan(B, null), scan(B, null)], null, hazeOptions);
check('haze: a scan and its copy lose nothing', twin.removed[0] === 0 && twin.removed[1] === 0, `${twin.removed}`);

const swapped = dedupeScans([scan(B, pathB), scan(A, pathA)], options);
check('the order of the scans does not matter', swapped.removed[0] === withPaths.removed[1] && swapped.removed[1] === withPaths.removed[0], `${swapped.removed} / ${withPaths.removed}`);

const single = dedupeScans([scan(A, pathA)], options);
check('one scan alone: nothing', single.removed[0] === 0);

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
