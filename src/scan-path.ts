import {
    PRIMITIVE_LINES,
    SEMANTIC_COLOR,
    SEMANTIC_POSITION,
    Entity,
    Mat4,
    Mesh,
    MeshInstance,
    ShaderMaterial,
    Vec3
} from 'playcanvas';

import { readLayerData } from './analysis/splat-data';
import { EditOp } from './edit-ops';
import { Element, ElementType } from './element';
import { Events } from './events';
import { Scene } from './scene';
import { vertexShader, fragmentShader } from './shaders/debug-shader';
import { Splat } from './splat';

// The walked path of a scan, shown with its layer. XGRIDS / PortalCam
// projects keep it in project_data/poses.csv (time, x, y, z, qx, qy, qz, qw at
// 10 Hz), the LCC export in assets/poses.json ({ poses: [{ ts, T, R }] }).
// Both are in the scan's own frame - the frame the splat data is in - so the
// path is stored in layer-local coordinates and follows the layer's
// transform (XGRIDS preset, alignment, animation).

type ScanPath = {
    name: string,
    // layer-local x, y, z per sample
    points: Float32Array,
    visible: boolean
};

// parse poses.csv / poses.json (or any csv with t,x,y,z or x,y,z rows)
const parseScanPath = (filename: string, text: string): Float32Array | null => {
    const values: number[] = [];
    if (filename.toLowerCase().endsWith('.json')) {
        const json = JSON.parse(text);
        const poses = Array.isArray(json) ? json : (json.poses ?? json.fusionPoses ?? []);
        for (const pose of poses) {
            const t = pose.T ?? pose.position ?? pose.translation;
            if (Array.isArray(t) && t.length >= 3) values.push(+t[0], +t[1], +t[2]);
        }
    } else {
        for (const line of text.split(/\r?\n/)) {
            const cells = line.split(/[,;\s]+/).filter(c => c.length).map(Number);
            // header lines and junk are skipped
            if (cells.length < 3 || cells.some(c => !Number.isFinite(c))) continue;
            // 3 columns: x y z; otherwise the first column is the timestamp
            const o = cells.length === 3 ? 0 : 1;
            values.push(cells[o], cells[o + 1], cells[o + 2]);
        }
    }
    return values.length >= 6 ? new Float32Array(values) : null;
};

const pathLength = (points: Float32Array) => {
    let length = 0;
    for (let i = 3; i < points.length; i += 3) {
        length += Math.hypot(points[i] - points[i - 3], points[i + 1] - points[i - 2], points[i + 2] - points[i - 1]);
    }
    return length;
};

// add, replace or remove a layer's path as one undo step
class ScanPathOp implements EditOp {
    name = 'scanPath';
    constructor(private paths: Map<Splat, ScanPath>, private splat: Splat, private before: ScanPath | null, private after: ScanPath | null, private changed: (splat: Splat) => void) {}

    private set(path: ScanPath | null) {
        if (path) this.paths.set(this.splat, path);
        else this.paths.delete(this.splat);
        this.changed(this.splat);
    }

    do() {
        this.set(this.after);
    }

    undo() {
        this.set(this.before);
    }
}

// path lines in the editor viewport only (overlay, never in a render export)
class ScanPathGizmos extends Element {
    entity: Entity;
    mesh: Mesh;
    meshInstance: MeshInstance;
    dirty = true;
    paths: Map<Splat, ScanPath>;

    constructor(paths: Map<Splat, ScanPath>) {
        super(ElementType.debug);
        this.paths = paths;
    }

    add() {
        const scene = this.scene;
        const material = new ShaderMaterial({
            uniqueName: 'scanPathMaterial',
            attributes: {
                vertex_position: SEMANTIC_POSITION,
                vertex_color: SEMANTIC_COLOR
            },
            vertexWGSL: vertexShader,
            fragmentWGSL: fragmentShader
        });
        // drawn over the splats (they would hide a path inside a room), in
        // the gizmo layer which render exports switch off
        material.depthWrite = false;
        material.depthTest = false;
        material.update();

        this.mesh = new Mesh(scene.graphicsDevice);
        this.mesh.primitive[0] = { baseVertex: 0, type: PRIMITIVE_LINES, base: 0, count: 0 };
        this.meshInstance = new MeshInstance(this.mesh, material, null);
        this.meshInstance.cull = false;

        this.entity = new Entity('scanPaths');
        this.entity.addComponent('render', {
            meshInstances: [this.meshInstance],
            layers: [scene.gizmoLayer.id]
        });
        scene.app.root.addChild(this.entity);

        const markDirty = () => {
            this.dirty = true;
            scene.forceRender = true;
        };
        ['scanPath.changed', 'splat.moved', 'splat.visibility', 'scene.elementRemoved', 'scene.boundChanged'].forEach(name => scene.events.on(name, markDirty));
    }

