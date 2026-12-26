import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

test("the installed html-to-image ESM build includes the complete pinned patch", () => {
  const root = new URL("../", import.meta.url);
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
