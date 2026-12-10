// "Doppelte Flächen bereinigen": where two (or more) aligned scans show the
// same surface, only one of them keeps it. Pure math on typed arrays (no
// imports), so it runs in the analysis worker and in a plain Node test.
//
// 1. Same surface: every scan's opaque area is binned into cells. A cell of
//    scan X is "double" with scan Y when Y covers the 3x3x3 cells around it:
//    Y's splats there add up to at least COVER_MIN of a surface through them
//    (one stray splat of Y is not a surface). Small splats are tested in fine
//    cells (about the tolerance), large ones in cells of their own size: a
//    blurry blob hangs as far off the surface as it is large.
// 2. Who is better is decided per region, not per cell: blocks of `block`
//    size, smoothed over their neighbours (so about three blocks wide). The
//    measure per scan is the fineness of its splats on the double surface
//    and, when every scan has its walked path, how close the scanner came.
// 3. In every block the lower ranked scans lose their double cells, but only
//    where a better ranked scan's *remaining* splats still cover them, so no
//    hole opens and at a seam the scans rather overlap by a cell.
// 4. Seen-through (needs the walked paths): a blurry scan leaves a veil of
//    blobs hanging in the air in front of the surfaces. A splat of scan X goes
//    when scan Y's scanner looked straight through that spot onto a surface of
//    its own behind it, from two places at least (for Y the spot was empty),
//    and that surface is clearly better than the splat by the measure of
//    step 2: finer, and scanned from closer. Behind Y's surfaces (the other
//    side of a wall) and where Y has nothing behind (a view into rooms only X
//    scanned) nothing is touched.

type DedupeScan = {
    // world centres, xyz per row
    positions: Float32Array,
    // footprint sigma in world units (sqrt of the two largest scales)
    footprint: Float32Array,
    // round(alpha * 255)
    opacity: Uint8Array,
    // walked path in world space, xyz per sample; null when there is none
    path: Float32Array | null
};

type DedupeOptions = {
    // surfaces closer than this count as the same one (world units)
    tolerance: number,
    // size of a decision block (world units)
    block: number,
    // path distances below this count as this (world units)
    minDistance: number,
    // weight of the path distance against the fineness (0 = fineness only)
    pathWeight?: number,
    // largest cell as a multiple of the finest, a power of two (default 4)
    maxReach?: number,
    // step 4, in world units: cell of the see-through test (0 = off), how far
    // a scanner sees for it, how far behind the splat its surface may lie
    sightCell?: number,
    sightRange?: number,
    sightBeyond?: number,
    onProgress?: (fraction: number) => void
};

type DedupeResult = {
    // per scan, per row: 1 = redundant (a better scan keeps this surface)
    remove: Uint8Array[],
    removed: number[],
    // rows on a surface another scan has too
    double: number[],
    // blocks with a double surface, and how many each scan won
    blocks: number,
    wins: number[],
    // the walked paths took part in the decision
    usedPath: boolean,
    // of the removed: rows another scan saw through (step 4)
    seenThrough: number[],
    // of the removed: blur haze on and over another scan's surface (added by
    // the worker job from compose-haze.ts)
    haze?: number[]
};

// a surface counts as covered from this share of its area (sum of the
// splats' alpha * 2 pi sigma^2 over the 3x3 cells a plane cuts)
const COVER_MIN = 0.5;
// splats at least this opaque (of 255) measure the quality
const OPAQUE = 51;
// finest cell = tolerance * CELL: a double surface is found 1 to 2 cells away
const CELL = 0.75;
// step 4: a cell blocks the view from this share of its face in splat area
const SOLID = 0.3;
// the surface behind must beat the splat by this much (ln: 0.7 = twice as
// fine, or half the distance)
const SIGHT_MARGIN = 0.7;
// views tried per splat, and how many must see through it
const SIGHT_TRIES = 8;
const SIGHT_MIN = 2;
// path samples are thinned to this many cells apart
const SIGHT_SPACING = 2.5;

