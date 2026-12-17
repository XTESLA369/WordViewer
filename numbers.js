/**
 * numbers.js — Apple Numbers (.numbers) reader.
 *
 * Pure ES module, zero dependencies, runs in the browser (Safari 16.4+ / iOS 16.4+)
 * and in Node 18+.
 *
 * A .numbers file is a ZIP package holding iWork archives ("IWA"): a stream of
 * snappy-compressed chunks, each chunk a sequence of length-delimited protobuf
 * messages. Cell payloads live in TST.Tile objects as a compact binary format.
 *
 * Everything here was derived from the numbers-parser project's format notes and
 * verified cell-by-cell against it.
 */

// ─────────────────────────────────────────────────────────────── helpers ──

const UTF8 = new TextDecoder('utf-8');
const text = (bytes) => UTF8.decode(bytes);

function readVarint(buf, pos) {
  let result = 0;
  let mul = 1;
  for (;;) {
    const b = buf[pos++];
    if (b === undefined) throw new Error('varint ran past end of buffer');
    result += (b & 0x7f) * mul;
    if (b < 0x80) return [result, pos];
    mul *= 128;
    if (mul > Number.MAX_SAFE_INTEGER) throw new Error('varint too long');
  }
}

// ─────────────────────────────────────────────────────────────────── ZIP ──

/**
 * Read a ZIP archive's central directory.
 * Returns a Map of entry name → { method, size, offset }.
 */
