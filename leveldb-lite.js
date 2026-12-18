/* Чтение LevelDB (.ldb, SST) без внешних зависимостей: Snappy + разбор блоков.
   Нужно, чтобы добраться до записей tablo_tiles в Sync Data Yandex Browser. */
'use strict';

function snappyDecompress(input) {
    let pos = 0;
    let len = 0, shift = 0, b;
    do { b = input[pos++]; len += (b & 0x7f) * Math.pow(2, shift); shift += 7; } while (b & 0x80);

    const out = Buffer.alloc(len);
    let o = 0;
    while (pos < input.length) {
        const tag = input[pos++];
        const type = tag & 3;
        if (type === 0) {                        // literal
            let l = (tag >> 2) + 1;
            if (l > 60) {
                const extra = l - 60;
                l = 0;
                for (let i = 0; i < extra; i++) l += input[pos + i] * Math.pow(2, 8 * i);
                l += 1;
                pos += extra;
            }
            input.copy(out, o, pos, pos + l);
            pos += l; o += l;
        } else {
            let l, offset;
            if (type === 1) {
                l = 4 + ((tag >> 2) & 7);
                offset = ((tag >> 5) << 8) | input[pos++];
            } else if (type === 2) {
                l = 1 + (tag >> 2);
                offset = input[pos] | (input[pos + 1] << 8);
                pos += 2;
            } else {
                l = 1 + (tag >> 2);
                offset = input.readUInt32LE(pos);
                pos += 4;
            }
            let from = o - offset;
            for (let i = 0; i < l; i++) out[o++] = out[from++];
        }
    }
    return out.subarray(0, o);
}

function readVarint(buf, i) {
    let value = 0, shift = 0, b;
    do {
        if (i >= buf.length) return null;
        b = buf[i++];
        value += (b & 0x7f) * Math.pow(2, shift);
        shift += 7;
    } while (b & 0x80);
    return { value, next: i };
}

/* блок по handle: offset + size, затем 5 байт трейлера (тип сжатия + crc) */
function readBlock(buf, offset, size) {
    const data = buf.subarray(offset, offset + size);
    const type = buf[offset + size];
    if (type === 0) return data;
    if (type === 1) return snappyDecompress(data);
    throw new Error('unsupported compression ' + type);
}

/* пары ключ/значение одного блока данных */
function blockEntries(block) {
    const out = [];
    const numRestarts = block.readUInt32LE(block.length - 4);
    const limit = block.length - 4 * (numRestarts + 1);
    let i = 0;
    let key = Buffer.alloc(0);
    while (i < limit) {
        const shared = readVarint(block, i); if (!shared) break; i = shared.next;
        const nonShared = readVarint(block, i); if (!nonShared) break; i = nonShared.next;
        const valueLen = readVarint(block, i); if (!valueLen) break; i = valueLen.next;
        const nonSharedBytes = block.subarray(i, i + nonShared.value);
        i += nonShared.value;
        key = Buffer.concat([key.subarray(0, shared.value), nonSharedBytes]);
        const value = block.subarray(i, i + valueLen.value);
        i += valueLen.value;
        out.push({ key, value });
    }
    return out;
}

/* все пары ключ/значение файла .ldb */
function readSst(buf) {
    if (buf.length < 48) return [];
    const magic = buf.readBigUInt64LE(buf.length - 8);
    if (magic !== 0xdb4775248b80fb57n) throw new Error('это не .ldb (magic)');
    const footer = buf.subarray(buf.length - 48, buf.length - 8);
    // BlockHandle метаиндекса (offset, size), затем BlockHandle индекса (offset, size)
    const a = readVarint(footer, 0);
    const b = readVarint(footer, a.next);
    const c = readVarint(footer, b.next);
    const d = readVarint(footer, c.next);
    const indexOffset = c.value;
    const indexSize = d.value;

    const indexBlock = readBlock(buf, indexOffset, indexSize);
    const entries = [];
    for (const e of blockEntries(indexBlock)) {
        // значение индексной записи — BlockHandle блока данных
        let h = readVarint(e.value, 0);
        const off = h.value;
        h = readVarint(e.value, h.next);
        const size = h.value;
        entries.push(...blockEntries(readBlock(buf, off, size)));
    }
    return entries;
}

module.exports = { readSst, snappyDecompress, blockEntries, readBlock, readVarint };
