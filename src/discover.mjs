// discover: read-only look at which local ports answer HTTP, so the agent can suggest a baseUrl.
// It lists listening TCP ports (ss, lsof, or a fixed list of common dev ports) and sends one GET / to each.
// It never starts, stops or changes anything.
import { execFileSync } from "node:child_process";
import { readlinkSync } from "node:fs";
import { c, parseArgs, UsageError, which } from "./util.mjs";

export const COMMON_PORTS = [80, 3000, 3001, 4000, 4200, 5000, 5001, 5173, 8000, 8080, 8888];
const TIMEOUT_MS = 2000;
const BODY_LIMIT = 64 * 1024;

/** Split "host:port" as printed by ss / lsof ("0.0.0.0:80", "[::]:80", "*:80", "127.0.0.53%lo:53", "[fd7a::1]%tailscale0:80"). */
function splitHostPort(addr) {
  const m = /^(.*):(\d+)$/.exec(addr);
  if (!m) return null;
  const host = m[1].replace(/%[^\]]*/, "").replace(/^\[|\]$/g, ""); // the zone may follow the bracket: [fd7a::1]%tailscale0
  return { host, port: Number(m[2]) };
}

/** `ss -ltnpH` → [{ host, port, process, pid }]. The process column only shows for your own processes. */
export function parseSs(text) {
  const out = [];
  for (const line of text.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] !== "LISTEN" || cols.length < 4) continue;
    const hp = splitHostPort(cols[3]);
    if (!hp) continue;
    const proc = /users:\(\("([^"]+)",pid=(\d+)/.exec(line);
    out.push({ ...hp, process: proc?.[1] ?? null, ...(proc && { pid: Number(proc[2]) }) });
  }
  return dedupe(out);
}

/** `lsof -nP -iTCP -sTCP:LISTEN` → [{ host, port, process }]. */
export function parseLsof(text) {
  const out = [];
  for (const line of text.split("\n")) {
    const m = /^(\S+)\s.*\bTCP\s+(\S+)\s+\(LISTEN\)/.exec(line);
    if (!m) continue;
    const hp = splitHostPort(m[2]);
    if (hp) out.push({ ...hp, process: m[1].replace(/\\x20/g, " ") });
  }
  return dedupe(out);
}

