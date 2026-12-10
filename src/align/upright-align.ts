// Rigid alignment of two scans of one place that stand upright: scenes with a
// floor (rooms, halls, squares, streets). Works where the scans share only a
// part of the place, which is where the descriptor search of global-align.ts
// gives up: a bathroom is a handful of its points.
//
// 1. the vertical of each scan: the direction much flat surface faces and
//    along which the scan is thinnest (the floor, with the ceiling). No frame
//    is assumed, a scan may lie on its side
// 2. both scans upright, cut into columns: where are walls (vertical
//    surface), where is open floor (flat surface and nothing else)
// 3. every rotation about the vertical is tried (1 degree steps): the two
//    floor plans are laid over each other at all shifts at once (correlation
//    by FFT). Walls on walls count, walls on the other scan's open floor
//    count against: two rooms that merely look alike do not survive this
//    (a whole piece of wall in open floor counts many times over: that is
//    what tells a flat from its mirror image next door)
// 4. the best poses are checked in 3D (height from the floors both see, a
//    short ICP, then walls on walls against walls in open floor again, with
//    surface directions) and returned best first
//
// Pure math on Float32Array xyz triples (world space), runs in the analysis
// worker. Poses are world-space corrections: newWorld = matrix * oldWorld.

import { downsample, Grid, refineAlignment, smallestEigenvector } from './icp';

type UprightOptions = {
    // side of the correlation canvas in cells, a power of two (default: 256,
    // then 512 unless the coarse result is beyond doubt)
    cells?: number,
    // rotation step in degrees (default 1)
    yawStep?: number,
    // a direction known to point up in both scans (the editor's up axis):
    // settles which way round a scan stands when its data does not
    upHint?: number[] | null,
    onProgress?: (fraction: number) => void,
    shouldAbort?: () => boolean,
    onNote?: (text: string) => void
};

type UprightCandidate = {
    // column-major 4x4 world correction
    matrix: number[],
    // wall surface on wall surface minus wall surface in open floor, in cells
    score: number,
    match: number,
    conflict: number
};

type UprightResult = {
    // best first, distinct poses
    candidates: UprightCandidate[],
    // the best pose stands clear of the next one and has few contradictions
    confident: boolean,
    // cell size used, world units (0: no search was possible)
    cell: number,
    // why there was no search ('' when there was one)
    skipped: string,
    aborted: boolean,
    // rates any rigid world pose the way the candidates were rated (absent
    // when there was no search); lives in the worker, not sent on
    rate?: (matrix: number[]) => { score: number, match: number, conflict: number }
};

type M4 = number[];

const IDENTITY: M4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const mul4 = (a: M4, b: M4): M4 => {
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

// inverse of a rigid transform, or of one with a uniform scale
const invertRigid = (m: M4): M4 => {
    const s2 = m[0] * m[0] + m[1] * m[1] + m[2] * m[2];
    const r = [m[0] / s2, m[4] / s2, m[8] / s2, 0, m[1] / s2, m[5] / s2, m[9] / s2, 0, m[2] / s2, m[6] / s2, m[10] / s2, 0, 0, 0, 0, 1];
    r[12] = -(r[0] * m[12] + r[4] * m[13] + r[8] * m[14]);
    r[13] = -(r[1] * m[12] + r[5] * m[13] + r[9] * m[14]);
    r[14] = -(r[2] * m[12] + r[6] * m[13] + r[10] * m[14]);
    return r;
};

const transform = (m: M4, p: Float32Array) => {
    const out = new Float32Array(p.length);
    for (let i = 0; i < p.length; i += 3) {
        const x = p[i], y = p[i + 1], z = p[i + 2];
        out[i] = m[0] * x + m[4] * y + m[8] * z + m[12];
        out[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
        out[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
    }
    return out;
};

// rotation that turns unit vector d onto +z (shortest way)
const toZ = (d: number[]): M4 => {
    const c = d[2];
    if (c > 1 - 1e-9) return IDENTITY.slice();
    if (c < -1 + 1e-9) return [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1];
    // axis = d x z (unit: ax, ay, 0), angle = acos(c)
    let ax = d[1], ay = -d[0];
    const s = Math.hypot(ax, ay);
    ax /= s; ay /= s;
    const C = 1 - c;
    return [
        c + ax * ax * C, ay * ax * C, -ay * s, 0,
        ax * ay * C, c + ay * ay * C, ax * s, 0,
        ay * s, -ax * s, c, 0,
        0, 0, 0, 1
    ];
};

// upside down: half a turn about x
const FLIP: M4 = [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1];

// ---------------------------------------------------------------- surface of a scan

type Surface = {
    // one point per voxel
    pts: Float32Array,
    // its surface normal (NaN: no plane there)
    nor: Float32Array
};

// voxel points with PCA normals; planar: how flat the neighbourhood must be
// (spread along the normal against the whole spread). A neighbourhood that
// is not flat is tried again at a smaller radius: the far face of a thin
// wall is in the wide one, and both faces together are no plane
const surfaceOf = (p: Float32Array, voxel: number, planar: number): Surface => {
    const pts = downsample(p, voxel);
    const n = pts.length / 3;
    const grid = new Grid(pts, voxel * 2.5);
    const nor = new Float32Array(n * 3).fill(NaN);
    const nb: number[] = [];
    for (let i = 0; i < n; i++) {
        for (const radius of [voxel * 2.5, voxel * 1.6]) {
            grid.within(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2], radius, nb);
            if (nb.length < 6) break;
            let mx = 0, my = 0, mz = 0;
            for (const j of nb) {
                mx += pts[j * 3]; my += pts[j * 3 + 1]; mz += pts[j * 3 + 2];
            }
            mx /= nb.length; my /= nb.length; mz /= nb.length;
            const m = [0, 0, 0, 0, 0, 0, 0, 0, 0];
            for (const j of nb) {
                const ex = pts[j * 3] - mx, ey = pts[j * 3 + 1] - my, ez = pts[j * 3 + 2] - mz;
                m[0] += ex * ex; m[1] += ex * ey; m[2] += ex * ez;
                m[4] += ey * ey; m[5] += ey * ez; m[8] += ez * ez;
            }
            m[3] = m[1]; m[6] = m[2]; m[7] = m[5];
            const v = smallestEigenvector(m);
            const along = v[0] * (m[0] * v[0] + m[1] * v[1] + m[2] * v[2]) + v[1] * (m[3] * v[0] + m[4] * v[1] + m[5] * v[2]) + v[2] * (m[6] * v[0] + m[7] * v[1] + m[8] * v[2]);
            if (along > (m[0] + m[4] + m[8]) * planar) continue;
            nor[i * 3] = v[0]; nor[i * 3 + 1] = v[1]; nor[i * 3 + 2] = v[2];
            break;
        }
    }
    return { pts, nor };
};

// robust extent: 0.5 .. 99.5 % per axis
const extentOf = (p: Float32Array) => {
    const n = p.length / 3;
    const stride = Math.max(1, Math.floor(n / 60000));
    const lo = [0, 0, 0], hi = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
        const a: number[] = [];
        for (let i = 0; i < n; i += stride) a.push(p[i * 3 + k]);
        a.sort((x, y) => x - y);
        lo[k] = a[Math.floor(a.length * 0.005)];
        hi[k] = a[Math.min(a.length - 1, Math.floor(a.length * 0.995))];
    }
    return { lo, hi, diag: Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) };
};

