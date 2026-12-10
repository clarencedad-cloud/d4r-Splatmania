import type { DedupeOptions, DedupeResult } from './compose-dedupe-core';
import { runAnalysis } from '../analysis/analysis-client';
import { readLayerCompact, type CompactData } from '../analysis/splat-data';
import { HideRangesOp, MultiOp } from '../edit-ops';
import { Events } from '../events';
import { IndexRanges } from '../index-ranges';
import type { ScanPath } from '../scan-path';
import type { Splat } from '../splat';

// "Doppelte Flächen bereinigen" of the compose wizard: reads the scans, lets
// the analysis worker find the surfaces more than one scan shows and which
// scan is better where (compose-dedupe-core.ts), and hides the redundant
// splats in one undo step. A scan's walked path (src/scan-path.ts) joins the
// decision when every scan has one.

// in metres; divided by the scene's metres per unit
const BLOCK_M = 0.5;
const MIN_DISTANCE_M = 0.3;
const SIGHT_CELL_M = 0.1;
const SIGHT_RANGE_M = 6;
const SIGHT_BEYOND_M = 8;
// blur haze over another scan's surface (compose-haze.ts)
const HAZE_CELL_M = 0.1;
const HAZE_REACH_M = 8;

type DedupeOutcome = {
    scans: Splat[],
    // splats per scan before, hidden by this run, of those: seen through
    totals: number[],
    removed: number[],
    seenThrough: number[],
    // of those: blur haze on and over another scan's surface
    haze: number[],
    // regions with a double surface and how many each scan won
    blocks: number,
    wins: number[],
    usedPath: boolean
};

const worldPath = (events: Events, splat: Splat): Float32Array | null => {
    const path = events.invoke('scanPath.get', splat) as ScanPath | null;
    if (!path || path.points.length < 6) return null;
    const m = splat.entity.getWorldTransform().data;
    const p = path.points;
    const out = new Float32Array(p.length);
    for (let i = 0; i < p.length; i += 3) {
        const x = p[i], y = p[i + 1], z = p[i + 2];
        out[i] = x * m[0] + y * m[4] + z * m[8] + m[12];
        out[i + 1] = x * m[1] + y * m[5] + z * m[9] + m[13];
        out[i + 2] = x * m[2] + y * m[6] + z * m[10] + m[14];
    }
    return out;
};

const hasPath = (events: Events, splat: Splat) => {
    const path = events.invoke('scanPath.get', splat) as ScanPath | null;
    return !!path && path.points.length >= 6;
};

// toleranceM: surfaces closer than this are the same one (metres)
const dedupeLayers = async (events: Events, scans: Splat[], toleranceM: number, metersPerUnit: number, onProgress?: (fraction: number) => void): Promise<DedupeOutcome | null> => {
    if (scans.length < 2) return null;
    const unit = 1 / (metersPerUnit > 0 ? metersPerUnit : 1);
    const rows: CompactData[] = [];
    const counts = scans.map(s => s.instances.count);
    for (let k = 0; k < scans.length; k++) {
        const data = await readLayerCompact(scans[k], { onProgress: f => onProgress?.(0.2 * (k + f) / scans.length) });
        rows.push(data);
    }
    const options: DedupeOptions = {
        tolerance: toleranceM * unit,
        block: BLOCK_M * unit,
        minDistance: MIN_DISTANCE_M * unit,
        pathWeight: 1,
        sightCell: SIGHT_CELL_M * unit,
        sightRange: SIGHT_RANGE_M * unit,
        sightBeyond: SIGHT_BEYOND_M * unit
    };
    const payload = {
        scans: rows.map((d, k) => ({ positions: d.positions, footprint: d.footprint, opacity: d.opacity, path: worldPath(events, scans[k]) })),
        options,
        haze: { cell: HAZE_CELL_M * unit, maxReach: HAZE_REACH_M * unit }
    };
    const result = await runAnalysis<DedupeResult>('compose-dedupe', payload, [], p => onProgress?.(0.2 + 0.8 * p));

    // the scans must be as they were read
    if (scans.some((s, k) => s.instances.count !== counts[k])) return null;
    const ops: HideRangesOp[] = [];
    scans.forEach((splat, k) => {
        if (!result.removed[k]) return;
        const hit = new Uint8Array(splat.instances.count);
        const remove = result.remove[k];
        const instances = rows[k].instances;
        const flags = splat.instances.flags;
        for (let r = 0; r < remove.length; r++) {
            // still unhidden (HideRangesOp takes only those)
            if (remove[r] && !(flags[instances[r]] & 2)) hit[instances[r]] = 1;
        }
        const ranges = IndexRanges.fromPredicate(hit.length, i => hit[i] === 1);
        if (!ranges.empty) ops.push(new HideRangesOp(splat, ranges));
    });
    if (ops.length) {
        const op = new MultiOp(ops);
        op.name = 'composeDedupe';
        events.fire('edit.add', op);
    }
    return {
        scans,
        totals: counts,
        removed: result.removed,
        seenThrough: result.seenThrough,
        haze: result.haze ?? scans.map(() => 0),
        blocks: result.blocks,
        wins: result.wins,
        usedPath: result.usedPath
    };
};

export { dedupeLayers, hasPath, type DedupeOutcome };