export function zipDirectory(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const min = Math.max(0, bytes.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= min; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 .numbers 文件（找不到 ZIP 目录）');

  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const entries = new Map();

  for (let i = 0; i < count; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) {
      throw new Error('ZIP 目录项损坏');
    }
    const method = dv.getUint16(p + 10, true);
    const size = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const offset = dv.getUint32(p + 42, true);
    // iWork writes UTF-8 names without setting the UTF-8 flag, so always decode as UTF-8.
    const name = text(bytes.subarray(p + 46, p + 46 + nameLen));
    entries.set(name, { method, size, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function zipRead(bytes, entry) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nameLen = dv.getUint16(entry.offset + 26, true);
  const extraLen = dv.getUint16(entry.offset + 28, true);
  const start = entry.offset + 30 + nameLen + extraLen;
  const raw = bytes.subarray(start, start + entry.size);

  if (entry.method === 0) return raw;
  if (entry.method === 8) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('此浏览器不支持 DEFLATE 解压（需要 iOS 16.4 以上）');
    }
    const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  throw new Error(`不支持的 ZIP 压缩方式: ${entry.method}`);
}

// ──────────────────────────────────────────────────────────────── snappy ──

/** Decompress a raw (block-format) snappy buffer. */
export function snappyDecompress(src) {
  let pos = 0;
  let len = 0;
  let mul = 1;
  for (;;) {
    const b = src[pos++];
    len += (b & 0x7f) * mul;
    if (b < 0x80) break;
    mul *= 128;
  }
  const dst = new Uint8Array(len);
  let d = 0;

  while (pos < src.length) {
    const tag = src[pos++];
    const kind = tag & 3;

    if (kind === 0) {
      // literal
      let n = tag >> 2;
      if (n < 60) {
        n += 1;
      } else {
        const cnt = n - 59;
        n = 0;
        let m = 1;
        for (let i = 0; i < cnt; i++) {
          n += src[pos++] * m;
          m *= 256;
        }
        n += 1;
      }
      dst.set(src.subarray(pos, pos + n), d);
      pos += n;
      d += n;
      continue;
    }

    let length;
    let offset;
    if (kind === 1) {
      length = 4 + ((tag >> 2) & 7);
      offset = ((tag >> 5) << 8) | src[pos++];
    } else if (kind === 2) {
      length = (tag >> 2) + 1;
      offset = src[pos] | (src[pos + 1] << 8);
      pos += 2;
    } else {
      length = (tag >> 2) + 1;
      offset =
        src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24);
      pos += 4;
    }
    let from = d - offset;
    for (let i = 0; i < length; i++) dst[d++] = dst[from++];
  }
  return dst;
}

// ───────────────────────────────────────────────────────────── protobuf ──

/**
 * Field schemas, keyed by field number.
 *   { kind: 'varint'|'double'|'fixed32'|'string'|'bytes'|'msg', type?, name }
 */
const SCHEMA = {
  ArchiveInfo: {
    1: { kind: 'varint', name: 'identifier' },
    2: { kind: 'msg', type: 'MessageInfo', repeated: true, name: 'message_infos' },
    3: { kind: 'varint', name: 'should_merge' },
  },
  MessageInfo: {
    1: { kind: 'varint', name: 'type' },
    2: { kind: 'varint', repeated: true, name: 'version' },
    3: { kind: 'varint', name: 'length' },
    7: { kind: 'varint', name: 'base_message_index' },
  },
  Reference: { 1: { kind: 'varint', name: 'identifier' } },
  DocumentArchive: {
    1: { kind: 'msg', type: 'Reference', repeated: true, name: 'sheets' },
  },
  SheetArchive: {
    1: { kind: 'string', name: 'name' },
    2: { kind: 'msg', type: 'Reference', repeated: true, name: 'drawable_infos' },
  },
  TableInfoArchive: {
    2: { kind: 'msg', type: 'Reference', name: 'tableModel' },
  },
  TableModelArchive: {
    1: { kind: 'string', name: 'table_id' },
    4: { kind: 'msg', type: 'DataStore', name: 'base_data_store' },
    6: { kind: 'varint', name: 'number_of_rows' },
    7: { kind: 'varint', name: 'number_of_columns' },
    8: { kind: 'string', name: 'table_name' },
    9: { kind: 'varint', name: 'number_of_header_rows' },
    10: { kind: 'varint', name: 'number_of_header_columns' },
  },
  DataStore: {
    3: { kind: 'msg', type: 'TileStorage', name: 'tiles' },
    4: { kind: 'msg', type: 'Reference', name: 'stringTable' },
    5: { kind: 'msg', type: 'Reference', name: 'styleTable' },
    6: { kind: 'msg', type: 'Reference', name: 'formula_table' },
    17: { kind: 'msg', type: 'Reference', name: 'rich_text_table' },
  },
  TileStorage: {
    1: { kind: 'msg', type: 'TileStorageTile', repeated: true, name: 'tiles' },
    2: { kind: 'varint', name: 'tile_size' },
  },
  TileStorageTile: {
    1: { kind: 'varint', name: 'tileid' },
    2: { kind: 'msg', type: 'Reference', name: 'tile' },
  },
  Tile: {
    5: { kind: 'msg', type: 'TileRowInfo', repeated: true, name: 'rowInfos' },
    6: { kind: 'varint', name: 'storage_version' },
  },
  TileRowInfo: {
    1: { kind: 'varint', name: 'tile_row_index' },
    2: { kind: 'varint', name: 'cell_count' },
    5: { kind: 'varint', name: 'storage_version' },
    6: { kind: 'bytes', name: 'cell_storage_buffer' },
    7: { kind: 'bytes', name: 'cell_offsets' },
    8: { kind: 'varint', name: 'has_wide_offsets' },
  },
  TableDataList: {
    1: { kind: 'varint', name: 'listType' },
    2: { kind: 'varint', name: 'nextListID' },
    3: { kind: 'msg', type: 'ListEntry', repeated: true, name: 'entries' },
    4: { kind: 'msg', type: 'Reference', repeated: true, name: 'segments' },
  },
  ListEntry: {
    1: { kind: 'varint', name: 'key' },
    2: { kind: 'varint', name: 'refcount' },
    3: { kind: 'string', name: 'string' },
    4: { kind: 'msg', type: 'Reference', name: 'reference' },
    9: { kind: 'msg', type: 'Reference', name: 'rich_text_payload' },
  },
  CellStyleArchive: {
    11: { kind: 'msg', type: 'CellStylePropertiesArchive', name: 'cell_properties' },
  },
  CellStylePropertiesArchive: {
    1: { kind: 'msg', type: 'FillArchive', name: 'cell_fill' },
  },
  FillArchive: { 3: { kind: 'msg', type: 'ImageFillArchive', name: 'image' } },
  ImageFillArchive: {
    1: { kind: 'msg', type: 'Reference', name: 'database_imagedata' },
    6: { kind: 'msg', type: 'DataReference', name: 'imagedata' },
  },
  DataReference: { 1: { kind: 'varint', name: 'identifier' } },
  PackageMetadata: {
    4: { kind: 'msg', type: 'DataInfo', repeated: true, name: 'datas' },
  },
  DataInfo: {
    1: { kind: 'varint', name: 'identifier' },
    3: { kind: 'string', name: 'preferred_file_name' },
    4: { kind: 'string', name: 'file_name' },
  },
  StorageArchive: {
    3: { kind: 'string', repeated: true, name: 'text' },
  },
  RichTextPayloadArchive: {
    1: { kind: 'msg', type: 'Reference', name: 'storage' },
  },
};

/** iWork protobuf message type ids we care about (from the TSP registry). */
const TYPE = {
  Document: 1,
  Sheet: 2,
  TableModel: 6001,
  Tile: 6002,
  TableDataList: 6005,
  PackageMetadata: 11006,
};

function put(out, def, value) {
  if (def.repeated) {
    (out[def.name] ||= []).push(value);
  } else {
    out[def.name] = value;
  }
}

function decodeMessage(buf, schemaName) {
  const schema = SCHEMA[schemaName];
  const out = {};
  let pos = 0;
  const end = buf.length;

  while (pos < end) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const fieldNo = Math.floor(tag / 8);
    const wire = tag & 7;
    const def = schema && schema[fieldNo];

    if (wire === 0) {
      let v;
      [v, pos] = readVarint(buf, pos);
      if (def) put(out, def, def.kind === 'varint' ? v : v);
    } else if (wire === 1) {
      const v = new DataView(buf.buffer, buf.byteOffset + pos, 8).getFloat64(0, true);
      pos += 8;
      if (def) put(out, def, v);
    } else if (wire === 5) {
      const v = new DataView(buf.buffer, buf.byteOffset + pos, 4).getFloat32(0, true);
      pos += 4;
      if (def) put(out, def, v);
    } else if (wire === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      if (!def) continue;
      if (def.kind === 'string') put(out, def, text(slice));
      else if (def.kind === 'bytes') put(out, def, slice);
      else if (def.kind === 'msg') put(out, def, decodeMessage(slice, def.type));
      else {
        // packed repeated scalar
        let q = 0;
        const tmp = [];
        while (q < slice.length) {
          let v;
          [v, q] = readVarint(slice, q);
          tmp.push(v);
        }
        if (def.repeated) (out[def.name] ||= []).push(...tmp);
        else out[def.name] = tmp[tmp.length - 1];
      }
    } else {
      throw new Error(`protobuf wire type ${wire} 未支持`);
    }
  }
  return out;
}

