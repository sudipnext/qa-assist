// Redact secret values (from .env.qa) and well-known token shapes from every text file in a run dir.
// Screenshots can't be scrubbed afterwards; the runtime masks secret fields before taking them.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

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
