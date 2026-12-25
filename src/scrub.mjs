// Redact secret values (from .env.qa and the shell) and well-known token shapes from everything a run writes.
// The runner redacts each event as it arrives (scrubValue) and builds its files from those; scrubDir does the
// files others wrote (the app's logs, downloads). Screenshots can't be scrubbed afterwards; the runtime masks
// secret fields before taking them.
import { isUtf8 } from "node:buffer";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { deflateRawSync, inflateRawSync } from "node:zlib";

const TEXT_EXT = new Set([".json", ".jsonl", ".log", ".md", ".txt", ".html", ".csv", ".xml", ".yaml", ".yml"]);
/** An ordinary word or a number (admin, pass, 2026): it also turns up inside other words, paths, ids and dates. */
export const PLAIN_WORD = /^(?:[A-Za-z]{1,11}|\d{1,8})$/;
const PATTERNS = [
  /\bsk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,}\b/g, // OpenAI / Anthropic style keys (a digit: not a CSS class like sk-folding-cube)
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g, // Stripe (pk_ keys are public)
  /\bAIza[A-Za-z0-9_-]{35}/g, // Google
  /\bxox[abpr]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
  /(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY[A-Z ]*-----[^]*?-----END [A-Z ]*PRIVATE KEY[A-Z ]*-----/g,
];
/** Is this the user:password of a Basic header? "Basic information" isn't. */
const isLogin = (base64) => {
  const login = Buffer.from(base64, "base64");
  return isUtf8(login) && /^[^\0-\x1f\x7f]*:[^\0-\x1f\x7f]*$/.test(login.toString());
};

/** The files in a folder that may hold text. Never through a link: what it points to may not be the run's. */
function* walk(dir) {
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    if (f.isDirectory()) yield* walk(p);
    else if (f.isFile() && !IMAGE_EXT.test(f.name) && statSync(p).size < 200 * 1024 * 1024) yield p;
  }
}
/** A file's text, or null when it has none. A download can be called anything (creds.env, dump.sql): then its content decides. */
function textOf(file) {
  const data = readFileSync(file);
  return TEXT_EXT.has(path.extname(file).toLowerCase()) || (!data.includes(0) && isUtf8(data)) ? data.toString("utf8") : null;
}