// ──────────────────────────────────────────────────────────────── IWA ──

/**
 * Split a decompressed IWA chunk into archive objects:
 *   repeated: [varint archiveInfoLen][ArchiveInfo][payload…]
 */
function parseIwaChunk(chunk, objects) {
  let pos = 0;
  while (pos < chunk.length) {
    const [infoLen, afterLen] = readVarint(chunk, pos);
    const infoBytes = chunk.subarray(afterLen, afterLen + infoLen);
    pos = afterLen + infoLen;

    const info = decodeMessage(infoBytes, 'ArchiveInfo');
    const infos = info.message_infos || [];
    let cursor = pos;
    let first = null;

    for (const mi of infos) {
      const len = mi.length || 0;
      const payload = chunk.subarray(cursor, cursor + len);
      cursor += len;
      // Only the first message of a segment is a real archive object; any
      // further ones are diff/merge patches that Numbers ignores too.
      if (first === null) first = { typeId: mi.type, bytes: payload, id: info.identifier };
    }
    // type 0 is a merge patch against a base message elsewhere — not an object.
    if (first && first.typeId !== 0) objects.set(String(info.identifier), first);
    pos = cursor;
  }
}

export function decodeIwaFile(bytes) {
  // Snappy is chunked in fixed 64 KiB blocks and archive segments may straddle
  // chunk boundaries, so decompress everything first, then parse the whole stream.
  const parts = [];
  let pos = 0;
  const n = bytes.length;
  let total = 0;
  while (pos < n) {
    if (bytes[pos] !== 0x00) throw new Error('IWA 块头格式异常');
    const len = bytes[pos + 1] | (bytes[pos + 2] << 8) | (bytes[pos + 3] << 16);
    if (pos + 4 + len > n) throw new Error('IWA 块长度越界');
    const chunk = bytes.subarray(pos + 4, pos + 4 + len);
    pos += 4 + len;
    const out = snappyDecompress(chunk);
    parts.push(out);
    total += out.length;
  }

  let stream;
  if (parts.length === 1) {
    stream = parts[0];
  } else {
    stream = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      stream.set(p, at);
      at += p.length;
    }
  }

  const objects = new Map();
  parseIwaChunk(stream, objects);
  return objects;
}

