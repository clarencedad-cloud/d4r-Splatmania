import { ZipReadFileSystem, type FileSystem, type ReadSource, type Writer } from '@playcanvas/splat-transform';

// Project files (.ssproj) are store-only zips. The library's zip writer and
// reader stop at 4 GiB (no zip64), which a project with a few large scans
// passes. These two do the same job without the limit:
//
// - Zip64FileSystem streams entries like the library's ZipFileSystem. Every
//   local header carries the zip64 extra field (sizes follow in a 64-bit data
//   descriptor: an entry's size is not known when it starts). The central
//   directory stays classic while everything fits into 32 bits, so a small
//   project still opens in older versions; past that it gets the zip64 extra
//   fields, the zip64 end record and its locator.
// - Zip64ReadFileSystem is the library's reader with a directory parser that
//   understands those records (and plain zips as before).

const U32 = 0xffffffff;
const U16 = 0xffff;

const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c;
    }
    return table;
})();

type WriteEntry = {
    name: Uint8Array,
    crc: number,
    size: number,
    offset: number
};

class Zip64FileSystem implements FileSystem {
    createWriter: (filename: string) => Promise<Writer>;
    mkdir: (path: string) => Promise<void>;
    close: () => Promise<void>;

    constructor(writer: Writer) {
        const encoder = new TextEncoder();
        const entries: WriteEntry[] = [];
        let active: WriteEntry | null = null;
        // bytes written so far: where the next local header goes
        let offset = 0;
        const date = new Date();
        const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
        const dosDate = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();

        const put = async (data: Uint8Array) => {
            offset += data.length;
            await writer.write(data);
        };

        const begin = async (filename: string) => {
            const name = encoder.encode(filename);
            const header = new Uint8Array(30 + name.length + 20);
            const v = new DataView(header.buffer);
            v.setUint32(0, 0x04034b50, true);
            v.setUint16(4, 45, true);
            // crc and sizes follow the data, names are utf-8
            v.setUint16(6, 0x8 | 0x800, true);
            v.setUint16(8, 0, true);
            v.setUint16(10, dosTime, true);
            v.setUint16(12, dosDate, true);
            v.setUint32(18, U32, true);
            v.setUint32(22, U32, true);
            v.setUint16(26, name.length, true);
            v.setUint16(28, 20, true);
            header.set(name, 30);
            // zip64 extra field: the sizes, unknown yet
            v.setUint16(30 + name.length, 0x0001, true);
            v.setUint16(30 + name.length + 2, 16, true);
            const entry: WriteEntry = { name, crc: -1, size: 0, offset };
            await put(header);
            entries.push(entry);
            return entry;
        };

        const end = async (entry: WriteEntry) => {
            entry.crc = (entry.crc ^ -1) >>> 0;
            // data descriptor with 64-bit sizes (the local header is zip64)
            const data = new Uint8Array(24);
            const v = new DataView(data.buffer);
            v.setUint32(0, 0x08074b50, true);
            v.setUint32(4, entry.crc, true);
            v.setBigUint64(8, BigInt(entry.size), true);
            v.setBigUint64(16, BigInt(entry.size), true);
            await put(data);
        };

        this.createWriter = async (filename: string) => {
            if (active) {
                await end(active);
                active = null;
            }
            const entry = await begin(filename);
            active = entry;
            return {
                write: async (data: Uint8Array) => {
                    let c = entry.crc;
                    for (let i = 0; i < data.length; i++) c = (c >>> 8) ^ crcTable[(c ^ data[i]) & 0xff];
                    entry.crc = c;
                    entry.size += data.length;
                    await put(data);
                },
                // the entry is finished when the next one starts or the zip closes
                close: async () => { /* nothing */ },
                // a half-written entry cannot be taken out of the stream
                abort: async () => {
                    await writer.abort?.();
                },
                get bytesWritten() {
                    return entry.size;
                }
            } as Writer;
        };

        this.mkdir = async (_path: string) => { /* folders come from the names */ };

        this.close = async () => {
            if (active) {
                await end(active);
                active = null;
            }
            const start = offset;
            let large = entries.length >= U16;
            for (const entry of entries) {
                const big = entry.size >= U32 || entry.offset >= U32;
                large ||= big;
                const extra = big ? 28 : 0;
                const record = new Uint8Array(46 + entry.name.length + extra);
                const v = new DataView(record.buffer);
                v.setUint32(0, 0x02014b50, true);
                v.setUint16(4, big ? 45 : 20, true);
                v.setUint16(6, big ? 45 : 20, true);
                v.setUint16(8, 0x8 | 0x800, true);
                v.setUint16(10, 0, true);
                v.setUint16(12, dosTime, true);
                v.setUint16(14, dosDate, true);
                v.setUint32(16, entry.crc, true);
                v.setUint32(20, big ? U32 : entry.size, true);
                v.setUint32(24, big ? U32 : entry.size, true);
                v.setUint16(28, entry.name.length, true);
                v.setUint16(30, extra, true);
                v.setUint32(42, big ? U32 : entry.offset, true);
                record.set(entry.name, 46);
                if (big) {
                    const e = 46 + entry.name.length;
                    v.setUint16(e, 0x0001, true);
                    v.setUint16(e + 2, 24, true);
                    v.setBigUint64(e + 4, BigInt(entry.size), true);
                    v.setBigUint64(e + 12, BigInt(entry.size), true);
                    v.setBigUint64(e + 20, BigInt(entry.offset), true);
                }
                await put(record);
            }
            const size = offset - start;
            large ||= start >= U32 || size >= U32;

            if (large) {
                // zip64 end of central directory and its locator
                const record = new Uint8Array(56 + 20);
                const v = new DataView(record.buffer);
                v.setUint32(0, 0x06064b50, true);
                v.setBigUint64(4, 44n, true);
                v.setUint16(12, 45, true);
                v.setUint16(14, 45, true);
                v.setBigUint64(24, BigInt(entries.length), true);
                v.setBigUint64(32, BigInt(entries.length), true);
                v.setBigUint64(40, BigInt(size), true);
                v.setBigUint64(48, BigInt(start), true);
                v.setUint32(56, 0x07064b50, true);
                v.setBigUint64(64, BigInt(start + size), true);
                v.setUint32(72, 1, true);
                await put(record);
            }
            const eocd = new Uint8Array(22);
            const v = new DataView(eocd.buffer);
            v.setUint32(0, 0x06054b50, true);
            v.setUint16(8, large ? U16 : entries.length, true);
            v.setUint16(10, large ? U16 : entries.length, true);
            v.setUint32(12, large ? U32 : size, true);
            v.setUint32(16, large ? U32 : start, true);
            await put(eocd);
            await writer.close();
        };
    }
}