// ---------------------------------------------------------------- the vertical

type Vertical = {
    // unit vector, up as far as the data tells
    dir: number[],
    // share of the flat surface that faces it
    share: number,
    // the data tells which end is up (things stand on the floor)
    signed: boolean
};

const MODE_ANGLE = Math.cos(10 * Math.PI / 180);

// the direction the floor faces: among the directions much flat surface
// faces, the one along which the scan is thinnest. The most surface alone
// would do for a room, but not for a corridor: its long walls outdo its floor
const verticalOf = (p: Float32Array, hint: number[] | null = null): Vertical | null => {
    const { diag } = extentOf(p);
    if (!(diag > 0)) return null;
    const { pts, nor } = surfaceOf(p, diag / 300, 0.03);
    let idx: number[] = [];
    for (let i = 0; i < nor.length / 3; i++) if (!Number.isNaN(nor[i * 3])) idx.push(i);
    if (idx.length < 200) return null;
    const total = idx.length;

    // the best supported directions, one after the other
    const modes: { dir: number[], share: number, thickness: number }[] = [];
    for (let round = 0; round < 3 && idx.length >= 50; round++) {
        const step = Math.max(1, Math.floor(idx.length / 300));
        let best = -1;
        let bestCount = 0;
        for (let a = 0; a < idx.length; a += step) {
            const i = idx[a];
            const dx = nor[i * 3], dy = nor[i * 3 + 1], dz = nor[i * 3 + 2];
            let count = 0;
            for (const j of idx) if (Math.abs(dx * nor[j * 3] + dy * nor[j * 3 + 1] + dz * nor[j * 3 + 2]) > MODE_ANGLE) count++;
            if (count > bestCount) {
                bestCount = count;
                best = i;
            }
        }
        // mean of its members, which then leave the pool
        const d = [nor[best * 3], nor[best * 3 + 1], nor[best * 3 + 2]];
        const s = [0, 0, 0];
        const rest: number[] = [];
        for (const j of idx) {
            const dot = d[0] * nor[j * 3] + d[1] * nor[j * 3 + 1] + d[2] * nor[j * 3 + 2];
            if (Math.abs(dot) > MODE_ANGLE) {
                const sign = Math.sign(dot);
                s[0] += sign * nor[j * 3]; s[1] += sign * nor[j * 3 + 1]; s[2] += sign * nor[j * 3 + 2];
            } else {
                rest.push(j);
            }
        }
        idx = rest;
        const len = Math.hypot(s[0], s[1], s[2]);
        const m = s.map(v => v / len);
        // how thick the scan is along it (2nd..98th percentile)
        const h: number[] = [];
        const stride = Math.max(1, Math.floor(pts.length / 3 / 20000));
        for (let i = 0; i < pts.length / 3; i += stride) h.push(pts[i * 3] * m[0] + pts[i * 3 + 1] * m[1] + pts[i * 3 + 2] * m[2]);
        h.sort((x, y) => x - y);
        modes.push({ dir: m, share: bestCount / total, thickness: h[Math.floor(h.length * 0.98)] - h[Math.floor(h.length * 0.02)] });
    }
    // of those with at least half the surface of the first: the thinnest
    // (a known up direction decides between near equals)
    let pick = modes[0];
    for (const m of modes) {
        if (m.share < modes[0].share * 0.5) continue;
        const near = m.thickness < pick.thickness * 1.3 && pick.thickness < m.thickness * 1.3;
        if (near && hint) {
            const dm = Math.abs(m.dir[0] * hint[0] + m.dir[1] * hint[1] + m.dir[2] * hint[2]);
            const dp = Math.abs(pick.dir[0] * hint[0] + pick.dir[1] * hint[1] + pick.dir[2] * hint[2]);
            if (dm > dp) pick = m;
        } else if (!near && m.thickness < pick.thickness) {
            pick = m;
        }
    }
    let dir = pick.dir;
    const bestCount = pick.share * total;

    // which end is up: what is not floor stands on it, so the flat surface
    // sits low. Heights of the flat points against those of the others
    const flat: number[] = [];
    const rest: number[] = [];
    for (let i = 0; i < pts.length / 3; i++) {
        const h = pts[i * 3] * dir[0] + pts[i * 3 + 1] * dir[1] + pts[i * 3 + 2] * dir[2];
        const isFlat = !Number.isNaN(nor[i * 3]) && Math.abs(dir[0] * nor[i * 3] + dir[1] * nor[i * 3 + 1] + dir[2] * nor[i * 3 + 2]) > MODE_ANGLE;
        (isFlat ? flat : rest).push(h);
    }
    const median = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1];
    let signed = false;
    if (flat.length > 50 && rest.length > 50) {
        const all = flat.concat(rest).sort((x, y) => x - y);
        const range = all[Math.floor(all.length * 0.98)] - all[Math.floor(all.length * 0.02)];
        const lift = median(rest) - median(flat);
        if (Math.abs(lift) > range * 0.08) {
            signed = true;
            if (lift < 0) dir = dir.map(v => -v);
        }
    }
    if (!signed && hint) {
        const dot = dir[0] * hint[0] + dir[1] * hint[1] + dir[2] * hint[2];
        if (Math.abs(dot) > 0.7) {
            signed = true;
            if (dot < 0) dir = dir.map(v => -v);
        }
    }
    return { dir, share: bestCount / total, signed };
};