// ────────────────────────────────────────────────────────────── cells ──

const DECIMAL128_BIAS = 6176;
const EPOCH_MS = Date.UTC(2001, 0, 1);

const CELL_TYPE = {
  0: 'empty',
  1: 'span',
  2: 'number',
  3: 'text',
  4: 'formula',
  5: 'date',
  6: 'bool',
  7: 'duration',
  8: 'error',
  9: 'richText',
  10: 'currency',
};

function decodeDecimal128(b) {
  let exp = (((b[15] & 0x7f) << 7) | (b[14] >> 1)) - DECIMAL128_BIAS;
  let mantissa = b[14] & 1;
  for (let i = 13; i >= 0; i--) mantissa = mantissa * 256 + b[i];
  const sign = b[15] & 0x80 ? -1 : 1;
  return sign * mantissa * Math.pow(10, exp);
}

/**
 * Decode one cell's storage buffer.
 * Layout: [version=5][cellType][..4..][extra:u16][flags:i32][payload in flag order]
 */
function decodeCell(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] !== 5) throw new Error(`不支持的单元格存储版本 ${buf[0]}`);

  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const cellType = buf[1];
  const flags = dv.getInt32(8, true);
  let off = 12;

  const cell = { cellType, type: CELL_TYPE[cellType] || 'unknown', flags };
  let d128 = null;

  if (flags & 0x1) {
    d128 = decodeDecimal128(buf.subarray(off, off + 16));
    off += 16;
  }
  if (flags & 0x2) {
    cell.double = dv.getFloat64(off, true);
    off += 8;
  }
  if (flags & 0x4) {
    cell.seconds = dv.getFloat64(off, true);
    off += 8;
  }
  if (flags & 0x8) {
    cell.stringId = dv.getInt32(off, true);
    off += 4;
  }
  if (flags & 0x10) {
    cell.richId = dv.getInt32(off, true);
    off += 4;
  }
  if (flags & 0x20) {
    cell.styleId = dv.getInt32(off, true);
    off += 4;
  }
  // remaining flags only carry formatting/format ids we don't render
  if (d128 !== null) cell.number = d128;
  return cell;
}

/** Split a row's concatenated cell buffers using its int16 offset table. */
function splitRowCells(buffer, offsets, numCols, wide) {
  const dv = new DataView(offsets.buffer, offsets.byteOffset, offsets.byteLength);
  const count = Math.floor(offsets.length / 2);
  const offs = [];
  for (let i = 0; i < count; i++) {
    let o = dv.getInt16(i * 2, true);
    if (wide && o >= 0) o *= 4;
    offs.push(o);
  }

  const cells = [];
  for (let col = 0; col < numCols; col++) {
    if (col >= offs.length) {
      cells.push(null);
      continue;
    }
    const start = offs[col];
    if (start < 0) {
      cells.push(null);
      continue;
    }
    let stop = buffer.length;
    if (col < offs.length - 1) {
      for (let j = col + 1; j < offs.length; j++) {
        if (offs[j] >= 0) {
          stop = offs[j];
          break;
        }
      }
    }
    cells.push(buffer.subarray(start, stop));
  }
  return cells;
}

// ──────────────────────────────────────────────────────────── document ──

/**
 * Parse a .numbers file.
 *
 * @param {Uint8Array} bytes  raw file contents
 * @returns {Promise<{sheets: Array, images: Map<string, {name:string, zipPath:string}>, raw: object}>}
 */
