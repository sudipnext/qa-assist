// QA modes: how much a QA run may change, chosen once by the user (qa.config.json `mode`, or
// `--mode` for one run). Each flow says what it does to data (front matter `data:`); a run skips
// the flows its mode doesn't allow. The mode goes by that label: it doesn't stop a script that writes
// although its flow says `read`.
//
//   mode        runs flows with data:   meant for
//   read-only   read                    a shared or deployed environment (staging), a first look
//   standard    read, write             the default: flows create, change and delete their own test
//                                       data through the app's UI, and clean up after themselves
//   full        read, write, setup      a local or throwaway environment: also sign up test accounts
//                                       and seed or reset data with the repo's own dev tools

export const MODES = ["read-only", "standard", "full"];
export const DEFAULT_MODE = "standard";
export const DATA_LEVELS = ["read", "write", "setup"];
/** A flow without `data:` is treated as `write`: it may change data, so read-only mode skips it. */
export const DEFAULT_DATA = "write";

export const MODE_TEXT = {
  "read-only": "look, don't touch: browse and sign in with the accounts you gave; no creating, changing or deleting",
  standard: "flows create, change and delete their own test data through the app, and clean up; no sign-ups, no database access",
  full: "also signs up test accounts and seeds or resets data with the repo's own dev tools (local or throwaway environments)",
};

export const DATA_TEXT = {
  read: "only looks",
  write: "creates or changes its own test data",
  setup: "signs up accounts or seeds/resets data",
};

const ALLOWS = { "read-only": ["read"], standard: ["read", "write"], full: ["read", "write", "setup"] };

/** A problem with a mode value (null when it's fine). */
export function modeProblem(mode) {
  return MODES.includes(mode) ? null : `mode must be one of ${MODES.join(", ")} (got ${JSON.stringify(mode)})`;
}

export function flowData(flow) {
  return flow.data ?? DEFAULT_DATA;
}

/** Why `mode` doesn't let this flow run, or null when it does. */
export function modeBlocker(mode, flow) {
  const data = flowData(flow);
  if (!DATA_LEVELS.includes(data)) return `\`data: ${data}\` is none of ${DATA_LEVELS.join(", ")}`;
  if (ALLOWS[mode].includes(data)) return null;
  const needs = data === "setup" ? "full" : "standard";
  return `mode ${mode}: this flow ${DATA_TEXT[data]} (data: ${data}${flow.data ? "" : ", the default"}); needs mode ${needs}`;
}

/** True for localhost, loopback, *.localhost and *.test hosts: places a run can't hurt anyone else. */
export function isLocalUrl(url) {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return h === "localhost" || h === "::1" || /^127\./.test(h) || h === "0.0.0.0" || h.endsWith(".localhost") || h.endsWith(".test");
  } catch {
    return false;
  }
}

/** A warning line when the mode is risky for where the app runs, else null. `flows`: the ones that will run. */
export function modeWarning(mode, baseUrl, flows = []) {
  if (isLocalUrl(baseUrl)) return null;
  if (mode === "full") return `mode full on ${baseUrl}, which isn't local: setup flows will sign up accounts and change data there`;
  const writes = flows.filter((f) => flowData(f) === "write").map((f) => f.id);
  if (writes.length) return `mode ${mode} on ${baseUrl}, which isn't local: ${writes.join(", ")} will create, change and delete data there (--mode read-only only looks)`;
  return null;
}