// ---------------------------------------------------------------- an upright scan in columns

const COLUMN_SPAN = 1048576;
const columnKey = (x: number, y: number, cell: number) => Math.floor(x / cell) * COLUMN_SPAN + Math.floor(y / cell);

type Column = {
    // voxels of vertical surface, of flat surface, of anything else
    wall: number,
    flat: number,
    other: number,
    // lowest flat voxel
    floor: number,
    // open floor: flat surface only, and no wall within two cells
    free: boolean
};

type Upright = {
    cell: number,
    pts: Float32Array,
    nor: Float32Array,
    // 1 wall, 0 flat, -1 neither
    kind: Int8Array,
    // 1: a wall whose normal points to the side it was seen from
    sided: Uint8Array,
    grid: Grid,
    columns: Map<number, Column>,
    wallPts: Float32Array,
    wallNor: Float32Array,
    wallSided: Uint8Array,
    // centre of the walls' extent
    centre: number[],
    diag: number
};

const uprightOf = (p: Float32Array, cell: number): Upright => {
    const { pts, nor } = surfaceOf(p, cell, 0.08);
    const n = pts.length / 3;
    const kind = new Int8Array(n).fill(-1);
    const columns = new Map<number, Column>();
    let walls = 0;
    for (let i = 0; i < n; i++) {
        if (!Number.isNaN(nor[i * 3])) {
            const nz = Math.abs(nor[i * 3 + 2]);
            kind[i] = nz < 0.3 ? 1 : (nz > 0.9 ? 0 : -1);
        }
        const key = columnKey(pts[i * 3], pts[i * 3 + 1], cell);
        let col = columns.get(key);
        if (!col) {
            col = { wall: 0, flat: 0, other: 0, floor: Infinity, free: false };
            columns.set(key, col);
        }
        if (kind[i] === 1) {
            col.wall++;
            walls++;
        } else if (kind[i] === 0) {
            col.flat++;
            col.floor = Math.min(col.floor, pts[i * 3 + 2]);
        } else {
            col.other++;
        }
    }
    columns.forEach((col, key) => {
        if (col.wall || !col.flat || col.other > 1) return;
        const ix = Math.floor(key / COLUMN_SPAN + 0.5), iy = key - ix * COLUMN_SPAN;
        for (let dx = -2; dx <= 2; dx++) {
            for (let dy = -2; dy <= 2; dy++) {
                if (columns.get((ix + dx) * COLUMN_SPAN + iy + dy)?.wall) return;
            }
        }
        col.free = true;
    });
    // which side a wall was seen from: the side with floor in front of it.
    // The two faces of a thin wall, each seen from its own room, are then not
    // the same surface
    const sided = new Uint8Array(n);
    const floorAt = (x: number, y: number) => (columns.get(columnKey(x, y, cell))?.flat ? 1 : 0);
    for (let i = 0; i < n; i++) {
        if (kind[i] !== 1) continue;
        const x = pts[i * 3], y = pts[i * 3 + 1];
        const l = Math.hypot(nor[i * 3], nor[i * 3 + 1]);
        const hx = nor[i * 3] / l * cell, hy = nor[i * 3 + 1] / l * cell;
        // floor on one side only: a wall between two rooms of the same
        // scan stays without a side
        let front = 0, behind = 0;
        for (let reach = 1.5; reach < 4; reach++) {
            front += floorAt(x + hx * reach, y + hy * reach);
            behind += floorAt(x - hx * reach, y - hy * reach);
        }
        if (front >= 2 && behind === 0) {
            sided[i] = 1;
        } else if (behind >= 2 && front === 0) {
            sided[i] = 1;
            for (let k = 0; k < 3; k++) nor[i * 3 + k] = -nor[i * 3 + k];
        }
    }
    const wallPts = new Float32Array(walls * 3), wallNor = new Float32Array(walls * 3);
    const wallSided = new Uint8Array(walls);
    let w = 0;
    for (let i = 0; i < n; i++) {
        if (kind[i] !== 1) continue;
        for (let k = 0; k < 3; k++) {
            wallPts[w * 3 + k] = pts[i * 3 + k];
            wallNor[w * 3 + k] = nor[i * 3 + k];
        }
        wallSided[w] = sided[i];
        w++;
    }
    const e = extentOf(walls >= 30 ? wallPts : pts);
    return {
        cell,
        pts,
        nor,
        kind,
        sided,
        grid: new Grid(pts, cell * 1.5),
        columns,
        wallPts,
        wallNor,
        wallSided,
        centre: [(e.lo[0] + e.hi[0]) / 2, (e.lo[1] + e.hi[1]) / 2],
        diag: Math.hypot(e.hi[0] - e.lo[0], e.hi[1] - e.lo[1])
    };
};