export async function parseNumbersFile(bytes) {
  const dir = zipDirectory(bytes);

  // 1. decode every IWA archive into one object table
  const objects = new Map();
  for (const [name, entry] of dir) {
    if (!name.endsWith('.iwa')) continue;
    const data = await zipRead(bytes, entry);
    const objs = decodeIwaFile(data);
    for (const [id, obj] of objs) if (obj) objects.set(id, obj);
  }

  const get = (ref, schemaName) => {
    if (!ref || ref.identifier === undefined) return null;
    const obj = objects.get(String(ref.identifier));
    if (!obj) return null;
    return { ...decodeMessage(obj.bytes, schemaName), _id: obj.id };
  };
  const forType = (typeId, schemaName) => {
    const results = [];
    for (const obj of objects.values()) {
      if (!obj || obj.typeId !== typeId) continue;
      results.push({ ...decodeMessage(obj.bytes, schemaName), _id: obj.id });
    }
    return results;
  };

  // 2. package metadata → data file names (needed to resolve images)
  const dataFiles = new Map();
  const metas = forType(TYPE.PackageMetadata, 'PackageMetadata');
  for (const meta of metas) {
    for (const d of meta.datas || []) {
      if (d.identifier !== undefined) dataFiles.set(String(d.identifier), d);
    }
  }

  // 3. sheets → tables
  const doc = forType(TYPE.Document, 'DocumentArchive')[0];
  if (!doc) throw new Error('未找到 Numbers 文档归档');

  // Collect every TableModelArchive; order them by document order when possible.
  const allModels = [];
  for (const obj of objects.values()) {
    if (!obj || obj.typeId !== TYPE.TableModel) continue;
    allModels.push({ ...decodeMessage(obj.bytes, 'TableModelArchive'), _id: obj.id });
  }

  const modelById = new Map(allModels.map((m) => [String(m._id), m]));

  const sheets = [];
  const orderedIds = [];
  for (const sheetRef of doc.sheets || []) {
    const sheet = get(sheetRef, 'SheetArchive');
    if (!sheet) continue;
    const tableIds = [];
    for (const drawableRef of sheet.drawable_infos || []) {
      const info = get(drawableRef, 'TableInfoArchive');
      if (info?.tableModel?.identifier !== undefined) {
        tableIds.push(String(info.tableModel.identifier));
      }
    }
    sheets.push({ name: sheet.name || 'Sheet', tableIds });
    orderedIds.push(...tableIds);
  }

  // Any model not linked from a sheet still gets read (kept in a synthetic sheet).
  const linked = new Set(orderedIds);
  const orphans = allModels.map((m) => String(m._id)).filter((id) => !linked.has(id));
  if (orphans.length) {
    if (sheets.length === 0) sheets.push({ name: 'Sheet 1', tableIds: [] });
    sheets[0].tableIds.push(...orphans);
    orderedIds.push(...orphans);
  }

  // 4. read each table
  const tables = [];
  for (const sheet of sheets) {
    for (const tableId of sheet.tableIds) {
      const model = modelById.get(tableId);
      if (!model) continue;
      tables.push(readTable(model, sheet.name, { get, objects, dataFiles, dir, bytes }));
    }
  }

  return { sheets: sheets.map((s) => s.name), tables };
}