    destroy() {
        this.entity?.destroy();
    }

    onPreRender() {
        if (this.dirty) {
            this.dirty = false;
            this.rebuild();
        }
        this.entity.enabled = this.scene.camera.renderOverlays && this.mesh.primitive[0].count > 0;
    }

    private rebuild() {
        const positions: number[] = [];
        const colors: number[] = [];
        const p = new Vec3();
        const q = new Vec3();
        const bound = this.scene.bound;
        const size = Math.max(0.05, (bound ? bound.halfExtents.length() : 1) * 0.015);

        const line = (a: Vec3, b: Vec3, c: number[]) => {
            positions.push(a.x, a.y, a.z, b.x, b.y, b.z);
            colors.push(...c, ...c);
        };
        // cross at a world point
        const cross = (at: Vec3, s: number, c: number[]) => {
            for (const [dx, dy, dz] of [[s, 0, 0], [0, s, 0], [0, 0, s]]) {
                line(new Vec3(at.x - dx, at.y - dy, at.z - dz), new Vec3(at.x + dx, at.y + dy, at.z + dz), c);
            }
        };

        // path blue, start magenta, end white
        const blue = [90, 169, 230, 255];
        this.paths.forEach((path, splat) => {
            if (!path.visible || !splat.visible || !this.scene.elements.includes(splat)) return;
            const m = splat.entity.getWorldTransform();
            const pts = path.points;
            const at = (i: number, out: Vec3) => m.transformPoint(out.set(pts[i], pts[i + 1], pts[i + 2]), out);
            at(0, p);
            for (let i = 3; i < pts.length; i += 3) {
                at(i, q);
                line(p, q, blue);
                p.copy(q);
            }
            cross(at(0, new Vec3()), size, [194, 14, 126, 255]);
            cross(at(pts.length - 3, new Vec3()), size, [255, 255, 255, 255]);
        });

        if (positions.length === 0) {
            this.mesh.primitive[0].count = 0;
            return;
        }
        this.mesh.setPositions(positions);
        this.mesh.setColors32(new Uint8Array(colors));
        this.mesh.update(PRIMITIVE_LINES);
    }
}