// ---------------------------------------------------------------- fft

// 2D FFT of an n x n complex field. The spectrum comes out transposed (rows,
// transpose, rows: all passes run along the memory), which is all the same to
// a product of two spectra; the inverse of a transposed spectrum is upright
const makeFft = (n: number) => {
    const levels = Math.round(Math.log2(n));
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
        cos[i] = Math.cos(2 * Math.PI * i / n);
        sin[i] = Math.sin(2 * Math.PI * i / n);
    }
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
        let r = 0;
        for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
        rev[i] = r;
    }
    const row = (re: Float64Array, im: Float64Array, off: number, inverse: boolean) => {
        for (let i = 0; i < n; i++) {
            const j = rev[i];
            if (j > i) {
                let t = re[off + i]; re[off + i] = re[off + j]; re[off + j] = t;
                t = im[off + i]; im[off + i] = im[off + j]; im[off + j] = t;
            }
        }
        for (let size = 2; size <= n; size <<= 1) {
            const half = size >> 1, step = n / size;
            for (let i = 0; i < n; i += size) {
                for (let j = 0, k = 0; j < half; j++, k += step) {
                    const a = off + i + j, b = a + half;
                    const wr = cos[k], wi = inverse ? sin[k] : -sin[k];
                    const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - tr; im[b] = im[a] - ti;
                    re[a] += tr; im[a] += ti;
                }
            }
        }
    };
    const transpose = (a: Float64Array) => {
        for (let y = 0; y < n; y++) {
            for (let x = y + 1; x < n; x++) {
                const t = a[y * n + x]; a[y * n + x] = a[x * n + y]; a[x * n + y] = t;
            }
        }
    };
    return (re: Float64Array, im: Float64Array, inverse: boolean) => {
        for (let y = 0; y < n; y++) row(re, im, y * n, inverse);
        transpose(re);
        transpose(im);
        for (let y = 0; y < n; y++) row(re, im, y * n, inverse);
    };
};

// ---------------------------------------------------------------- all rotations, all shifts

type Proposal = { yaw: number, dx: number, dy: number, score: number };

// walls on open floor count against a pose as much as walls on walls for it
const AGAINST = 1;
const PEAKS_PER_YAW = 6;
const PROPOSALS = 60;

