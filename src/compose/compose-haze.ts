// Scan composition: blur haze over another scan's surface.
//
// The far rim of a scan is made of few, huge splats (metres long). Where
// another scan walked there, they hang as soft blobs on and over its clean
// surface. The duplicate test (compose-dedupe-core.ts) does not see them: a
// blob lies as far off the surface as it is large, far beyond the 'same
// surface' distance, and its cell holds nothing of the other scan.
// Königsplatz (19.2 + 14.7 M splats): after the blurry areas and the
// duplicate clean-up, 2 446 splats of one scan still covered the lawn in
// front of the Glyptothek the other scan shows cleanly (footprints 12-90 cm,
// median 33 cm; the centres a median 1.1 m over that lawn, which is itself
// made of 6 cm splats).
//
// A splat of scan X is haze over scan Y when Y's surface fills the place:
// within the splat's reach (reach x its footprint, at least 3 cells) Y's
// opaque splats cover at least fill x the area of a full disc of that
// radius. A plane through the splat does, a plane it hovers over does up to
// about 0.85 x the reach; thin branches or a single wall beside it do not. So
// nothing goes where Y would leave a hole. And one of:
// 1. coarse: the splat's footprint is at least ratio x the mean footprint of
//    that surface of Y (4: two octaves);
// 2. among coarse: it is at least near x coarser (2) and what X shows around
//    it (area-weighted, so the large splats count) is ratio x coarser;
// 3. hovering: it is at least hover x coarser (1.5) and Y has nothing where
//    its centre is (within core x its footprint): Y shows a clean surface
//    and free space over it, X a soft blob in that space.
// 4. outnumbered: it is at least hover x coarser and Y has crowd x (10) as
//    many splats within the reach: X is hardly there at all.
// In every case Y must have dense x (3) as many splats there as X: the place
// belongs to the scan that is dense there.
// Scans that are about equally fine never lose anything here (twins: 0).
//
// Y's surface is summed up in a pyramid of doubling cells; a splat asks the
// level that holds its reach in 3 cells, and there a cell counts at most its
// own face (cells of 10 cm alone would miss a lawn made of 6 cm splats: half
// of them are empty).
//
// Pure typed-array code for the analysis worker and node. Deterministic.

type HazeScan = {
    // world centres, xyz per row
    positions: Float32Array,
    // footprint sigma in world units (sqrt of the two largest scales)
    footprint: Float32Array,
    // round(alpha * 255)
    opacity: Uint8Array
};

type HazeOptions = {
    // finest cell (world units; 0.1 m)
    cell: number,
    // largest reach (world units; 8 m)
    maxReach: number,
    // reach of a splat as a multiple of its footprint (default 6)
    reach?: number,
    // share of a full disc Y's surface must fill (default 0.25)
    fill?: number,
    // rule 1: how much coarser than Y's surface (default 4)
    ratio?: number,
    // rule 2: how much coarser the splat itself must be (default 2)
    near?: number,
    // rule 3: how much coarser a hovering splat must be (default 1.5), the
    // radius around its centre that must be free of Y as a multiple of its
    // footprint (default 0.25, at least 2 cells), and the share of a disc of
    // that radius Y may still cover there (default 0.05)
    hover?: number,
    core?: number,
    coreFill?: number,
    // Y must have at least this many times X's splats (opacity sum) within
    // the reach: the place belongs to the scan that is dense there (default
    // 3). Without it a scan's large splat would count as haze over the other
    // scan's layer of smaller blobs
    dense?: number,
    // rule 4: a splat hover x coarser goes too where Y has this many times
    // X's splats (default 10): X is hardly there at all
    crowd?: number,
    // for tests: per scan, per row why a tested row stays (1 Y does not fill
    // the place, 2 not coarser, 3 Y not denser, 4 no rule) or goes (5)
    trace?: Uint8Array[],
    onProgress?: (fraction: number) => void
};

type HazeResult = {
    // per scan, per row: 1 = haze over another scan's surface
    remove: Uint8Array[],
    removed: number[]
};

// opacity byte from which a splat is part of a surface (alpha 0.2)
const OPAQUE = 51;
// margin cells around the grid so neighbour keys never wrap
const M = 4;

type Level = {
    size: number,
    nx: number,
    ny: number,
    index: Map<number, number>,
    // per cell: splat area, area x mean ln footprint (the mean weighted by
    // opacity: how fine the surface is), sum of area x ln footprint (what one
    // sees there: the large splats cover most of the view)
    area: Float64Array,
    fine: Float64Array,
    look: Float64Array,
    // sum of opacity: how many splats make the surface
    count: Float64Array
};