/** One entry per port (IPv4 and IPv6 listeners of the same port collapse; one localhost reaches wins), sorted by port. */
function dedupe(list) {
  const byPort = new Map();
  for (const e of list) {
    const prev = byPort.get(e.port);
    if (!prev || (!isLocal(prev.host) && isLocal(e.host))) byPort.set(e.port, e);
    else if (!prev.process && e.process) Object.assign(prev, { process: e.process, ...(e.pid && { pid: e.pid }) });
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

/** Reachable through localhost: loopback or all interfaces. */
export function isLocal(host) {
  return host === "*" || host === "0.0.0.0" || host === "::" || host === "::1" || host === "localhost" || /^127\./.test(host) || host === "::ffff:127.0.0.1";
}

/** The page <title>, whitespace collapsed, common entities decoded, at most 80 chars. */
export function extractTitle(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html ?? "");
  if (!m) return null;
  const ent = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
  const t = m[1]
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (all, e) => {
      if (/^#x/i.test(e)) return String.fromCodePoint(parseInt(e.slice(2), 16));
      if (/^#/.test(e)) return String.fromCodePoint(Number(e.slice(1)));
      return ent[e.toLowerCase()] ?? all;
    })
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return null;
  return t.length > 80 ? `${t.slice(0, 79)}…` : t;
}

/** Listening ports and where they came from: ss (Linux), lsof (macOS), else the common dev ports. */
export function listeningPorts() {
  const tries = [
    ["ss", ["-ltnpH"], parseSs],
    ["lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], parseLsof],
  ];
  for (const [cmd, args, parse] of tries) {
    if (!which(cmd)) continue;
    try {
      const text = execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
      return { source: cmd, ports: parse(text) };
    } catch (e) {
      // lsof exits 1 when nothing listens; its stdout is still valid.
      if (cmd === "lsof" && typeof e.stdout === "string") return { source: cmd, ports: parseLsof(e.stdout) };
    }
  }
  return { source: "common-ports", ports: COMMON_PORTS.map((port) => ({ host: "localhost", port, process: null })) };
}

async function readLimited(res) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < BODY_LIMIT) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } catch {
    // timed out mid-body: keep what arrived (the <title> is near the top)
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The folder a process runs in (Linux, your own processes), to tell this repo's app from another's; else null. */
function cwdOf(pid) {
  try {
    return pid ? readlinkSync(`/proc/${pid}/cwd`) : null;
  } catch {
    return null;
  }
}

/** GET / on one port. Returns null when the port doesn't speak HTTP (or doesn't answer in time). */
export async function probe({ host, port, process: proc, pid }) {
  const local = isLocal(host);
  const wildcard = host === "*" || host === "0.0.0.0" || host === "::" || host === "localhost";
  const target = wildcard ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
  const shown = local ? "localhost" : target;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const attempt = async (h) => {
    const res = await fetch(`http://${h}:${port}/`, { redirect: "manual", signal, headers: { accept: "text/html,*/*" } });
    const type = res.headers.get("content-type") ?? "";
    const body = /html/i.test(type) ? await readLimited(res) : (res.body?.cancel().catch(() => {}), "");
    return {
      port,
      url: `http://${shown}:${port}`,
      status: res.status,
      title: extractTitle(body),
      server: res.headers.get("server"),
      location: res.headers.get("location"),
      process: proc ?? null,
      cwd: cwdOf(pid),
    };
  };
  try {
    return await attempt(target);
  } catch {
    // An app that listens only on IPv6 ([::] or ::1, as Vite does on macOS) doesn't answer on 127.0.0.1.
    if ((host === "::" || host === "localhost") && !signal.aborted) {
      try {
        return await attempt("[::1]");
      } catch {}
    }
    return null;
  }
}

export async function discover({ ports } = {}) {
  const listed = ports?.length
    ? { source: "--ports", ports: ports.map((port) => ({ host: "localhost", port, process: null })) }
    : listeningPorts();
  // A port bound only to another address (a VPN's, the LAN's) isn't on localhost: named, not asked.
  const local = listed.ports.filter((p) => isLocal(p.host));
  const results = await Promise.all(local.map((p) => probe(p)));
  return {
    source: listed.source,
    apps: results.filter(Boolean),
    skipped: local.filter((_, i) => !results[i]).map((p) => p.port),
    notChecked: listed.ports.filter((p) => !isLocal(p.host)).map(({ host, port }) => ({ host, port })),
  };
}

export async function cmdDiscover(argv) {
  const args = parseArgs(argv, { json: "bool", ports: "list", help: "bool" });
  if (args.help)
    return console.log(`qagaze discover [--json] [--ports 3000,8080]

Read-only: list local TCP ports that answer HTTP, with status, page title, server header, process and (on
Linux) the folder it runs in, to help pick app.baseUrl. Ports bound only to another address (VPN, LAN)
are named, not checked. Finds listening ports with \`ss\` (Linux) or \`lsof\` (macOS), else tries common dev ports
(${COMMON_PORTS.join(", ")}). Sends one GET / per port (2 s timeout, redirects not followed).
Starts, stops and changes nothing.
--ports  only check these ports`), 0;
  const ports = args.ports?.map((p) => {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new UsageError(`--ports: not a port number: ${p}`);
    return n;
  });
  const found = await discover({ ports });
  if (args.json) return console.log(JSON.stringify(found, null, 2)), 0;

  const from = { ss: "ss", lsof: "lsof", "common-ports": "common dev ports (no ss or lsof found)", "--ports": "--ports" }[found.source];
  console.log(c.dim(`ports from ${from}; ${found.apps.length} answer HTTP`));
  const notChecked = found.notChecked.length ? `not checked, bound to another address: ${found.notChecked.map((p) => `${p.host.includes(":") ? `[${p.host}]` : p.host}:${p.port}`).join(", ")}` : null;
  if (!found.apps.length) {
    console.log("no local HTTP apps found");
    if (notChecked) console.log(c.dim(notChecked));
    return 0;
  }
  const rows = found.apps.map((a) => [
    a.url,
    String(a.status) + (a.location ? ` → ${a.location}` : ""),
    a.title ?? "-",
    a.server ?? "-",
    a.process ?? "-",
    a.cwd ?? "",
  ]);
  const head = ["URL", "STATUS", "TITLE", "SERVER", "PROCESS", "FOLDER"];
  const w = head.map((h, i) => Math.min(i === 1 ? 32 : 48, Math.max(h.length, ...rows.map((r) => r[i].length))));
  const fmt = (r) => r.map((v, i) => (i === r.length - 1 ? v : (v.length > w[i] ? `${v.slice(0, w[i] - 1)}…` : v).padEnd(w[i]))).join("  ").trimEnd();
  console.log(c.dim(fmt(head)));
  for (const r of rows) console.log(fmt(r));
  if (found.skipped.length) console.log(c.dim(`\nnot HTTP or no answer: ${found.skipped.join(", ")}`));
  if (notChecked) console.log(c.dim(`${found.skipped.length ? "" : "\n"}${notChecked}`));
  return 0;
}