// the floor plans of both scans laid over each other: per rotation the best
// shifts, by walls on walls minus walls on the other's open floor
const sweep = (M: Upright, R: Upright, N: number, yawStep: number, shouldAbort: () => boolean, onProgress: (f: number) => void): Proposal[] | null => {
    const c = M.cell;
    const NN = N * N;
    const half = N / 2;
    const fft = makeFft(N);

    // column lists: position about the scan's centre, wall weight, open floor
    const list = (u: Upright) => {
        const n = u.columns.size;
        const x = new Float32Array(n), y = new Float32Array(n), wall = new Float32Array(n), free = new Float32Array(n);
        let i = 0;
        u.columns.forEach((col, key) => {
            const ix = Math.floor(key / COLUMN_SPAN + 0.5), iy = key - ix * COLUMN_SPAN;
            x[i] = (ix + 0.5) * c - u.centre[0];
            y[i] = (iy + 0.5) * c - u.centre[1];
            wall[i] = Math.min(1, col.wall / 3);
            free[i] = col.free ? 1 : 0;
            i++;
        });
        return { n, x, y, wall, free };
    };
    // walls into re, open floor into im, turned by the angle; one complex FFT
    // then holds both spectra
    const raster = (l: ReturnType<typeof list>, cosT: number, sinT: number, re: Float64Array, im: Float64Array) => {
        re.fill(0);
        im.fill(0);
        for (let i = 0; i < l.n; i++) {
            if (l.wall[i] === 0 && l.free[i] === 0) continue;
            const u = (cosT * l.x[i] - sinT * l.y[i]) / c, v = (sinT * l.x[i] + cosT * l.y[i]) / c;
            const u0 = Math.floor(u), v0 = Math.floor(v);
            // outside the canvas: dropped, never wrapped
            if (u0 < -half || u0 >= half - 1 || v0 < -half || v0 >= half - 1) continue;
            const fu = u - u0, fv = v - v0;
            for (let k = 0; k < 4; k++) {
                const w = ((k & 1) ? fu : 1 - fu) * ((k >> 1) ? fv : 1 - fv);
                const at = ((v0 + (k >> 1) + N) % N) * N + ((u0 + (k & 1) + N) % N);
                re[at] += l.wall[i] * w;
                im[at] += l.free[i] * w;
            }
        }
        for (let i = 0; i < NN; i++) {
            if (re[i] > 1) re[i] = 1;
            // open floor right beside a wall does not count: a wall lands
            // half a cell off
            im[i] = re[i] > 0.05 ? 0 : Math.min(1, im[i]);
        }
    };
    // spectra of the two real fields packed into z = a + i b
    const split = (zr: Float64Array, zi: Float64Array, ar: Float64Array, ai: Float64Array, br: Float64Array, bi: Float64Array) => {
        for (let y = 0; y < N; y++) {
            const ny = (N - y) % N;
            for (let x = 0; x < N; x++) {
                const k = y * N + x, m = ny * N + (N - x) % N;
                ar[k] = (zr[k] + zr[m]) / 2; ai[k] = (zi[k] - zi[m]) / 2;
                br[k] = (zi[k] + zi[m]) / 2; bi[k] = (zr[m] - zr[k]) / 2;
            }
        }
    };

    const lm = list(M), lr = list(R);
    const zr = new Float64Array(NN), zi = new Float64Array(NN);
    const wr = new Float64Array(NN), wi = new Float64Array(NN), fr = new Float64Array(NN), fi = new Float64Array(NN);
    raster(lr, 1, 0, zr, zi);
    fft(zr, zi, false);
    split(zr, zi, wr, wi, fr, fi);
    // what the moving walls meet: reference walls minus its open floor; what
    // the moving open floor meets: reference walls, against
    const k1r = new Float64Array(NN), k1i = new Float64Array(NN), k2r = new Float64Array(NN), k2i = new Float64Array(NN);
    for (let i = 0; i < NN; i++) {
        k1r[i] = wr[i] - AGAINST * fr[i]; k1i[i] = wi[i] - AGAINST * fi[i];
        k2r[i] = -AGAINST * wr[i]; k2i[i] = -AGAINST * wi[i];
    }
    const or = new Float64Array(NN), oi = new Float64Array(NN);
    const found: Proposal[] = [];
    const steps = Math.round(360 / yawStep);
    for (let s = 0; s < steps; s++) {
        if (shouldAbort()) return null;
        onProgress(s / steps);
        const yaw = s * yawStep * Math.PI / 180;
        raster(lm, Math.cos(yaw), Math.sin(yaw), zr, zi);
        fft(zr, zi, false);
        split(zr, zi, wr, wi, fr, fi);
        // conj(moving) * reference: the sum over all cells for every shift
        for (let i = 0; i < NN; i++) {
            or[i] = wr[i] * k1r[i] + wi[i] * k1i[i] + fr[i] * k2r[i] + fi[i] * k2i[i];
            oi[i] = wr[i] * k1i[i] - wi[i] * k1r[i] + fr[i] * k2i[i] - fi[i] * k2r[i];
        }
        fft(or, oi, true);
        // the best local maxima of this rotation
        const top: { v: number, x: number, y: number }[] = [];
        for (let y = 0; y < N; y++) {
            const up = ((y + N - 1) % N) * N, down = ((y + 1) % N) * N, at = y * N;
            for (let x = 0; x < N; x++) {
                const v = or[at + x];
                if (top.length === PEAKS_PER_YAW && v <= top[PEAKS_PER_YAW - 1].v) continue;
                if (v < or[at + (x + N - 1) % N] || v < or[at + (x + 1) % N] || v < or[up + x] || v < or[down + x]) continue;
                top.push({ v, x, y });
                top.sort((p, q) => q.v - p.v);
                if (top.length > PEAKS_PER_YAW) top.pop();
            }
        }
        for (const t of top) {
            found.push({ yaw, score: t.v / NN, dx: (t.x > half ? t.x - N : t.x) * c, dy: (t.y > half ? t.y - N : t.y) * c });
        }
    }
    found.sort((a, b) => b.score - a.score);
    // one per place in pose space
    const out: Proposal[] = [];
    for (const f of found) {
        const dup = out.some((o) => {
            let da = Math.abs(o.yaw - f.yaw);
            da = Math.min(da, 2 * Math.PI - da);
            return da < 4 * Math.PI / 180 && Math.hypot(o.dx - f.dx, o.dy - f.dy) < 6 * c;
        });
        if (!dup) out.push(f);
        if (out.length === PROPOSALS) break;
    }
    return out;
};

// ---------------------------------------------------------------- a pose checked in 3D

// a piece of wall this big (voxels, in touching columns) standing in the other
// scan's open floor is no stray point but a wall where there is none: it
// counts this many times
const BLOCK_VOXELS = 30;
const BLOCK_WEIGHT = 10;