const jsonEscaped = (s) => JSON.stringify(s).slice(1, -1);
const htmlEscaped = (s) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const unicodeEscaped = (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
/** What base64 makes of it, wherever it starts in the encoded text (3 ways), without the characters its neighbours change. */
const base64 = (s) => [0, 1, 2].map((n) => Buffer.from("-".repeat(n) + s).toString("base64").slice(Math.ceil((n * 4) / 3), Math.floor(((n + Buffer.byteLength(s)) * 4) / 3)));
/** A secret of several lines, a private key with \n for them in .env.qa: also with real line breaks, and line by line as in a log. */
const withLines = (s) => {
  const lines = s.split(/\\n|\r?\n/);
  return lines.length > 1 ? [s, lines.join("\n"), ...lines.filter((l) => l.length >= 16 && !l.startsWith("-----"))] : [s];
};
const FORMS = new WeakMap(); // a run's list of secrets → its forms, worked out once

/** Every form the secrets take in a run's files: as they are, JSON-escaped (once or twice), URL-encoded, HTML-escaped, in base64. */
export function secretForms(secrets) {
  if (FORMS.has(secrets)) return FORMS.get(secrets);
  const out = new Set();
  for (const s of secrets.filter(Boolean).flatMap(withLines)) {
    const js = jsonEscaped(s);
    const unicode = [
      js.replace(/[&<>]/g, unicodeEscaped), // Go, Next.js
      js.replace(/[^\0-\x7f]/g, unicodeEscaped), // Python, PHP
    ];
    const url = [
      encodeURIComponent(s),
      new URLSearchParams({ x: s }).toString().slice(2), // form posts
      s.replace(/[\s"<>#]/g, encodeURIComponent), // what the browser itself encodes in a query
    ];
    const forms = [
      s,
      js,
      jsonEscaped(js),
      js.replace(/\//g, "\\/"), // PHP
      ...unicode,
      ...unicode.map((u) => u.replace(/\\u[0-9a-f]{4}/g, (x) => `\\u${x.slice(2).toUpperCase()}`)),
      ...url,
      ...url.map((u) => u.replace(/%[0-9A-F]{2}/g, (x) => x.toLowerCase())), // .NET
      // A short one or a word would also turn up in the base64 of a picture.
      ...(s.length < 8 || PLAIN_WORD.test(s) ? [] : base64(s).flatMap((b) => [b, b.replace(/\+/g, "-").replace(/\//g, "_")])),
    ];
    for (const f of forms) out.add(f).add(htmlEscaped(f));
  }
  const list = [...out].sort((a, b) => b.length - a.length);
  FORMS.set(secrets, list);
  FORMS.set(list, list);
  return list;
}

// A plain word counts only on its own: with the password "admin", /admin/users and admin-login stay. An escape before
// it (%22, \n, \u0022) isn't part of the word, but %2F, %2D and %2E are a / - and . like any other.
const ALONE_BEFORE = "(?:(?<![\\w./-])|(?<=%(?!2[DEF])[0-9A-F]{2}|%(?!2[def])[0-9a-f]{2}|\\\\[nrtbf]|\\\\u[0-9a-fA-F]{4}))";
const ALONE_AFTER = "(?![\\w/-]|\\.\\w|%2[DdFf])";

/** Redact secret values (in any form) and token shapes in one string. Returns { text, redactions }. */
export function scrubText(input, secrets = []) {
  let redactions = 0;
  let text = String(input).replace(/\b(Basic\s+)([A-Za-z0-9+/]{4,}={0,2})/gi, (m, scheme, login) => (isLogin(login) ? (redactions++, `${scheme}[REDACTED]`) : m));
  for (const s of secretForms(secrets)) {
    if (!text.includes(s)) continue;
    const parts = text.split(PLAIN_WORD.test(s) ? new RegExp(`${ALONE_BEFORE}${s}${ALONE_AFTER}`) : s);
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

/** JSON text: redact inside its strings only, so a number that equals a PIN can't break it. */
function scrubJson(text, secrets) {
  const whole = scrubText(text, secrets);
  if (!whole.redactions) return whole;
  const out = [];
  let redactions = 0;
  let from = 0;
  for (let start = text.indexOf('"'); start !== -1; start = text.indexOf('"', from)) {
    let end = start + 1;
    while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
    const r = scrubText(text.slice(start, end + 1), secrets);
    redactions += r.redactions;
    out.push(text.slice(from, start), r.text);
    from = end + 1;
  }
  return { text: out.join("") + text.slice(from), redactions };
}

/** JSON, or one JSON value per line. */
function isJson(text) {
  const parses = (s) => {
    try {
      return JSON.parse(s), true;
    } catch {
      return false;
    }
  };
  return parses(text) || text.split("\n").every((l) => !l.trim() || parses(l));
}

// The run's own identifiers and paths, which QAGaze reads back: never a place for a secret, and useless once rewritten.
const OWN = new Set([
  ...["type", "status", "id", "flow", "kind", "mode", "state", "scriptState", "impact", "where", "before"],
  ...["script", "spec", "file", "log", "path", "screenshot", "errorScreenshot", "trace", "traceZip"],
  ...["previousRun", "startedAt", "finishedAt", "only", "tag", "tags", "notBuilt", "skippedByMode", "disabled", "changedDuringRun"],
]);
/** Without terminal codes and other control characters: printed with a page's text, they could erase a line or forge one. */
const plainText = (s) => stripVTControlCharacters(s).replace(/[\0-\x08\x0b-\x1f\x7f-\x9f]/g, "");
/** Redact the strings inside a parsed value (an event, a result), except the run's own identifiers. */
export function scrubValue(v, secrets, key = "") {
  if (typeof v === "string") return OWN.has(key) ? v : dropCutSecret(scrubText(plainText(v), secrets).text, secrets);
  if (Array.isArray(v)) return v.map((x) => scrubValue(x, secrets, key));
  // `data` (note()) and `env` (--env) hold the user's own names, so a key there says nothing, and may be a secret itself.
  const theirs = key === "data" || key === "env";
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [theirs ? scrubText(k, secrets).text : k, scrubValue(x, secrets, theirs ? key : k)]));
  return v;
}

/** The runtime cuts long evidence (300 characters and up): drop the start of a secret left at the very end. */
function dropCutSecret(text, secrets) {
  if (text.length < 300) return text;
  for (const s of secretForms(secrets)) for (let n = s.length - 1; n >= 8; n--) if (text.endsWith(s.slice(0, n))) return `${text.slice(0, -n)}[REDACTED]`;
  return text;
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
    const out = (/\.(trace|network|json|stacks)$/i.test(name) && isJson(text) ? scrubJson : scrubText)(text, forms);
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

// Built from redacted values (scrubValue). A text replace here could only break an id, a path or the page's own code.
const CLEAN = /^(results\.json|live\.(jsonl|md)|(summary|review)\.md|report\.html)$/;
/** Redact the text files of a run dir. Returns how many redactions it holds now, and in how many files. */
export function scrubDir(dir, secrets) {
  let files = 0;
  let redactions = 0;
  for (const file of walk(dir)) {
    const before = textOf(file);
    if (before === null) continue;
    const scrub = /\.jsonl?$/i.test(file) && isJson(before) ? scrubJson : scrubText;
    const text = CLEAN.test(path.relative(dir, file)) ? before : scrub(before, secrets).text;
    if (text !== before) writeFileSync(file, text);
    const n = text.split("[REDACTED]").length - 1;
    redactions += n;
    if (n) files++;
  }
  return { files, redactions };
}
