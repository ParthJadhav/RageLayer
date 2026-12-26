import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);

test("the installed html-to-image ESM build includes the complete pinned patch", () => {
  const read = (path) => JSON.parse(readFileSync(new URL(path, root), "utf8"));
  const manifest = read("package.json");
  const directory = "node_modules/html-to-image";
  const installed = read(`${directory}/package.json`);
  expect(installed.version).toBe(manifest.devDependencies["html-to-image"]);
  expect(installed.module).toBe("es/index.js");
  const patch = manifest.patchedDependencies[`html-to-image@${installed.version}`];
  expect(patch).toBeDefined();
  // A dry reverse application checks every hunk without writing to the install.
  execFileSync("git", ["apply", "--reverse", "--check", `--directory=${directory}`, patch], {
    cwd: fileURLToPath(root),
  });
});

test("html-to-image keeps property indexes stable while the root style changes", () => {
  // The patch stores values by index, but the function supplying the names is
  // outside its hunks. Isolate the dependency's module cache from other tests.
  const probe = `
    import { deepStrictEqual } from "node:assert/strict";
    import { getStyleProperties } from "html-to-image/es/util.js";
    const names = ["color", "--ink", "--paper"];
    globalThis.document = { documentElement: {} };
    globalThis.window = { getComputedStyle: () => names };
    const options = {};
    const initial = getStyleProperties(options);
    const expected = [...names];
    names.reverse();
    deepStrictEqual(initial, expected);
    deepStrictEqual(getStyleProperties(options), expected);
  `;
  execFileSync(process.execPath, ["-e", probe], { cwd: fileURLToPath(root) });
});