// wall points of a (moved by m) against b: on a wall of b facing the same
// way, or in b's open floor; blocked: those of them that stand there as a
// piece of wall
const wallsAgainst = (a: Upright, b: Upright, m: M4, tol: number) => {
    const P = transform(m, a.wallPts);
    // a pose may carry a scale: the normals turn only
    const agree = 0.8 * Math.hypot(m[0], m[1], m[2]);
    let match = 0;
    let conflict = 0;
    // conflicts per column of b
    const cells = new Map<number, number>();
    for (let i = 0; i < P.length / 3; i++) {
        const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
        const j = b.grid.nearest(x, y, z, tol);
        if (j >= 0 && b.kind[j] === 1) {
            const nx = a.wallNor[i * 3], ny = a.wallNor[i * 3 + 1], nz = a.wallNor[i * 3 + 2];
            const rx = m[0] * nx + m[4] * ny + m[8] * nz, ry = m[1] * nx + m[5] * ny + m[9] * nz, rz = m[2] * nx + m[6] * ny + m[10] * nz;
            const dot = rx * b.nor[j * 3] + ry * b.nor[j * 3 + 1] + rz * b.nor[j * 3 + 2];
            if ((a.wallSided[i] && b.sided[j] ? dot : Math.abs(dot)) > agree) {
                match++;
                continue;
            }
        }
        const key = columnKey(x, y, b.cell);
        const col = b.columns.get(key);
        if (col && col.free && z > col.floor + b.cell) {
            conflict++;
            cells.set(key, (cells.get(key) ?? 0) + 1);
        }
    }
    // pieces: columns that touch (also across a corner)
    let blocked = 0;
    if (conflict >= BLOCK_VOXELS) {
        const stack: number[] = [];
        cells.forEach((_, start) => {
            if ((cells.get(start) ?? -1) < 0) return;
            let voxels = 0;
            stack.push(start);
            while (stack.length) {
                const key = stack.pop() as number;
                const n = cells.get(key);
                if (n === undefined || n < 0) continue;
                voxels += n;
                // visited
                cells.set(key, -1);
                for (let dx = -1; dx <= 1; dx++) {
                    for (let dy = -1; dy <= 1; dy++) {
                        if (dx || dy) stack.push(key + dx * COLUMN_SPAN + dy);
                    }
                }
            }
            if (voxels >= BLOCK_VOXELS) blocked += voxels;
        });
    }
    return { match, conflict, blocked };
};

// height offset from the floors both scans see: the most frequent difference
const floorOffset = (M: Upright, R: Upright, m: M4) => {
    const c = M.cell;
    const bin = c / 2;
    const hist = new Map<number, number>();
    let count = 0;
    M.columns.forEach((col, key) => {
        if (!col.flat) return;
        const ix = Math.floor(key / COLUMN_SPAN + 0.5), iy = key - ix * COLUMN_SPAN;
        const x = (ix + 0.5) * c, y = (iy + 0.5) * c;
        const o = R.columns.get(columnKey(m[0] * x + m[4] * y + m[12], m[1] * x + m[5] * y + m[13], c));
        if (!o || !o.flat) return;
        const b = Math.round((o.floor - col.floor) / bin);
        hist.set(b, (hist.get(b) ?? 0) + 1);
        count++;
    });
    if (count < 5) return 0;
    let best = 0;
    let bestCount = -1;
    hist.forEach((n, b) => {
        const s = n + 0.5 * ((hist.get(b - 1) ?? 0) + (hist.get(b + 1) ?? 0));
        if (s > bestCount) {
            bestCount = s;
            best = b;
        }
    });
    return best * bin;
};

// fine alignment in the plan: turn and shift a (posed by m) so that its walls
// lie on the walls of b that face the same way. Unlike the ICP over all
// points it knows the two faces of a wall apart
const snap = (a: Upright, b: Upright, m: M4): M4 => {
    const tol = b.cell * 1.5;
    for (let round = 0; round < 8; round++) {
        const P = transform(m, a.wallPts);
        const rows: number[] = [];
        let cx = 0, cy = 0;
        for (let i = 0; i < P.length / 3; i++) {
            const x = P[i * 3], y = P[i * 3 + 1];
            const j = b.grid.nearest(x, y, P[i * 3 + 2], tol);
            if (j < 0 || b.kind[j] !== 1) continue;
            const nx = a.wallNor[i * 3], ny = a.wallNor[i * 3 + 1], nz = a.wallNor[i * 3 + 2];
            const rx = m[0] * nx + m[4] * ny + m[8] * nz, ry = m[1] * nx + m[5] * ny + m[9] * nz, rz = m[2] * nx + m[6] * ny + m[10] * nz;
            const qx = b.nor[j * 3], qy = b.nor[j * 3 + 1];
            const dot = rx * qx + ry * qy + rz * b.nor[j * 3 + 2];
            if ((a.wallSided[i] && b.sided[j] ? dot : Math.abs(dot)) < 0.8) continue;
            rows.push(x, y, qx, qy, qx * (b.pts[j * 3] - x) + qy * (b.pts[j * 3 + 1] - y));
            cx += x;
            cy += y;
        }
        const count = rows.length / 5;
        if (count < 30) break;
        cx /= count;
        cy /= count;
        // least squares over turn (about the centre of the pairs) and shift
        const A = [0, 0, 0, 0, 0, 0, 0, 0, 0];
        const B = [0, 0, 0];
        for (let r = 0; r < rows.length; r += 5) {
            const qx = rows[r + 2], qy = rows[r + 3];
            const j = [qy * (rows[r] - cx) - qx * (rows[r + 1] - cy), qx, qy];
            for (let u = 0; u < 3; u++) {
                B[u] += j[u] * rows[r + 4];
                for (let v = 0; v < 3; v++) A[u * 3 + v] += j[u] * j[v];
            }
        }
        // a corridor alone does not hold the pose along itself: damped
        const damp = 1e-3 * count;
        A[0] += damp * b.cell * b.cell; A[4] += damp; A[8] += damp;
        const det = A[0] * (A[4] * A[8] - A[5] * A[7]) - A[1] * (A[3] * A[8] - A[5] * A[6]) + A[2] * (A[3] * A[7] - A[4] * A[6]);
        if (!(Math.abs(det) > 1e-12)) break;
        const turn = (B[0] * (A[4] * A[8] - A[5] * A[7]) - A[1] * (B[1] * A[8] - A[5] * B[2]) + A[2] * (B[1] * A[7] - A[4] * B[2])) / det;
        const tx = (A[0] * (B[1] * A[8] - A[5] * B[2]) - B[0] * (A[3] * A[8] - A[5] * A[6]) + A[2] * (A[3] * B[2] - B[1] * A[6])) / det;
        const ty = (A[0] * (A[4] * B[2] - B[1] * A[7]) - A[1] * (A[3] * B[2] - B[1] * A[6]) + B[0] * (A[3] * A[7] - A[4] * A[6])) / det;
        const cs = Math.cos(turn), sn = Math.sin(turn);
        const d: M4 = [cs, sn, 0, 0, -sn, cs, 0, 0, 0, 0, 1, 0, cx + tx - (cs * cx - sn * cy), cy + ty - (sn * cx + cs * cy), 0, 1];
        m = mul4(d, m);
        if (Math.abs(turn) < 1e-5 && Math.hypot(tx, ty) < b.cell * 0.01) break;
    }
    return m;
};

