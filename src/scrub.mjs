// Redact secret values (from .env.qa) and well-known token shapes from every text file in a run dir.
// Screenshots can't be scrubbed afterwards; the runtime masks secret fields before taking them.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";

const TEXT_EXT = new Set([".json", ".jsonl", ".log", ".md", ".txt", ".html", ".csv", ".xml", ".yaml", ".yml"]);
const PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g, // OpenAI / Anthropic style keys
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, // GitHub tokens
  /\bxox[abpr]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
  /(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g,
];

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* walk(p);
    else if (TEXT_EXT.has(path.extname(name).toLowerCase()) && st.size < 50 * 1024 * 1024) yield p;
  }
}

/** Redact secret values and token shapes in one string. Returns { text, redactions }. */
export function scrubText(input, secrets = []) {
  let text = String(input);
  let redactions = 0;
  for (const s of secrets) {
    if (!s || !text.includes(s)) continue;
    const parts = text.split(s);
    redactions += parts.length - 1;
    text = parts.join("[REDACTED]");
  }
  for (const re of PATTERNS) {
    text = text.replace(re, (m, prefix) => {
      redactions++;
      return typeof prefix === "string" && prefix.startsWith("Bearer") ? `${prefix}[REDACTED]` : "[REDACTED]";
    });
  }
  return { text, redactions };
}

// ---------------------------------------------------------------- zip (Playwright traces)
// A kept trace records every typed value (fill/type params) and request bodies, so secrets typed into
// the app end up in traces/<flow>.zip. scrubZip rewrites the archive with the secrets redacted in every
// entry except the screencast images. Stdlib only: reads the central directory, writes a plain zip.

const IMAGE_EXT = /\.(jpe?g|png|webp|gif)$/i;
const utf8 = new TextDecoder("utf-8", { fatal: true });

let CRC_TABLE;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** The forms a secret takes inside a trace: as typed, JSON-escaped, URL-encoded (form posts). */
function secretForms(secrets) {
  const out = new Set();
  for (const s of secrets) {
    if (!s) continue;
    out.add(s);
    out.add(JSON.stringify(s).slice(1, -1));
    out.add(encodeURIComponent(s));
    out.add(new URLSearchParams({ x: s }).toString().slice(2));
  }
  return [...out].filter(Boolean).sort((a, b) => b.length - a.length);
}

function replaceAll(buf, needle, repl) {
  let count = 0;
  const parts = [];
  let from = 0;
  for (let i = buf.indexOf(needle); i !== -1; i = buf.indexOf(needle, from)) {
    parts.push(buf.subarray(from, i), repl);
    from = i + needle.length;
    count++;
  }
  if (!count) return { buf, count };
  parts.push(buf.subarray(from));
  return { buf: Buffer.concat(parts), count };
}

/** Redact one zip entry's bytes. */
function scrubEntry(name, data, forms) {
  if (IMAGE_EXT.test(name)) return { data, redactions: 0 };
  let text = null;
  try {
    text = utf8.decode(data);
  } catch {}
  if (text !== null) {
    const out = scrubText(text, forms);
    return { data: out.redactions ? Buffer.from(out.text) : data, redactions: out.redactions };
  }
  // Binary resource (a response body): exact byte matches only.
  let redactions = 0;
  const repl = Buffer.from("[REDACTED]");
  for (const f of forms) {
    const r = replaceAll(data, Buffer.from(f), repl);
    data = r.buf;
    redactions += r.count;
  }
  return { data, redactions };
}

/** Read the entries of a (non-zip64) zip: [{ name, data }]. Throws on anything unexpected. */
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip (no end of central directory)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === 0xffffffff) throw new Error("zip64 is not supported");
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad central directory entry");
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error(`bad local header for ${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    if (method === 0) entries.push({ name, data: Buffer.from(raw) });
    else if (method === 8) entries.push({ name, data: inflateRawSync(raw) });
    else throw new Error(`unsupported compression method ${method} for ${name}`);
  }
  return entries;
}

/** Write entries ([{ name, data }]) as a deflated zip. */
export function writeZip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name);
    const comp = IMAGE_EXT.test(name) ? null : deflateRawSync(data);
    const body = comp ?? data;
    const crc = crc32(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(0x0800, 6); // UTF-8 names
    h.writeUInt16LE(comp ? 8 : 0, 8);
    h.writeUInt32LE(0x00210000, 10); // 1980-01-01 00:00
    h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(body.length, 18);
    h.writeUInt32LE(data.length, 22);
    h.writeUInt16LE(nameBuf.length, 26);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(comp ? 8 : 0, 10);
    cd.writeUInt32LE(0x00210000, 12);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    locals.push(h, nameBuf, body);
    central.push(cd, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, end]);
}

/**
 * Redact secrets (and token shapes) inside a zip in place. Returns { redactions }.
 * Throws when the archive can't be read; the caller should then delete it rather than keep a secret.
 */
export function scrubZip(file, secrets = []) {
  const forms = secretForms(secrets);
  const entries = readZip(readFileSync(file));
  let redactions = 0;
  const out = entries.map(({ name, data }) => {
    const r = scrubEntry(name, data, forms);
    redactions += r.redactions;
    return { name, data: r.data };
  });
  if (redactions) writeFileSync(file, writeZip(out));
  return { redactions };
}

/** Returns { files, redactions }. */
export function scrubDir(dir, secrets) {
  let files = 0;
  let redactions = 0;
  for (const file of walk(dir)) {
    const before = readFileSync(file, "utf8");
    const out = scrubText(before, secrets);
    const text = out.text;
    redactions += out.redactions;
    if (text !== before) {
      writeFileSync(file, text);
      files++;
    }
  }
  return { files, redactions };
}
