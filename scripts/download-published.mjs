/**
 * Download the tarball npm serves for the version that was just published.
 *
 * npm can accept a publish several minutes before the registry serves it, so a
 * missing version is retried rather than treated as a failure straight away.
 */

import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const RETRY_MS = 15_000;
const TIMEOUT_MS = 10 * 60_000;

function npmPack(version) {
  const result = spawnSync("npm", ["pack", `ragelayer@${version}`, "--ignore-scripts"], {
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  return result.status === 0;
}

/** `pack` returns whether the download succeeded; it, `sleep` and `now` are injectable for tests. */
export async function downloadPublished(
  version,
  { pack = npmPack, sleep = delay, now = Date.now } = {},
) {
  const startedAt = now();
  while (!(await pack(version))) {
    if (now() - startedAt >= TIMEOUT_MS) {
      throw new Error(`ragelayer@${version} did not become available from the registry in time`);
    }
    console.log(`ragelayer@${version} is not available yet; retrying in ${RETRY_MS / 1000}s`);
    await sleep(RETRY_MS);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const manifest = await readFile(new URL("../package.json", import.meta.url), "utf8");
  try {
    await downloadPublished(JSON.parse(manifest).version);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