const rate = (M: Upright, R: Upright, m: M4, tol: number) => {
    const a = wallsAgainst(M, R, m, tol), b = wallsAgainst(R, M, invertRigid(m), tol);
    const match = a.match + b.match, conflict = a.conflict + b.conflict;
    return { match, conflict, score: match - AGAINST * conflict - BLOCK_WEIGHT * (a.blocked + b.blocked) };
};

// poses that put the scan in the same place
const samePlace = (a: M4, b: M4, M: Upright) => {
    const r = M.diag / 2;
    let worst = 0;
    for (const [x, y] of [[r, 0], [-r, 0], [0, r], [0, -r]]) {
        const px = M.centre[0] + x, py = M.centre[1] + y;
        const d = Math.hypot(
            (a[0] - b[0]) * px + (a[4] - b[4]) * py + a[12] - b[12],
            (a[1] - b[1]) * px + (a[5] - b[5]) * py + a[13] - b[13],
            (a[2] - b[2]) * px + (a[6] - b[6]) * py + a[14] - b[14]
        );
        worst = Math.max(worst, d);
    }
    return worst < M.cell * 8;
};

// how many of the roughly rated poses get the ICP
const REFINED = 12;
// the best pose must beat the next by this factor, and at most this share of
// its walls may stand in open floor, to count as found
const CLEAR_MARGIN = 1.8;
// on the coarse canvas, which only stands when it is beyond doubt
const COARSE_MARGIN = 2;
const CLEAR_CONFLICT = 0.2;
// and it needs this many cells of wall on wall
const CLEAR_MATCH = 60;
// and what stands against it (a piece of wall in open floor above all) must
// leave this much of the match: the flat next door has the same outline
const CLEAR_SCORE = 0.75;

// ---------------------------------------------------------------- upright align

/**
 * Align `moving` onto `reference` (world-space xyz triples of splat centres)
 * from any starting pose, rigid, for scans that have a floor. An empty
 * candidate list means: not this kind of scene, or nothing found.
 */