function readTable(model, sheetName, ctx) {
  const { get, objects, dataFiles } = ctx;
  const numRows = model.number_of_rows || 0;
  const numCols = model.number_of_columns || 0;
  const store = model.base_data_store || {};

  // string table: key → string
  const strings = new Map();
  const strList = get(store.stringTable, 'TableDataList');
  if (strList) {
    for (const e of strList.entries || []) {
      if (e.string !== undefined) strings.set(e.key, e.string);
    }
  }

  // style table: key → CellStyleArchive object id
  const styleRefs = new Map();
  const styleList = get(store.styleTable, 'TableDataList');
  if (styleList) {
    for (const e of styleList.entries || []) {
      if (e.reference?.identifier !== undefined) {
        styleRefs.set(e.key, e.reference.identifier);
      }
    }
  }

  // tiles → per-row cell buffers
  const rowBuffers = new Map();
  const tileStore = store.tiles || {};
  const tileSize = tileStore.tile_size || 256;
  for (const t of tileStore.tiles || []) {
    const tile = get(t.tile, 'Tile');
    if (!tile) continue;
    for (const ri of tile.rowInfos || []) {
      const buffers = splitRowCells(
        ri.cell_storage_buffer || new Uint8Array(0),
        ri.cell_offsets || new Uint8Array(0),
        numCols,
        !!ri.has_wide_offsets,
      );
      rowBuffers.set((t.tileid || 0) * tileSize + (ri.tile_row_index || 0), buffers);
    }
  }

  // rich-text table: key → plain text. Cells with a link or mixed formatting are
  // stored as "automatic" cells whose text lives here instead of the string table.
  const richTexts = new Map();
  const richList = get(store.rich_text_table, 'TableDataList');
  if (richList) {
    for (const e of richList.entries || []) {
      const payloadRef = e.rich_text_payload ?? e.reference;
      if (payloadRef?.identifier === undefined) continue;
      const payloadRaw = objects.get(String(payloadRef.identifier));
      if (!payloadRaw) continue;
      try {
        const payload = decodeMessage(payloadRaw.bytes, 'RichTextPayloadArchive');
        const storageRaw = payload.storage?.identifier !== undefined
          ? objects.get(String(payload.storage.identifier))
          : null;
        if (!storageRaw) continue;
        const storage = decodeMessage(storageRaw.bytes, 'StorageArchive');
        richTexts.set(e.key, (storage.text || []).join(''));
      } catch {
        /* skip malformed rich text */
      }
    }
  }

  // image style lookup: styleId → dataFile identifier
  const styleImageCache = new Map();
  const imageIdForStyle = (styleId) => {
    if (styleImageCache.has(styleId)) return styleImageCache.get(styleId);
    let found = null;
    const objectId = styleRefs.get(styleId);
    if (objectId !== undefined) {
      const raw = objects.get(String(objectId));
      if (raw) {
        try {
          const style = decodeMessage(raw.bytes, 'CellStyleArchive');
          const img = style.cell_properties?.cell_fill?.image;
          const id = img?.imagedata?.identifier ?? img?.database_imagedata?.identifier;
          if (id !== undefined) found = String(id);
        } catch {
          /* ignore */
        }
      }
    }
    styleImageCache.set(styleId, found);
    return found;
  };

  const rows = [];
  for (let r = 0; r < numRows; r++) {
    const buffers = rowBuffers.get(r) || [];
    const row = [];
    for (let c = 0; c < numCols; c++) {
      const buf = buffers[c];
      let cell = null;
      if (buf && buf.length >= 12) {
        try {
          cell = decodeCell(buf);
        } catch {
          cell = null;
        }
      }

      const out = { row: r, col: c };
      if (cell) {
        out.cellType = cell.type;
        if (cell.type === 'richText') {
          // "automatic" cells keep their text in the rich-text table, keyed by richId.
          out.text = richTexts.get(cell.richId) ?? strings.get(cell.stringId) ?? '';
        } else if (cell.type === 'text' || cell.type === 'formula') {
          out.text = strings.get(cell.stringId) ?? '';
        } else if (cell.type === 'number' || cell.type === 'currency') {
          out.text = String(cell.number ?? cell.double ?? '');
          out.number = cell.number ?? cell.double ?? null;
        } else if (cell.type === 'date') {
          const ms = EPOCH_MS + (cell.seconds || 0) * 1000;
          out.text = new Date(ms).toISOString().slice(0, 10);
          out.date = ms;
        } else if (cell.type === 'bool') {
          out.text = cell.double ? 'TRUE' : 'FALSE';
        } else {
          out.text = '';
        }
        if (cell.styleId !== undefined) {
          const imageId = imageIdForStyle(cell.styleId);
          if (imageId) {
            const info = dataFiles.get(imageId);
            if (info?.file_name) {
              out.image = { id: imageId, name: info.preferred_file_name || info.file_name, zipPath: `Data/${info.file_name}` };
            }
          }
        }
      }
      out.text ??= '';
      row.push(out);
    }
    rows.push(row);
  }

  return {
    sheet: sheetName,
    name: model.table_name || 'Table',
    id: model._id,
    numRows,
    numCols,
    headerRows: model.number_of_header_rows || 0,
    headerCols: model.number_of_header_columns || 0,
    rows,
  };
}

/** Read a blob (e.g. an image) out of the package. */
export async function readPackageEntry(bytes, zipPath) {
  const dir = zipDirectory(bytes);
  const entry = dir.get(zipPath);
  if (!entry) return null;
  return zipRead(bytes, entry);
}

/**
 * Open the package for random access, so callers can pull images one at a
 * time instead of materialising every blob at once (matters on a phone).
 *
 * @param {Uint8Array} bytes
 * @returns {{paths: string[], read: (zipPath: string) => Promise<Uint8Array|null>}}
 */
export function openPackage(bytes) {
  const dir = zipDirectory(bytes);
  return {
    paths: [...dir.keys()],
    async read(zipPath) {
      const entry = dir.get(zipPath);
      if (!entry) return null;
      return zipRead(bytes, entry);
    },
  };
}