// one scan's cells at one level (cell size)
type Cells = {
    index: Map<number, number>,
    keys: number[],
    // alpha-weighted splat area of all the scan's rows per cell
    area: number[],
    // the same of the rows that stay for certain (set before step 3b)
    left: Float32Array,
    // cells holding rows of this level: bit per scan that covers the cell
    mask: Uint8Array,
    // bit per scan this cell helps to cover
    part: Uint8Array,
    own: Uint8Array,
    block: Uint32Array,
    survive: Uint8Array,
    gone: Uint8Array
};

const dedupeScans = (scans: DedupeScan[], options: DedupeOptions): DedupeResult => {
    const n = scans.length;
    const result: DedupeResult = {
        remove: scans.map(s => new Uint8Array(s.opacity.length)),
        removed: scans.map(() => 0),
        double: scans.map(() => 0),
        blocks: 0,
        wins: scans.map(() => 0),
        usedPath: false,
        seenThrough: scans.map(() => 0)
    };
    if (n < 2 || n > 8) return result;

    const c0 = options.tolerance * CELL;
    const L = options.block;
    const levels = Math.max(1, Math.round(Math.log2(options.maxReach ?? 4)) + 1);

    // common bounds
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const s of scans) {
        const p = s.positions;
        for (let i = 0; i < p.length; i += 3) {
            for (let k = 0; k < 3; k++) {
                const v = p[i + k];
                if (v < min[k]) min[k] = v;
                if (v > max[k]) max[k] = v;
            }
        }
    }
    if (!(max[0] >= min[0])) return result;

    // per level: cell size, grid dimensions (a cell of margin so neighbour
    // keys never wrap), the 27 neighbour key offsets
    const size: number[] = [];
    const NX: number[] = [], NY: number[] = [];
    const near: number[][] = [];
    for (let l = 0; l < levels; l++) {
        const c = c0 * 2 ** l;
        size.push(c);
        NX.push(Math.floor((max[0] - min[0]) / c) + 4);
        NY.push(Math.floor((max[1] - min[1]) / c) + 4);
        const nz = Math.floor((max[2] - min[2]) / c) + 4;
        if (NX[l] * NY[l] * nz > 2 ** 52) return result;
        const offs: number[] = [];
        for (let dz = -1; dz <= 1; dz++) {
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) offs.push(dx + NX[l] * (dy + NY[l] * dz));
            }
        }
        near.push(offs);
    }
    const keyOf = (l: number, x: number, y: number, z: number) => {
        const c = size[l];
        return Math.floor((x - min[0]) / c) + 1 + NX[l] * (Math.floor((y - min[1]) / c) + 1 + NY[l] * (Math.floor((z - min[2]) / c) + 1));
    };
    const BX = Math.floor((max[0] - min[0]) / L) + 4;
    const BY = Math.floor((max[1] - min[1]) / L) + 4;
    const blockKey = (x: number, y: number, z: number) => Math.floor((x - min[0]) / L) + 1 + BX * (Math.floor((y - min[1]) / L) + 1 + BY * (Math.floor((z - min[2]) / L) + 1));

    // rows: their level by size, their cell on that level
    const rowLevel = scans.map(s => new Uint8Array(s.opacity.length));
    const rowCell = scans.map(s => new Uint32Array(s.opacity.length));
    const areaOf = (s: DedupeScan, r: number) => (s.opacity[r] / 255) * 2 * Math.PI * s.footprint[r] * s.footprint[r];

    const cells: Cells[][] = scans.map((s, x) => {
        const rows = s.opacity.length;
        const p = s.positions;
        const out: Cells[] = [];
        for (let l = 0; l < levels; l++) {
            const index = new Map<number, number>();
            const keys: number[] = [];
            const area: number[] = [];
            const ownList: number[] = [];
            const cap = 9 * size[l] * size[l];
            for (let r = 0; r < rows; r++) {
                const key = keyOf(l, p[r * 3], p[r * 3 + 1], p[r * 3 + 2]);
                let ci = index.get(key);
                if (ci === undefined) {
                    ci = keys.length;
                    index.set(key, ci);
                    keys.push(key);
                    area.push(0);
                }
                const a = areaOf(s, r);
                area[ci] += a < cap ? a : cap;
                // the first level whose cell holds the splat
                if (l === 0) {
                    let lv = 0;
                    while (lv < levels - 1 && s.footprint[r] > size[lv]) lv++;
                    rowLevel[x][r] = lv;
                }
                if (rowLevel[x][r] === l) {
                    rowCell[x][r] = ci;
                    ownList.push(ci);
                }
            }
            const count = keys.length;
            const own = new Uint8Array(count);
            for (const ci of ownList) own[ci] = 1;
            out.push({
                index,
                keys,
                area,
                left: new Float32Array(count),
                mask: new Uint8Array(count),
                part: new Uint8Array(count),
                own,
                block: new Uint32Array(count),
                survive: new Uint8Array(count).fill(1),
                gone: new Uint8Array(count)
            });
        }
        return out;
    });

    // 1. double cells: which other scans cover each cell
    for (let l = 0; l < levels; l++) {
        const face = 9 * size[l] * size[l];
        const offs = near[l];
        for (let x = 0; x < n; x++) {
            const cx = cells[x][l];
            for (let y = 0; y < n; y++) {
                if (y === x) continue;
                const cy = cells[y][l];
                for (let i = 0; i < cx.keys.length; i++) {
                    if (!cx.own[i]) continue;
                    const key = cx.keys[i];
                    let sum = 0;
                    for (let k = 0; k < 27; k++) {
                        const j = cy.index.get(key + offs[k]);
                        if (j !== undefined) sum += cy.area[j];
                    }
                    if (sum >= COVER_MIN * face) {
                        cx.mask[i] |= 1 << y;
                        for (let k = 0; k < 27; k++) {
                            const j = cy.index.get(key + offs[k]);
                            if (j !== undefined) cy.part[j] |= 1 << x;
                        }
                    }
                }
            }
        }
    }

    options.onProgress?.(0.3);

    // 2. blocks: quality of every scan on the double surface
    const blockIndex = new Map<number, number>();
    const blockOf = (x: number, y: number, z: number) => {
        const key = blockKey(x, y, z);
        let b = blockIndex.get(key);
        if (b === undefined) {
            b = blockIndex.size;
            blockIndex.set(key, b);
        }
        return b;
    };
    // growing; per block and scan: alpha mass, sum of alpha * ln footprint;
    // per block: centroid of all the splats on the double surface
    let cap = 1024;
    let mass = new Float64Array(cap * n);
    let logs = new Float64Array(cap * n);
    let cen = new Float64Array(cap * 4);
    const grow = (b: number) => {
        if (b < cap) return;
        while (b >= cap) cap *= 2;
        const grown = (a: Float64Array, per: number) => {
            const g = new Float64Array(cap * per);
            g.set(a);
            return g;
        };
        mass = grown(mass, n);
        logs = grown(logs, n);
        cen = grown(cen, 4);
    };
    for (let x = 0; x < n; x++) {
        const s = scans[x];
        const p = s.positions;
        const seen = cells[x].map(cl => new Uint8Array(cl.keys.length));
        for (let r = 0; r < s.opacity.length; r++) {
            const px = p[r * 3], py = p[r * 3 + 1], pz = p[r * 3 + 2];
            const lv = rowLevel[x][r];
            const ci = rowCell[x][r];
            const double = cells[x][lv].mask[ci] !== 0;
            let involved = double;
            for (let l = 0; l < levels && !involved; l++) {
                const j = cells[x][l].index.get(keyOf(l, px, py, pz));
                if (j !== undefined && cells[x][l].part[j]) involved = true;
            }
            if (!involved) continue;
            if (double) result.double[x]++;
            const b = blockOf(px, py, pz);
            grow(b);
            // cell -> block by the cell's first row
            if (double && !seen[lv][ci]) {
                seen[lv][ci] = 1;
                cells[x][lv].block[ci] = b;
            }
            const o = s.opacity[r];
            if (o < OPAQUE) continue;
            const a = o / 255;
            mass[b * n + x] += a;
            logs[b * n + x] += a * Math.log(Math.max(s.footprint[r], 1e-9));
            cen[b * 4] += a * px;
            cen[b * 4 + 1] += a * py;
            cen[b * 4 + 2] += a * pz;
            cen[b * 4 + 3] += a;
        }
    }
    const blocks = blockIndex.size;
    result.blocks = blocks;

    const usePath = scans.every(s => s.path && s.path.length >= 3) && (options.pathWeight ?? 1) > 0;
    const pathWeight = usePath ? (options.pathWeight ?? 1) : 0;

    result.usedPath = usePath;

    // quality per block and scan (NaN = the scan has nothing there)
    const quality = new Float64Array(blocks * n).fill(NaN);
    for (let b = 0; b < blocks; b++) {
        const w = cen[b * 4 + 3];
        const px = w ? cen[b * 4] / w : 0, py = w ? cen[b * 4 + 1] / w : 0, pz = w ? cen[b * 4 + 2] / w : 0;
        for (let x = 0; x < n; x++) {
            const m = mass[b * n + x];
            if (!(m > 0)) continue;
            let q = -logs[b * n + x] / m;
            if (usePath && w) {
                const path = scans[x].path;
                let best = Infinity;
                for (let i = 0; i < path.length; i += 3) {
                    const dx = path[i] - px, dy = path[i + 1] - py, dz = path[i + 2] - pz;
                    const d = dx * dx + dy * dy + dz * dz;
                    if (d < best) best = d;
                }
                q -= pathWeight * Math.log(Math.max(Math.sqrt(best), options.minDistance));
            }
            quality[b * n + x] = q;
        }
    }

    // smoothed over the 27 neighbour blocks, weighted by the alpha mass
    const smooth = new Float64Array(blocks * n).fill(NaN);
    const blockNear: number[] = [];
    for (let dz = -1; dz <= 1; dz++) {
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) blockNear.push(dx + BX * (dy + BY * dz));
        }
    }
    const sumQ = new Float64Array(n);
    const sumW = new Float64Array(n);
    blockIndex.forEach((b, key) => {
        sumQ.fill(0);
        sumW.fill(0);
        for (let k = 0; k < 27; k++) {
            const j = blockIndex.get(key + blockNear[k]);
            if (j === undefined) continue;
            for (let x = 0; x < n; x++) {
                const q = quality[j * n + x];
                if (Number.isNaN(q)) continue;
                // the block itself counts double
                const w = mass[j * n + x] * (k === 13 ? 2 : 1);
                sumQ[x] += q * w;
                sumW[x] += w;
            }
        }
        let best = -1;
        for (let x = 0; x < n; x++) {
            if (sumW[x] > 0) {
                smooth[b * n + x] = sumQ[x] / sumW[x];
                if (best < 0 || smooth[b * n + x] > smooth[b * n + best]) best = x;
            }
        }
        if (best >= 0) result.wins[best]++;
    });
    // x ranks above y in block b
    const better = (b: number, x: number, y: number) => {
        const qx = smooth[b * n + x], qy = smooth[b * n + y];
        if (Number.isNaN(qx)) return false;
        if (Number.isNaN(qy)) return true;
        return qx > qy || (qx === qy && x < y);
    };

    // 3a. a double cell survives when no covering scan ranks above its own
    for (let x = 0; x < n; x++) {
        for (let l = 0; l < levels; l++) {
            const cx = cells[x][l];
            for (let i = 0; i < cx.keys.length; i++) {
                const m = cx.mask[i];
                if (!m) continue;
                const b = cx.block[i];
                for (let y = 0; y < n; y++) {
                    if ((m & (1 << y)) && better(b, y, x)) {
                        cx.survive[i] = 0;
                        break;
                    }
                }
            }
        }
    }
    // the area of the rows that stay for certain, on every level
    for (let x = 0; x < n; x++) {
        const s = scans[x];
        const p = s.positions;
        for (let r = 0; r < s.opacity.length; r++) {
            if (!cells[x][rowLevel[x][r]].survive[rowCell[x][r]]) continue;
            const a = areaOf(s, r);
            for (let l = 0; l < levels; l++) {
                const cl = cells[x][l];
                const j = cl.index.get(keyOf(l, p[r * 3], p[r * 3 + 1], p[r * 3 + 2]));
                const lim = 9 * size[l] * size[l];
                cl.left[j] += a < lim ? a : lim;
            }
        }
    }
    // 3b. a cell that does not survive goes when a better scan's staying
    // rows cover it
    for (let x = 0; x < n; x++) {
        for (let l = 0; l < levels; l++) {
            const cx = cells[x][l];
            const face = 9 * size[l] * size[l];
            const offs = near[l];
            for (let i = 0; i < cx.keys.length; i++) {
                if (cx.survive[i]) continue;
                const m = cx.mask[i];
                const b = cx.block[i];
                const key = cx.keys[i];
                for (let y = 0; y < n && !cx.gone[i]; y++) {
                    if (!(m & (1 << y)) || !better(b, y, x)) continue;
                    const cy = cells[y][l];
                    let sum = 0;
                    for (let k = 0; k < 27; k++) {
                        const j = cy.index.get(key + offs[k]);
                        if (j !== undefined) sum += cy.left[j];
                    }
                    if (sum >= COVER_MIN * face) cx.gone[i] = 1;
                }
            }
        }
        const remove = result.remove[x];
        let removed = 0;
        for (let r = 0; r < remove.length; r++) {
            if (cells[x][rowLevel[x][r]].gone[rowCell[x][r]]) {
                remove[r] = 1;
                removed++;
            }
        }
        result.removed[x] = removed;
    }

    // 4. seen-through
    const g = options.sightCell ?? 0;
    if (g > 0 && scans.every(s => s.path && s.path.length >= 3)) {
        const range = options.sightRange ?? g * 60;
        const beyond = options.sightBeyond ?? g * 80;
        // thinned path samples per scan
        const samples = scans.map((s) => {
            const out: number[] = [];
            const p = s.path;
            const gap = (SIGHT_SPACING * g) ** 2;
            for (let i = 0; i < p.length; i += 3) {
                const k = out.length - 3;
                if (k < 0 || (p[i] - out[k]) ** 2 + (p[i + 1] - out[k + 1]) ** 2 + (p[i + 2] - out[k + 2]) ** 2 >= gap) out.push(p[i], p[i + 1], p[i + 2]);
            }
            return out;
        });
        const nearest2 = (sm: number[], x: number, y: number, z: number) => {
            let best = Infinity;
            for (let i = 0; i < sm.length; i += 3) {
                const d = (sm[i] - x) ** 2 + (sm[i + 1] - y) ** 2 + (sm[i + 2] - z) ** 2;
                if (d < best) best = d;
            }
            return best;
        };
        // path lookups are cached per coarse cell: thousands of rows share one
        const coarse = g * 2;
        const picks = new Float64Array(SIGHT_TRIES * 2);
        for (let y = 0; y < n; y++) {
            options.onProgress?.(0.5 + 0.5 * y / n);
            const sy = scans[y];
            const sm = samples[y];
            // box around the path: where rows are tested and rays run
            const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
            for (let i = 0; i < sm.length; i++) {
                const k = i % 3;
                if (sm[i] < lo[k]) lo[k] = sm[i];
                if (sm[i] > hi[k]) hi[k] = sm[i];
            }
            const pad = range + beyond + g;
            const gx = lo[0] - pad, gy = lo[1] - pad, gz = lo[2] - pad;
            const GX = Math.ceil((hi[0] + pad - gx) / g), GY = Math.ceil((hi[1] + pad - gy) / g), GZ = Math.ceil((hi[2] + pad - gz) / g);
            if (!(GX * GY * GZ < 2 ** 31)) continue;
            const cellOf = (px: number, py: number, pz: number) => {
                const ix = Math.floor((px - gx) / g), iy = Math.floor((py - gy) / g), iz = Math.floor((pz - gz) / g);
                return ix < 0 || iy < 0 || iz < 0 || ix >= GX || iy >= GY || iz >= GZ ? -1 : ix + GX * (iy + GY * iz);
            };
            // Y's remaining splats per cell: area, alpha mass, sum of
            // alpha * ln footprint
            const sums = new Map<number, number[]>();
            const py = sy.positions;
            for (let r = 0; r < sy.opacity.length; r++) {
                if (result.remove[y][r]) continue;
                const ci = cellOf(py[r * 3], py[r * 3 + 1], py[r * 3 + 2]);
                if (ci < 0) continue;
                let e = sums.get(ci);
                if (!e) sums.set(ci, e = [0, 0, 0]);
                const a = sy.opacity[r] / 255;
                e[0] += areaOf(sy, r);
                e[1] += a;
                e[2] += a * Math.log(Math.max(sy.footprint[r], 1e-9));
            }
            // one bit per cell: solid (blocks the view); their ln footprint
            const solid = new Uint8Array(Math.ceil(GX * GY * GZ / 8));
            const fine = new Map<number, number>();
            sums.forEach((e, ci) => {
                if (e[0] >= SOLID * g * g) {
                    solid[ci >> 3] |= 1 << (ci & 7);
                    fine.set(ci, e[2] / e[1]);
                }
            });
            sums.clear();
            // about the finest Y gets (10th percentile): no surface of Y
            // beats a splat by more than this allows
            const fines = Float64Array.from(fine.values()).sort();
            if (!fines.length) continue;
            const finest = fines[Math.floor(fines.length * 0.1)];

            // per coarse cell: Y's nearest samples in range
            const CX = Math.ceil(GX * g / coarse) + 1, CY = Math.ceil(GY * g / coarse) + 1;
            const nearCache = new Map<number, Int32Array>();
            const nearOf = (key: number, cx: number, cy: number, cz: number) => {
                let list = nearCache.get(key);
                if (!list) {
                    const reach = (range + coarse) ** 2;
                    const found: number[][] = [];
                    for (let i = 0; i < sm.length; i += 3) {
                        const d = (sm[i] - cx) ** 2 + (sm[i + 1] - cy) ** 2 + (sm[i + 2] - cz) ** 2;
                        if (d < reach) found.push([d, i]);
                    }
                    found.sort((a, b) => a[0] - b[0]);
                    list = Int32Array.from(found.slice(0, SIGHT_TRIES * 2), f => f[1]);
                    nearCache.set(key, list);
                }
                return list;
            };

            for (let x = 0; x < n; x++) {
                if (x === y) continue;
                const sx = scans[x];
                const own = samples[x];
                const ownCache = new Map<number, number>();
                const p = sx.positions;
                const remove = result.remove[x];
                for (let r = 0; r < remove.length; r++) {
                    if (remove[r]) continue;
                    const px = p[r * 3], py3 = p[r * 3 + 1], pz = p[r * 3 + 2];
                    if (px < lo[0] - range || py3 < lo[1] - range || pz < lo[2] - range || px > hi[0] + range || py3 > hi[1] + range || pz > hi[2] + range) continue;
                    // on Y's own surface: the double-surface steps decided
                    const here = cellOf(px, py3, pz);
                    if (here < 0 || (solid[here >> 3] & (1 << (here & 7)))) continue;
                    const kx = Math.floor((px - gx) / coarse), ky = Math.floor((py3 - gy) / coarse), kz = Math.floor((pz - gz) / coarse);
                    const key = kx + CX * (ky + CY * kz);
                    const cx = gx + (kx + 0.5) * coarse, cy = gy + (ky + 0.5) * coarse, cz = gz + (kz + 0.5) * coarse;
                    const list = nearOf(key, cx, cy, cz);
                    if (list.length < SIGHT_MIN) continue;
                    // the splat by the measure of step 2
                    let ownD = ownCache.get(key);
                    if (ownD === undefined) {
                        ownD = Math.sqrt(nearest2(own, cx, cy, cz));
                        ownCache.set(key, ownD);
                    }
                    const qx = -Math.log(Math.max(sx.footprint[r], 1e-9)) - pathWeight * Math.log(Math.max(ownD, options.minDistance));
                    // Y's nearest samples in range, nearest first
                    let found = 0;
                    for (let t = 0; t < list.length; t++) {
                        const i = list[t];
                        const d = (sm[i] - px) ** 2 + (sm[i + 1] - py3) ** 2 + (sm[i + 2] - pz) ** 2;
                        if (d >= range * range) continue;
                        let k: number;
                        if (found < SIGHT_TRIES) k = found++;
                        else if (d < picks[(SIGHT_TRIES - 1) * 2]) k = SIGHT_TRIES - 1;
                        else continue;
                        while (k > 0 && picks[(k - 1) * 2] > d) {
                            picks[k * 2] = picks[(k - 1) * 2];
                            picks[k * 2 + 1] = picks[(k - 1) * 2 + 1];
                            k--;
                        }
                        picks[k * 2] = d;
                        picks[k * 2 + 1] = i;
                    }
                    if (found < SIGHT_MIN) continue;
                    // not even Y's finest surface right behind would win
                    if (-finest - pathWeight * Math.log(Math.max(Math.sqrt(picks[0]), options.minDistance)) - qx < SIGHT_MARGIN) continue;
                    let through = 0;
                    const step = g * 0.5;
                    for (let t = 0; t < found && through < SIGHT_MIN; t++) {
                        const i = picks[t * 2 + 1];
                        const dist = Math.sqrt(picks[t * 2]);
                        if (dist < g) continue;
                        const dx = (px - sm[i]) / dist, dy = (py3 - sm[i + 1]) / dist, dz = (pz - sm[i + 2]) / dist;
                        // free view up to the splat ...
                        let blocked = false;
                        for (let d = step; d < dist - g; d += step) {
                            const ci = cellOf(sm[i] + dx * d, sm[i + 1] + dy * d, sm[i + 2] + dz * d);
                            if (ci >= 0 && (solid[ci >> 3] & (1 << (ci & 7)))) {
                                blocked = true;
                                break;
                            }
                        }
                        if (blocked) continue;
                        // ... and a clearly better surface of Y behind it
                        for (let d = dist + step; d <= dist + beyond; d += step) {
                            const ci = cellOf(sm[i] + dx * d, sm[i + 1] + dy * d, sm[i + 2] + dz * d);
                            if (ci >= 0 && (solid[ci >> 3] & (1 << (ci & 7)))) {
                                const qy = -fine.get(ci) - pathWeight * Math.log(Math.max(d, options.minDistance));
                                if (qy - qx >= SIGHT_MARGIN) through++;
                                break;
                            }
                        }
                    }
                    if (through >= SIGHT_MIN) {
                        remove[r] = 1;
                        result.removed[x]++;
                        result.seenThrough[x]++;
                    }
                }
            }
        }
    }
    options.onProgress?.(1);
    return result;
};

export { dedupeScans, type DedupeScan, type DedupeOptions, type DedupeResult };
