import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const expected = {
  "dist/index.js": ["createRageLayer", "mountRageLayer", "RageLayerEngine"],
  "dist/engine/index.js": ["RageLayerEngine"],
  "dist/tools/index.js": ["baseTools", "hammer", "broom"],
  "dist/tools/heavy.js": ["heavyTools", "blackHole", "rocketLauncher"],
  "dist/tools/advanced.js": ["advancedTools", "gravityGun", "laserCutter", "acidSprayer"],
  "dist/lazy/index.js": [
    "loadBaseTools",
    "loadHeavyTools",
    "loadAdvancedTools",
    "loadDefaultTools",
  ],
  "dist/sdk/index.js": ["defineTool", "createTool", "createRateLimiter"],
  "dist/react/index.js": ["RageLayer", "useRageLayer"],
  "dist/vue/index.js": ["useRageLayer"],
  "dist/svelte/index.js": ["rageLayer", "createRageLayer"],
  "dist/element/index.js": ["RageLayerElement", "defineRageLayerElement"],
  "dist/toolbar/index.js": ["ToolbarModel", "DEFAULT_STRINGS", "resolveStrings"],
};

for (const [file, names] of Object.entries(expected)) {
  const source = await readFile(file, "utf8");
  if (file.includes("/react/")) {
    if (!source.startsWith('"use client";')) {
      throw new Error(`${file} lost its React client boundary`);
    }
    if (!source.includes("__PURE__")) {
      throw new Error(`${file} lost its JSX tree-shaking annotations`);
    }
    const map = JSON.parse(await readFile(`${file}.map`, "utf8"));
    if (
      !source.includes("sourceMappingURL=index.js.map") ||
      !map.mappings ||
      !map.sources.some((path) => path.endsWith(".tsx"))
    ) {
      throw new Error(`${file} lost its source map to the original TSX`);
    }
  }

  const module = await import(new URL(`../${file}`, import.meta.url).href);
  for (const name of names) {
    if (!(name in module)) throw new Error(`${file} does not export ${name}`);
  }
}

const removedExports = {
  "dist/index.js": [
    "BUILT_IN_MATERIALS",
    "MaterialSystem",
    "RAGELAYER_MATERIAL_ATTR",
    "drawFrost",
    "freezeRay",
    "freezeArt",
    "wreckingBall",
    "wreckingBallArt",
    "glitchGun",
    "glitchGunArt",
    // Renamed in 1.0.0 with no alias; the old names must not come back.
    "DestroyerEngine",
  ],
  "dist/engine/index.js": ["DestroyerEngine"],
  "dist/tools/heavy.js": ["freezeRay"],
  "dist/tools/advanced.js": ["wreckingBall", "glitchGun"],
};

for (const [file, names] of Object.entries(removedExports)) {
  const module = await import(new URL(`../${file}`, import.meta.url).href);
  for (const name of names) {
    if (name in module) throw new Error(`${file} still exports removed API ${name}`);
  }
}

const reactTypes = await readFile("dist/react/index.d.ts", "utf8");
if (reactTypes.startsWith('"use client";')) {
  throw new Error("dist/react/index.d.ts must not contain the JavaScript client directive");
}

