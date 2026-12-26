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

test("snapshot variables charge shared nodes for metadata and distinct arrays for all slots", () => {
  // Isolate the module's cached property list and use a small budget to force fallback.
  const probe = `
    import { deepStrictEqual, equal, ok } from "node:assert/strict";
    import { cloneNode } from "html-to-image/es/clone-node.js";
    import "./tests/support/dom.mjs";
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = ".page{--ink:red;--paper:blue}.page.changed{--paper:orange}";
    const child = document.body.appendChild(document.createElement("span"));
    child.className = "page";

    // Clone as a child so the per-capture map is still available for inspection.
    const nodes = new Map();
    const vars = { nodes, left: 384 };
    const includeStyleProperties = [...Array(126).fill("color"), "--ink", "--paper"];
    const copy = () => cloneNode(child, { vars, includeStyleProperties });
    const first = await copy();
    deepStrictEqual(nodes.get(first).slice(-2), ["red", "blue"]);
    const left = vars.left;
    ok(left < 384 - includeStyleProperties.length);
    const shared = await copy();
    equal(nodes.get(shared), nodes.get(first));
    equal(left - vars.left, 32);

    // Enough for the changed string, but not a second 128-slot array.
    child.classList.add("changed");
    const fallback = await copy();
    equal(nodes.has(fallback), false);
    equal(fallback.style.getPropertyValue("--ink"), "red");
    equal(fallback.style.getPropertyValue("--paper"), "orange");
    equal(nodes.get(first).at(-1), "blue");
  `;
  execFileSync(process.execPath, ["-e", probe], { cwd: fileURLToPath(root) });
});
