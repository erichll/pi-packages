// Tests exercise our TypeScript (including parameter properties) and the
// permission system's published .ts sources with extensionless imports.
// Node 26 only strips types, and Node does not strip under node_modules.
// Use the same test-only transform on all supported Node versions.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

const localRoots = ["../src/", "./"].map((path) => new URL(path, import.meta.url).href);

export function resolve(specifier, context, nextResolve) {
  try {
    return nextResolve(specifier, context);
  } catch (error) {
    if (
      error?.code !== "ERR_MODULE_NOT_FOUND" ||
      (!specifier.startsWith(".") &&
        !specifier.startsWith("file:") &&
        !specifier.startsWith("#"))
    ) {
      throw error;
    }
    return nextResolve(`${specifier}.ts`, context);
  }
}

export function load(url, context, nextLoad) {
  if (
    !url.startsWith("file:") ||
    !url.endsWith(".ts") ||
    (!url.includes("/node_modules/") && !localRoots.some((root) => url.startsWith(root)))
  ) {
    return nextLoad(url, context);
  }
  const filename = fileURLToPath(url);
  return {
    format: "module",
    shortCircuit: true,
    source: transformSync(readFileSync(filename, "utf8"), {
      loader: "ts",
      format: "esm",
      sourcefile: filename,
      sourcemap: "inline",
    }).code,
  };
}