const rootTypes = await readFile("dist/index.d.ts", "utf8");
for (const name of [
  "MaterialDefinition",
  "MaterialSystem",
  "BuiltInMaterialId",
  "RAGELAYER_MATERIAL_ATTR",
  "freezeRay",
  "drawFrost",
  "wreckingBall",
  "glitchGun",
  // Renamed in 1.0.0 with no alias.
  "DestroyerEngine",
  "DestroyerEngineApi",
  "DestroyerOptions",
  "DestroyerStrings",
  "DestroyerToolStrings",
]) {
  if (new RegExp(`\\b${name}\\b`).test(rootTypes)) {
    throw new Error(`dist/index.d.ts still declares removed API ${name}`);
  }
}
if (/\bmelt\s*\(/.test(rootTypes) || /["']ice["']/.test(rootTypes)) {
  throw new Error("dist/index.d.ts still declares freeze-specific melt/ice support");
}

// Removed in 2.0.0: keyboard aiming and the whole-page collapse. These are
// class members and interface fields rather than module exports, so the export
// guard above cannot see them — and `dist/index.d.ts` only re-exports the type
// chunks, so scanning it alone would pass vacuously. Scan every emitted chunk.
const typeChunks = (await readdir("dist", { recursive: true }))
  .filter((name) => name.endsWith(".d.ts"))
  .map((name) => `dist/${name}`);
const removedMembers = [
  [/\bsetAim\s*\(/, "engine.setAim()"],
  [/^\s*(?:get\s+)?aim\s*[?]?\s*[:(]/m, "engine.aim / ToolbarState.aim"],
  [/\bcollapse\s*\(\s*\)\s*:/, "engine.collapse()"],
  [/\bcollapseMs\b/, "PerformanceFrameBreakdown.collapseMs"],
  [/\b(?:keyboardCursor|keyboardCursorHint|keyboardMoved|keyboardStruck)\b/, "the aiming strings"],
  [/\b(?:aimStep|strikeHoldMs)\b/, "the aiming ToolbarModel options"],
  [/\b(?:startAiming|stopAiming|moveAim|strikeAtAim)\b/, "the ToolbarModel aiming methods"],
  [/\bannouncement\b/, "ToolbarState.announcement"],
];
for (const file of typeChunks) {
  const source = await readFile(file, "utf8");
  for (const [pattern, label] of removedMembers) {
    if (pattern.test(source)) throw new Error(`${file} still declares removed API: ${label}`);
  }
}

// Engine-bearing entries include the vendored html-to-image capture chunk
// (bundled so dist works without a bundler; loaded lazily but reached through
// the engine's dynamic import, which this graph walk deliberately counts).
// Roughly 8% headroom over the real figures, so ordinary work fits and a
// structural regression does not. These are well below what the source's
// comment density suggests because the build strips JSDoc from the JavaScript
// output while keeping it in the `.d.ts` files (see tsdown.config.ts).
// Last refreshed after the performance-telemetry pass (per-subsystem frame
// breakdown, surface upload counters, GPU timer queries) grew the engine core
// by ~6 KiB.
const budgets = {
  "dist/index.js": { raw: 434 * 1024, gzip: 119 * 1024 },
  // The standalone snapshot stack needs one more raw KiB for the bounded
  // variable table and stylesheet fallbacks. Keep the 86 KiB gzip cap. Review
  // #96 first and revisit this allowance with its smaller engine build.
  "dist/engine/index.js": { raw: 329 * 1024, gzip: 86 * 1024 },
  "dist/tools/index.js": { raw: 84 * 1024, gzip: 25 * 1024 },
  "dist/tools/heavy.js": { raw: 49 * 1024, gzip: 17 * 1024 },
  "dist/tools/advanced.js": { raw: 33 * 1024, gzip: 11 * 1024 },
  "dist/lazy/index.js": { raw: 123 * 1024, gzip: 37 * 1024 },
  "dist/sdk/index.js": { raw: 4 * 1024, gzip: 2 * 1024 },
  "dist/react/index.js": { raw: 441 * 1024, gzip: 121 * 1024 },
  "dist/vue/index.js": { raw: 440 * 1024, gzip: 120 * 1024 },
  "dist/svelte/index.js": { raw: 410 * 1024, gzip: 111 * 1024 },
  // The custom element carries the engine plus the default toolset, the same
  // as any other ready-made toolbar entry.
  "dist/element/index.js": { raw: 438 * 1024, gzip: 120 * 1024 },
  // Headless: the toolbar model, the strings and the icon baker, with no
  // engine and no tools. This is the one to watch — if it ever approaches the
  // others, something has pulled the engine back into it.
  "dist/toolbar/index.js": { raw: 49 * 1024, gzip: 17 * 1024 },
};

async function entryGraph(file, seen = new Set()) {
  const absolute = resolve(file);
  if (seen.has(absolute)) return seen;
  seen.add(absolute);
  const source = await readFile(absolute, "utf8");
  const imports = source.matchAll(/(?:from\s*|import\s*\()\s*["'](\.[^"']+\.js)["']/g);
  for (const match of imports) await entryGraph(resolve(dirname(absolute), match[1]), seen);
  return seen;
}

function kib(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

for (const [entry, budget] of Object.entries(budgets)) {
  const graph = await entryGraph(entry);
  let raw = 0;
  let gzip = 0;
  for (const file of graph) {
    const source = await readFile(file);
    raw += source.byteLength;
    gzip += gzipSync(source, { level: 9 }).byteLength;
  }
  if (raw > budget.raw || gzip > budget.gzip) {
    throw new Error(
      `${entry} exceeds its bundle budget: ${kib(raw)} raw / ${kib(gzip)} gzip ` +
        `(limits: ${kib(budget.raw)} / ${kib(budget.gzip)})`,
    );
  }
  console.log(`${entry}: ${kib(raw)} raw / ${kib(gzip)} gzip`);
}

console.log("Distribution entry points, client boundary, and bundle budgets are valid.");
