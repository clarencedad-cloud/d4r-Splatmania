/* eslint-disable no-await-in-loop */
// Project zip beyond 4 GiB: write one to disk, read it back.
// usage: node scripts/test-zip64.mjs <empty scratch dir>   (needs ~5.5 GB)
import fs from 'node:fs';
import path from 'node:path';

import { ZipReadFileSystem } from '@playcanvas/splat-transform';

import { Zip64FileSystem, Zip64ReadFileSystem } from '../src/io/zip64.ts';

const dir = process.argv[2];
if (!dir) throw new Error('scratch dir missing');

const fileWriter = (file) => {
    const fd = fs.openSync(file, 'w');
    let bytesWritten = 0;
    return {
        write: (data) => {
            fs.writeSync(fd, data);
            bytesWritten += data.length;
            return Promise.resolve();
        },
        close: () => Promise.resolve(fs.closeSync(fd)),
        get bytesWritten() {
            return bytesWritten;
        }
    };
};

const fileSource = (file) => {
    const fd = fs.openSync(file, 'r');
    return {
        size: fs.statSync(file).size,
        seekable: true,
        read: (start, end) => {
            let at = start;
            return {
                // fills the target, returns the bytes read (0 at the end)
                pull: (target) => {
                    const n = Math.min(target.length, end - at);
                    if (n > 0) fs.readSync(fd, target, 0, n, at);
                    at += n;
                    return Promise.resolve(n);
                },
                readAll: () => {
                    const data = new Uint8Array(end - at);
                    fs.readSync(fd, data, 0, data.length, at);
                    at = end;
                    return Promise.resolve(data);
                },
                close: () => {}
            };
        },
        close: () => fs.closeSync(fd)
    };
};

// deterministic filler: byte = f(position, seed)
const chunk = new Uint8Array(8 << 20);
const fill = (seed, position) => {
    for (let i = 0; i < chunk.length; i++) chunk[i] = ((position + i) * 31 + seed) & 0xff;
};

const build = async (file, parts) => {
    const zip = new Zip64FileSystem(fileWriter(file));
    for (const [name, size, seed] of parts) {
        const w = await zip.createWriter(name);
        for (let p = 0; p < size; p += chunk.length) {
            fill(seed, p);
            await w.write(chunk.subarray(0, Math.min(chunk.length, size - p)));
        }
        await w.close();
    }
    await zip.close();
};

let failed = 0;
const check = (ok, text) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${text}`);
    if (!ok) failed++;
};

const verify = async (Reader, file, parts, label) => {
    const zip = new Reader(fileSource(file));
    const names = await zip.list();
    check(names.join() === parts.map(p => p[0]).join(), `${label}: names`);
    for (const [name, size, seed] of parts) {
        const entry = await zip.getEntry(name);
        check(entry.uncompressedSize === size, `${label}: size of ${name}`);
        const source = await zip.createSource(name);
        // the first and the last bytes of the entry
        for (const at of [0, Math.max(0, size - 1000)]) {
            const n = Math.min(1000, size - at);
            const s = source.read(at, at + n);
            const data = await s.readAll();
            s.close();
            let same = data.length === n;
            for (let i = 0; i < n && same; i++) same = data[i] === (((at + i) * 31 + seed) & 0xff);
            check(same, `${label}: bytes of ${name} at ${at}`);
        }
    }
    zip.close();
};

const GiB = 1024 ** 3;
const small = [['document.json', 1234, 1], ['resource_0.ply', 5 << 20, 2], ['instances_0.bin', 4321, 3]];
const large = [['document.json', 1234, 1], ['resource_0.ply', 3 * GiB + 77, 2], ['resource_1.ply', 2 * GiB + 5, 3], ['instances_1.bin', 4321, 4]];

const smallFile = path.join(dir, 'small.ssproj');
const largeFile = path.join(dir, 'large.ssproj');
await build(smallFile, small);
await verify(Zip64ReadFileSystem, smallFile, small, 'small, new reader');
// a small project must still open in versions without the new reader
await verify(ZipReadFileSystem, smallFile, small, 'small, old reader');
await build(largeFile, large);
check(fs.statSync(largeFile).size > 5 * GiB, 'large file is over 5 GiB');
await verify(Zip64ReadFileSystem, largeFile, large, 'large, new reader');

console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