// skip: per scan, per row: 1 = already gone (neither surface nor tested)
const hazeOver = (scans: HazeScan[], skip: Uint8Array[] | null, options: HazeOptions): HazeResult => {
    const n = scans.length;
    const result: HazeResult = {
        remove: scans.map(s => new Uint8Array(s.opacity.length)),
        removed: scans.map(() => 0)
    };
    const c0 = options.cell;
    if (n < 2 || !(c0 > 0)) return result;
    const reach = options.reach ?? 6;
    const fill = options.fill ?? 0.25;
    const lnRatio = Math.log(options.ratio ?? 4);
    const lnNear = Math.log(options.near ?? 2);
    const lnHover = Math.log(options.hover ?? 1.5);
    const core = options.core ?? 0.25;
    const coreFill = options.coreFill ?? 0.05;
    const dense = options.dense ?? 3;
    const crowd = options.crowd ?? 10;
    const trace = options.trace;
    const lnLeast = Math.min(lnRatio, lnNear, lnHover);
    const dMin = 3 * c0;
    const dMax = Math.max(dMin, options.maxReach);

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

    // levels until a cell holds a third of the largest reach
    let levels = 1;
    while (c0 * 2 ** (levels - 1) < dMax / 3) levels++;
    const dims = (l: number) => {
        const c = c0 * 2 ** l;
        return [c, Math.floor((max[0] - min[0]) / c) + 2 * M + 2, Math.floor((max[1] - min[1]) / c) + 2 * M + 2, Math.floor((max[2] - min[2]) / c) + 2 * M + 2];
    };
    {
        const [, nx, ny, nz] = dims(0);
        if (nx * ny * nz > 2 ** 52) return result;
    }

    // the surface of every scan, level by level
    const surface: Level[][] = scans.map((s, x) => {
        const [c, nx, ny] = dims(0);
        const index = new Map<number, number>();
        const area: number[] = [];
        const weight: number[] = [];
        const logs: number[] = [];
        const look: number[] = [];
        const p = s.positions;
        const gone = skip ? skip[x] : null;
        const rows = s.opacity.length;
        for (let r = 0; r < rows; r++) {
            if (s.opacity[r] < OPAQUE || (gone && gone[r])) continue;
            const f = s.footprint[r];
            if (!(f > 0)) continue;
            const key = Math.floor((p[r * 3] - min[0]) / c) + M + nx * (Math.floor((p[r * 3 + 1] - min[1]) / c) + M + ny * (Math.floor((p[r * 3 + 2] - min[2]) / c) + M));
            let ci = index.get(key);
            if (ci === undefined) {
                ci = area.length;
                index.set(key, ci);
                area.push(0);
                weight.push(0);
                logs.push(0);
                look.push(0);
            }
            const a = s.opacity[r] / 255;
            const lf = Math.log(f);
            const ar = a * 2 * Math.PI * f * f;
            area[ci] += ar;
            weight[ci] += a;
            logs[ci] += a * lf;
            look[ci] += ar * lf;
        }
        const cells = area.length;
        const base: Level = { size: c, nx, ny, index, area: Float64Array.from(area), fine: new Float64Array(cells), look: Float64Array.from(look), count: Float64Array.from(weight) };
        for (let i = 0; i < cells; i++) base.fine[i] = area[i] * logs[i] / weight[i];
        const out = [base];
        for (let l = 1; l < levels; l++) {
            const below = out[l - 1];
            const [cl, lx, ly] = dims(l);
            const idx = new Map<number, number>();
            const ar: number[] = [];
            const fi: number[] = [];
            const lo: number[] = [];
            const co: number[] = [];
            const bx = below.nx, by = below.ny;
            for (const [key, ci] of below.index) {
                const kx = key % bx, rest = (key - kx) / bx, ky = rest % by, kz = (rest - ky) / by;
                // cell coordinates without the margin, halved, margin again
                const up = ((kx - M) >> 1) + M + lx * (((ky - M) >> 1) + M + ly * (((kz - M) >> 1) + M));
                let ui = idx.get(up);
                if (ui === undefined) {
                    ui = ar.length;
                    idx.set(up, ui);
                    ar.push(0);
                    fi.push(0);
                    lo.push(0);
                    co.push(0);
                }
                co[ui] += below.count[ci];
                ar[ui] += below.area[ci];
                fi[ui] += below.fine[ci];
                lo[ui] += below.look[ci];
            }
            out.push({ size: cl, nx: lx, ny: ly, index: idx, area: Float64Array.from(ar), fine: Float64Array.from(fi), look: Float64Array.from(lo), count: Float64Array.from(co) });
        }
        options.onProgress?.(0.4 * (x + 1) / n);
        return out;
    });

    // the finest surface any scan has: no splat below the least ratio x that
    // can be haze
    let finest = Infinity;
    for (const levelsOf of surface) {
        const b = levelsOf[0];
        for (let i = 0; i < b.area.length; i++) {
            if (b.area[i] > 0) {
                const f = b.fine[i] / b.area[i];
                if (f < finest) finest = f;
            }
        }
    }
    if (!(finest < Infinity)) return result;

    // sums over the cells whose centre lies within d (plus half a cell) of a
    // point, on the level that holds d in 3 cells: the area (a cell counts
    // at most its face), and with it the fineness and the look
    let sumArea = 0, sumFine = 0, sumLook = 0, sumCount = 0;
    const ball = (levelsOf: Level[], px: number, py: number, pz: number, d: number) => {
        let l = 0;
        while (l < levels - 1 && c0 * 2 ** l < d / 3) l++;
        const lv = levelsOf[l];
        const c = lv.size;
        const gx = (px - min[0]) / c, gy = (py - min[1]) / c, gz = (pz - min[2]) / c;
        const cx = Math.floor(gx), cy = Math.floor(gy), cz = Math.floor(gz);
        const R = Math.ceil(d / c);
        const lim = (d / c + 0.5) ** 2;
        const face = c * c;
        sumArea = 0;
        sumFine = 0;
        sumLook = 0;
        sumCount = 0;
        for (let dz = -R; dz <= R; dz++) {
            const ez = cz + dz + 0.5 - gz;
            for (let dy = -R; dy <= R; dy++) {
                const ey = cy + dy + 0.5 - gy;
                const e2 = ez * ez + ey * ey;
                if (e2 > lim) continue;
                const rowKey = lv.nx * (cy + dy + M + lv.ny * (cz + dz + M));
                for (let dx = -R; dx <= R; dx++) {
                    const ex = cx + dx + 0.5 - gx;
                    if (e2 + ex * ex > lim) continue;
                    const ci = lv.index.get(cx + dx + M + rowKey);
                    if (ci !== undefined) {
                        const a = lv.area[ci];
                        const w = a < face ? 1 : face / a;
                        sumArea += a * w;
                        sumFine += lv.fine[ci] * w;
                        sumLook += lv.look[ci] * w;
                        sumCount += lv.count[ci];
                    }
                }
            }
        }
    };

    for (let x = 0; x < n; x++) {
        const s = scans[x];
        const p = s.positions;
        const gone = skip ? skip[x] : null;
        const rows = s.opacity.length;
        const remove = result.remove[x];
        for (let r = 0; r < rows; r++) {
            if ((r & 0xfffff) === 0) options.onProgress?.(0.4 + 0.6 * (x + r / rows) / n);
            if (gone && gone[r]) continue;
            const f = s.footprint[r];
            if (!(f > 0)) continue;
            const lf = Math.log(f);
            if (lf - finest < lnLeast) continue;
            let d = reach * f;
            if (d < dMin) d = dMin;
            if (d > dMax) d = dMax;
            const px = p[r * 3], py = p[r * 3 + 1], pz = p[r * 3 + 2];
            const need = fill * Math.PI * d * d;
            // X around the splat: how many splats, and what they show (asked
            // only when another scan fills the place)
            let ownCount = -1, seen = lf;
            let why = 0;
            for (let y = 0; y < n; y++) {
                if (y === x) continue;
                ball(surface[y], px, py, pz, d);
                if (sumArea < need) {
                    if (why < 1) why = 1;
                    continue;
                }
                const gap = lf - sumFine / sumArea;
                if (gap < lnLeast) {
                    if (why < 2) why = 2;
                    continue;
                }
                const mean = lf - gap;
                const count = sumCount;
                if (ownCount < 0) {
                    ball(surface[x], px, py, pz, d);
                    ownCount = sumCount;
                    if (sumArea > 0 && sumLook / sumArea > lf) seen = sumLook / sumArea;
                }
                // the place is Y's: it has clearly more splats there
                if (count < dense * ownCount) {
                    if (why < 3) why = 3;
                    continue;
                }
                let haze = gap >= lnRatio || (gap >= lnNear && seen - mean >= lnRatio) || (gap >= lnHover && count >= crowd * ownCount);
                if (!haze && gap >= lnHover) {
                    let e = core * f;
                    if (e < 2 * c0) e = 2 * c0;
                    ball(surface[y], px, py, pz, e);
                    haze = sumArea < coreFill * Math.PI * e * e;
                }
                if (haze) {
                    remove[r] = 1;
                    result.removed[x]++;
                    why = 5;
                    break;
                }
                why = 4;
            }
            if (trace) trace[x][r] = why;
        }
    }
    options.onProgress?.(1);
    return result;
};

export { hazeOver, type HazeScan, type HazeOptions, type HazeResult };
