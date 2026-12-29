import { minify } from "terser";
import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "engine/index": "src/engine-entry.ts",
    "tools/index": "src/tools-entry.ts",
    "tools/heavy": "src/heavy-tools-entry.ts",
    "tools/advanced": "src/advanced-tools-entry.ts",
    "sdk/index": "src/sdk.ts",
    "lazy/index": "src/lazy.ts",
    "react/index": "src/react/index.ts",
    "vue/index": "src/vue/index.ts",
    "svelte/index": "src/svelte/index.ts",
    "element/index": "src/element-entry.ts",
    "toolbar/index": "src/toolbar-entry.ts",
  },
  format: ["esm"],
  // Source maps already identify modules. Omit redundant region comments.
  inputOptions: { experimental: { attachDebugInfo: "none" } },
  platform: "browser",
  target: "es2020",
  dts: true,
  sourcemap: true,
  // The default "dce-only" pass would reformat the compact chunks after renderChunk.
  minify: false,
  clean: true,
  deps: {
    neverBundle: ["react", "react-dom", "vue"],
    // Inlined (as a lazy chunk — it is only ever dynamically imported) so the
    // dist bundle works without a bundler: the demo, harnesses, benchmarks and
    // CDN users all load dist/index.js directly, where a bare specifier would
    // fail to resolve and silently degrade capture to overlay mode.
    alwaysBundle: ["html-to-image"],
  },
  banner: ({ fileName }) => (fileName.startsWith("react/") ? { js: '"use client";' } : undefined),
  plugins: [
    {
      // Rolldown's whitespace minifier also strips the PURE hints consumers need.
      name: "compact-runtime",
      async renderChunk(code, chunk) {
        if (!chunk.fileName.endsWith(".js")) return;
        const result = await minify(code, {
          module: true,
          ecma: 2020,
          // Join adjacent declarations without enabling general compression.
          compress: { defaults: false, join_vars: true, keep_infinity: true },
          // Shorten locals in the engine and lazy snapshot chunks to keep capture
          // handling within the engine's distribution budget.
          // Preserve function and class names for diagnostics.
          mangle:
            chunk.facadeModuleId?.endsWith("/src/snapshot.ts") ||
            chunk.moduleIds.some((id) => id.endsWith("/src/capture-controller.ts"))
              ? { keep_classnames: true, keep_fnames: true }
              : false,
          format: { comments: "all", preserve_annotations: true },
          sourceMap: true,
        });
        if (result.code == null || typeof result.map !== "string") {
          throw new Error(`Missing code or source map for ${chunk.fileName}`);
        }
        return { code: result.code, map: result.map };
      },
    },
  ],
  outputOptions: {
    // This codebase explains itself at length, and none of that prose is for
    // the consumer: it was ~28% of the shipped gzip. JSDoc is dropped from the
    // JavaScript bundle (the `.d.ts` files keep theirs, so editor tooltips are
    // unaffected) while two categories are deliberately preserved —
    // `annotation`, because `@__PURE__` is what makes tree-shaking work, and
    // `legal`, because the bundled html-to-image ships an MIT notice that has
    // to travel with the copy.
    comments: { legal: true, annotation: true, jsdoc: false },
  },
});
