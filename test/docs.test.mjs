// docs/GUIDE.md section 8 lists every command's options by hand; this compares them with what `--help` offers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { CLI, here } from "./helpers.mjs";

const helpOf = async (...args) => (await promisify(execFile)(process.execPath, [CLI, ...args, "--help"])).stdout;
const flags = (text) => text.match(/--[a-z][a-z-]*/g) ?? [];

/** The options a help text offers: in its usage lines, and at the start of a line of its option list. The rest is prose. */
function helpOptions(cmd, help) {
  const usage = help.split("\n").filter((l) => l.startsWith(`qagaze ${cmd}`));
  const listed = help.split("\n").filter((l) => /^\s*--/.test(l)).map((l) => l.trim().split(/\s{2,}/)[0]);
  return new Set(flags([...usage, ...listed].join("\n")));
}

/** The same from the guide's tables: { command: options }. A row of "`run` and `crawl`" says which of the two it's for. */
function guideOptions(guide) {
  const out = {};
  const add = (cmd, list) => (out[cmd] = new Set([...(out[cmd] ?? []), ...list]));
  for (const [, first, rest] of guide.split("\n## 8. Commands\n")[1].split("\n### Exit codes\n")[0].matchAll(/^\| (`.+?) \| (.*)\|$/gm)) {
    const cmd = /^`qagaze ([a-z-]+)/.exec(first)?.[1];
    if (cmd) add(cmd, flags(first + rest));
    else for (const c of { both: ["run", "crawl"], run: ["run"], crawl: ["crawl"] }[rest.split(" | ")[0]]) add(c, flags(first));
  }
  return out;
}

/** What differs, one line each. */
function differences(helps, guide) {
  const documented = guideOptions(guide);
  return Object.entries(helps).flatMap(([cmd, help]) => {
    const offered = helpOptions(cmd, help);
    const inGuide = documented[cmd];
    if (!inGuide) return [`${cmd}: not in the guide`];
    return [...[...offered].filter((x) => !inGuide.has(x)).map((x) => `${cmd} ${x}: only in --help`), ...[...inGuide].filter((x) => !offered.has(x)).map((x) => `${cmd} ${x}: only in the guide`)];
  });
}

test("docs/GUIDE.md section 8 lists the commands and options that --help offers, no more and no less", async () => {
  const commands = [...(await helpOf()).matchAll(/^ {2}([a-z][a-z-]+)(?= )/gm)].map((m) => m[1]);
  assert.ok(commands.length >= 20, commands.join());
  const helps = Object.fromEntries(await Promise.all(commands.map(async (cmd) => [cmd, await helpOf(cmd)])));
  const guide = readFileSync(path.join(here, "..", "docs", "GUIDE.md"), "utf8");
  assert.deepEqual(differences(helps, guide), []);

  // And it does see one that is missing on either side.
  assert.deepEqual(differences(helps, guide.replace("| `--fail-fast` |", "| `--fail-soon` |")), ["run --fail-fast: only in --help", "run --fail-soon: only in the guide"]);
  assert.deepEqual(differences(helps, guide.replace("| `--depth <n>` | crawl |", "| `--depth <n>` | both |")), ["run --depth: only in the guide"]);
  assert.deepEqual(differences({ ...helps, inbox: helps.inbox.replace("--peek ", "--look ") }, guide), ["inbox --look: only in --help"]);
  assert.deepEqual(differences(helps, guide.replace("| `qagaze stop [run] [--all]` |", "| `qagaze halt` |")), ["stop: not in the guide"]);
});