const uprightAlign = (moving: Float32Array, reference: Float32Array, options: UprightOptions = {}): UprightResult => {
    const yawStep = options.yawStep ?? 1;
    const abort = options.shouldAbort ?? (() => false);
    const progress = options.onProgress ?? (() => {});
    const note = options.onNote ?? (() => {});
    const none = (skipped: string, aborted = false): UprightResult => ({ candidates: [], confident: false, cell: 0, skipped, aborted });
    if (moving.length < 300 || reference.length < 300) return none('too few points');

    const vm = verticalOf(moving, options.upHint ?? null);
    const vr = verticalOf(reference, options.upHint ?? null);
    if (!vm || !vr) return none('no flat surface');
    note(`vertical: moving ${vm.dir.map(v => v.toFixed(2)).join(' ')} (${(vm.share * 100).toFixed(0)} % of the flat surface${vm.signed ? '' : ', which end is up unknown'}), reference ${vr.dir.map(v => v.toFixed(2)).join(' ')} (${(vr.share * 100).toFixed(0)} %${vr.signed ? '' : ', unknown'})`);
    if (vm.share < 0.2 || vr.share < 0.2) return none('no floor');
    progress(0.03);

    const ur = toZ(vr.dir);
    const refUp = transform(ur, reference);
    const er = extentOf(refUp);
    // which way round the moving scan stands: both ways unless the data told
    const ways = vm.signed && vr.signed ? [false] : [false, true];

    // one search at a canvas of N cells; from..to: its share of the progress
    const search = (N: number, margin: number, from: number, to: number): UprightResult => {
        const step = (f: number) => progress(from + (to - from) * f);
        let rater: UprightResult['rate'];
        const all: (UprightCandidate & { way: number })[] = [];
        let cellUsed = 0;
        for (let w = 0; w < ways.length; w++) {
            const um = ways[w] ? mul4(FLIP, toZ(vm.dir)) : toZ(vm.dir);
            const movUp = transform(um, moving);
            const em = extentOf(movUp);
            // both floor plans side by side must fit the canvas
            const cell = (Math.hypot(em.hi[0] - em.lo[0], em.hi[1] - em.lo[1]) + Math.hypot(er.hi[0] - er.lo[0], er.hi[1] - er.lo[1])) / (N * 0.98);
            cellUsed = cell;
            const M = uprightOf(movUp, cell);
            const R = uprightOf(refUp, cell);
            if (M.wallPts.length < 90 || R.wallPts.length < 90) {
                note('no walls');
                continue;
            }
            const span = 1 / ways.length;
            const base = w * span;
            const proposals = sweep(M, R, N, yawStep, abort, f => step(base + span * 0.7 * f));
            if (!proposals) return none('', true);

            // pose of a proposal: turn about the moving centre, put it at the
            // reference centre plus the shift, lift it onto the shared floors
            const rough = proposals.map((p) => {
                const cs = Math.cos(p.yaw), sn = Math.sin(p.yaw);
                const m: M4 = [cs, sn, 0, 0, -sn, cs, 0, 0, 0, 0, 1, 0,
                    R.centre[0] + p.dx - (cs * M.centre[0] - sn * M.centre[1]),
                    R.centre[1] + p.dy - (sn * M.centre[0] + cs * M.centre[1]), 0, 1];
                m[14] = floorOffset(M, R, m);
                return { m, ...rate(M, R, m, cell * 1.5) };
            });
            rough.sort((a, b) => b.score - a.score);
            const refined: typeof rough = [];
            for (let i = 0; i < Math.min(REFINED, rough.length); i++) {
                if (abort()) return none('', true);
                step(base + span * (0.7 + 0.3 * i / REFINED));
                let m = rough[i].m;
                try {
                    const icp = refineAlignment(transform(m, M.pts), R.pts, { voxel: cell, maxError: cell * 4, levels: 2, iterations: 12, maxPoints: 20000 });
                    if (icp.improved) m = mul4(icp.matrix, m);
                } catch {
                    // no overlap from this pose: rated as it is
                }
                // the ICP may slide a pose out of its place (onto the far face
                // of a wall, for one): the best of the rough pose, the ICP's,
                // and either with its walls laid on the walls
                let best = { m: rough[i].m, ...rate(M, R, rough[i].m, cell) };
                for (const pose of [m, snap(M, R, rough[i].m), snap(M, R, m)]) {
                    const r = rate(M, R, pose, cell);
                    if (r.score > best.score) best = { m: pose, ...r };
                }
                refined.push(best);
            }
            refined.sort((a, b) => b.score - a.score);
            const distinct: typeof rough = [];
            for (const r of refined) if (!distinct.some(o => samePlace(o.m, r.m, M))) distinct.push(r);
            const back = invertRigid(ur);
            if (!rater) {
                const down = invertRigid(um);
                rater = (matrix: number[]) => rate(M, R, mul4(ur, mul4(matrix, down)), cell);
            }
            for (const d of distinct) {
                all.push({ matrix: mul4(back, mul4(d.m, um)), score: d.score, match: d.match, conflict: d.conflict, way: w });
            }
            note(`${ways[w] ? 'upside down' : 'upright'}: cell ${cell.toFixed(3)}, walls ${M.wallPts.length / 3} / ${R.wallPts.length / 3}, best ${distinct.slice(0, 3).map(d => `${d.score} (${d.match} on walls, ${d.conflict} in open floor)`).join(', ')}`);
        }
        all.sort((a, b) => b.score - a.score);
        // the same place found both ways round counts once
        const em = extentOf(moving);
        const corners = [0, 1, 2, 3, 4, 5, 6, 7].map(k => [k & 1 ? em.hi[0] : em.lo[0], k & 2 ? em.hi[1] : em.lo[1], k & 4 ? em.hi[2] : em.lo[2]]);
        const apart = (a: M4, b: M4) => Math.max(...corners.map(p => Math.hypot(
            (a[0] - b[0]) * p[0] + (a[4] - b[4]) * p[1] + (a[8] - b[8]) * p[2] + a[12] - b[12],
            (a[1] - b[1]) * p[0] + (a[5] - b[5]) * p[1] + (a[9] - b[9]) * p[2] + a[13] - b[13],
            (a[2] - b[2]) * p[0] + (a[6] - b[6]) * p[1] + (a[10] - b[10]) * p[2] + a[14] - b[14]
        )));
        const kept: typeof all = [];
        for (const c of all) if (!kept.some(k => apart(k.matrix, c.matrix) < Math.max(cellUsed * 12, em.diag * 0.04))) kept.push(c);
        const candidates = kept.slice(0, 4).map(({ matrix, score, match, conflict }) => ({ matrix, score, match, conflict }));
        const best = candidates[0];
        const confident = !!best && best.match >= CLEAR_MATCH && best.conflict <= best.match * CLEAR_CONFLICT && best.score >= best.match * CLEAR_SCORE &&
            (candidates.length < 2 || best.score >= candidates[1].score * margin);
        return { candidates, confident, cell: cellUsed, skipped: candidates.length ? '' : 'no walls', aborted: false, rate: rater };
    };

    // a coarse canvas first: quick, and enough for most places. Its result
    // stands only when it is beyond doubt; otherwise the fine canvas decides
    const stages = options.cells ? [options.cells] : [256, 512];
    let result = none('no walls');
    for (let s = 0; s < stages.length; s++) {
        const last = s === stages.length - 1;
        const from = s === 0 ? 0.05 : 0.25;
        const r = search(stages[s], last ? CLEAR_MARGIN : COARSE_MARGIN, from, last ? 1 : 0.25);
        if (r.aborted) return r;
        if (r.candidates.length || !result.candidates.length) result = r;
        note(`canvas ${stages[s]}: ${r.candidates.length ? (r.confident ? 'found' : 'not sure') : 'nothing'}`);
        if (r.confident) break;
    }
    progress(1);
    return result;
};

export { uprightAlign, verticalOf, CLEAR_MARGIN, CLEAR_CONFLICT, CLEAR_MATCH, CLEAR_SCORE };
export type { UprightOptions, UprightResult, UprightCandidate };
