// Preloaded with node --import: an install without axe-core.
import Module from "node:module";

const resolve = Module._resolveFilename;
Module._resolveFilename = function (name, ...rest) {
  if (name === "axe-core") throw new Error("Cannot find module 'axe-core'");
  return resolve.call(this, name, ...rest);
};