type ReadEntry = {
    name: string,
    compressedSize: number,
    uncompressedSize: number,
    offset: number,
    method: number
};

const readRange = async (source: ReadSource, start: number, end: number) => {
    const stream = source.read(start, end);
    const data = await stream.readAll();
    stream.close();
    return data;
};

const u64 = (view: DataView, offset: number) => {
    const value = view.getBigUint64(offset, true);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Zip entry too large');
    return Number(value);
};

// the central directory of a zip or zip64 archive
const parseDirectory = async (source: ReadSource) => {
    const total = source.size;
    if (total === undefined) throw new Error('Cannot read zip from source with unknown size');

    // the end record is in the last 64 KiB (it may be followed by a comment)
    const tailSize = Math.min(65536 + 22, total);
    const tailStart = total - tailSize;
    const tail = await readRange(source, tailStart, total);
    let at = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
        if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
            at = i;
            break;
        }
    }
    if (at < 0) throw new Error('End of central directory not found - invalid zip file');
    const eocd = new DataView(tail.buffer, tail.byteOffset + at, 22);
    let count = eocd.getUint16(10, true);
    let size = eocd.getUint32(12, true);
    let start = eocd.getUint32(16, true);

    if (count === U16 || size === U32 || start === U32) {
        // zip64: the locator sits right before the end record
        const locatorAt = tailStart + at - 20;
        if (locatorAt < 0) throw new Error('Invalid zip64 file');
        const locator = await readRange(source, locatorAt, locatorAt + 20);
        const lv = new DataView(locator.buffer, locator.byteOffset, 20);
        if (lv.getUint32(0, true) !== 0x07064b50) throw new Error('Zip64 locator not found');
        const recordAt = u64(lv, 8);
        const record = await readRange(source, recordAt, recordAt + 56);
        const rv = new DataView(record.buffer, record.byteOffset, 56);
        if (rv.getUint32(0, true) !== 0x06064b50) throw new Error('Zip64 end record not found');
        count = u64(rv, 32);
        size = u64(rv, 40);
        start = u64(rv, 48);
    }

    const data = await readRange(source, start, start + size);
    const entries = new Map<string, ReadEntry>();
    let offset = 0;
    for (let i = 0; i < count; i++) {
        if (offset + 46 > data.length) throw new Error('Truncated central directory');
        const v = new DataView(data.buffer, data.byteOffset + offset);
        if (v.getUint32(0, true) !== 0x02014b50) throw new Error('Invalid central directory entry signature');
        const flags = v.getUint16(8, true);
        const method = v.getUint16(10, true);
        let compressedSize = v.getUint32(20, true);
        let uncompressedSize = v.getUint32(24, true);
        const nameLen = v.getUint16(28, true);
        const extraLen = v.getUint16(30, true);
        const commentLen = v.getUint16(32, true);
        let headerOffset = v.getUint32(42, true);
        const name = new TextDecoder(flags & 0x800 ? 'utf-8' : 'ascii').decode(data.subarray(offset + 46, offset + 46 + nameLen));

        // zip64 extra field: the values that did not fit, in this order
        let e = 46 + nameLen;
        const extraEnd = e + extraLen;
        while (e + 4 <= extraEnd) {
            const id = v.getUint16(e, true);
            const len = v.getUint16(e + 2, true);
            if (id === 0x0001) {
                let p = e + 4;
                if (uncompressedSize === U32) {
                    uncompressedSize = u64(v, p);
                    p += 8;
                }
                if (compressedSize === U32) {
                    compressedSize = u64(v, p);
                    p += 8;
                }
                if (headerOffset === U32) headerOffset = u64(v, p);
                break;
            }
            e += 4 + len;
        }

        entries.set(name, { name, compressedSize, uncompressedSize, offset: headerOffset, method });
        offset += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
};

class Zip64ReadFileSystem extends ZipReadFileSystem {
    constructor(source: ReadSource) {
        super(source);
        // the library's parser is private and knows no zip64: this one takes
        // its place on the instance (it is called as this.parseDirectory())
        const self = this as any;
        self.parseDirectory = async () => {
            if (!self.entries) self.entries = await parseDirectory(source);
            return self.entries;
        };
    }
}

export { Zip64FileSystem, Zip64ReadFileSystem };
