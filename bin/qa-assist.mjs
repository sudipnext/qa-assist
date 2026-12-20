#!/usr/bin/env node
// qa-assist: the old name of qagaze, kept as a second bin for 0.6 only.
process.stderr.write("qa-assist is now qagaze; this alias goes away in 0.7\n");
await import("./qagaze.mjs");