const registerScanPathEvents = (events: Events, scene: Scene) => {
    const paths = new Map<Splat, ScanPath>();
    const changed = (splat: Splat) => events.fire('scanPath.changed', splat);

    scene.add(new ScanPathGizmos(paths));

    // a removed layer keeps its path in the map: undoing the removal brings
    // the same splat back, and the gizmo only draws layers in the scene

    const set = (splat: Splat, path: ScanPath | null) => {
        const before = paths.get(splat) ?? null;
        events.fire('edit.add', new ScanPathOp(paths, splat, before, path, changed));
    };

    events.function('scanPath.get', (splat: Splat) => paths.get(splat) ?? null);
    events.function('scanPath.length', (splat: Splat) => {
        const path = paths.get(splat);
        return path ? pathLength(path.points) : 0;
    });

    // load a path file onto a layer; false if the file holds no path
    events.function('scanPath.load', async (splat: Splat, file: { filename: string, contents?: File, url?: string }) => {
        const text = file.contents ? await file.contents.text() : await (await fetch(file.url)).text();
        const points = parseScanPath(file.filename, text);
        if (!points) return false;
        set(splat, { name: file.filename.split(/[\\/]/).pop(), points, visible: true });
        return true;
    });

    events.on('scanPath.remove', (splat: Splat) => {
        if (paths.has(splat)) set(splat, null);
    });

    // visibility is a view setting like the layer eye: no undo step
    events.on('scanPath.setVisible', (splat: Splat, visible: boolean) => {
        const path = paths.get(splat);
        if (!path || path.visible === visible) return;
        path.visible = visible;
        changed(splat);
    });

    // Select the layer's splats farther than (or within) maxDist of its path.
    // horizontal: measure in the ground plane (world Y up), so floor and
    // ceiling above a walked spot count as near
    events.function('scanPath.selectByDistance', async (splat: Splat, maxDist: number, far: boolean, horizontal: boolean) => {
        const path = paths.get(splat);
        if (!path || !(maxDist > 0)) return 0;

        // path densified in world space, hashed into cells of maxDist
        const m: Mat4 = splat.entity.getWorldTransform();
        const step = Math.max(0.01, Math.min(maxDist / 2, 0.1));
        const cell = maxDist;
        const grid = new Map<string, number[]>();
        const key = (x: number, y: number, z: number) => `${Math.floor(x / cell)},${horizontal ? 0 : Math.floor(y / cell)},${Math.floor(z / cell)}`;
        const a = new Vec3();
        const b = new Vec3();
        const pts = path.points;
        const addPoint = (x: number, y: number, z: number) => {
            const k = key(x, y, z);
            const list = grid.get(k);
            if (list) list.push(x, y, z);
            else grid.set(k, [x, y, z]);
        };
        m.transformPoint(a.set(pts[0], pts[1], pts[2]), a);
        addPoint(a.x, a.y, a.z);
        for (let i = 3; i < pts.length; i += 3) {
            m.transformPoint(b.set(pts[i], pts[i + 1], pts[i + 2]), b);
            const n = Math.ceil(a.distance(b) / step);
            for (let s = 1; s <= n; s++) {
                const t = s / n;
                addPoint(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t);
            }
            a.copy(b);
        }

        const data = await readLayerData(splat);
        const p = data.positions;
        const max2 = maxDist * maxDist;
        const mask = new Uint8Array(splat.instances.count);
        let count = 0;
        for (let i = 0; i < data.instances.length; i++) {
            const x = p[i * 3], y = p[i * 3 + 1], z = p[i * 3 + 2];
            const cx = Math.floor(x / cell), cy = horizontal ? 0 : Math.floor(y / cell), cz = Math.floor(z / cell);
            let near = false;
            for (let dx = -1; dx <= 1 && !near; dx++) {
                for (let dy = horizontal ? 0 : -1; dy <= (horizontal ? 0 : 1) && !near; dy++) {
                    for (let dz = -1; dz <= 1 && !near; dz++) {
                        const list = grid.get(`${cx + dx},${cy + dy},${cz + dz}`);
                        if (!list) continue;
                        for (let j = 0; j < list.length; j += 3) {
                            const ex = list[j] - x, ez = list[j + 2] - z;
                            const ey = horizontal ? 0 : list[j + 1] - y;
                            if (ex * ex + ey * ey + ez * ez <= max2) {
                                near = true;
                                break;
                            }
                        }
                    }
                }
            }
            if (near !== far) {
                mask[data.instances[i]] = 255;
                count++;
            }
        }

        if (events.invoke('selection') !== splat) events.fire('selection', splat);
        events.fire('select.mask', 'set', mask);
        return count;
    });

    // project files: stored with the layer, rounded to the millimetre
    events.function('scanPath.serialize', (splat: Splat) => {
        const path = paths.get(splat);
        if (!path) return undefined;
        return { name: path.name, visible: path.visible, points: Array.from(path.points, v => Math.round(v * 1000) / 1000) };
    });

    events.function('scanPath.deserialize', (splat: Splat, doc: any) => {
        if (doc?.points?.length >= 6) {
            paths.set(splat, { name: doc.name ?? 'poses.csv', visible: doc.visible !== false, points: new Float32Array(doc.points) });
        } else {
            paths.delete(splat);
        }
        changed(splat);
    });
};

// file names the importer treats as scan paths rather than models
const isScanPathFile = (filename: string) => {
    const name = filename.toLowerCase().split(/[\\/]/).pop();
    return name.endsWith('.csv') || name === 'poses.json';
};

export { registerScanPathEvents, isScanPathFile, parseScanPath, ScanPath };
