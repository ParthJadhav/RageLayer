import { describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { downloadPublished, npmPack } from "../scripts/download-published.mjs";

/** A registry that starts serving the version once the fake clock reaches `availableAt`. */
function fakeRegistry(availableAt) {
  let time = 0;
  const packed = [];
  const waits = [];
  return {
    packed,
    waits,
    options: {
      pack(version) {
        packed.push(version);
        return time >= availableAt;
      },
      async sleep(ms) {
        waits.push(ms);
        time += ms;
      },
      now: () => time,
    },
  };
}

async function quietly(run) {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    return await run();
  } finally {
    log.mockRestore();
  }
}

describe("downloading the published tarball", () => {
  test("returns on the first success without waiting", async () => {
    const registry = fakeRegistry(0);
    await downloadPublished("1.2.3", registry.options);
    expect(registry.packed).toEqual(["1.2.3"]);
    expect(registry.waits).toEqual([]);
  });

  test("keeps retrying when npm takes minutes to serve the version", async () => {
    const registry = fakeRegistry(5 * 60_000);
    await quietly(() => downloadPublished("1.2.3", registry.options));
    expect(registry.waits).toEqual(Array(20).fill(15_000));
    expect(registry.packed).toHaveLength(21);
  });

  test("gives up after ten minutes and names the missing version", async () => {
    const registry = fakeRegistry(Number.POSITIVE_INFINITY);
    await expect(quietly(() => downloadPublished("1.2.3", registry.options))).rejects.toThrow(
      "ragelayer@1.2.3 did not become available from the registry in time",
    );
    expect(registry.waits).toHaveLength(40);
    expect(registry.packed).toHaveLength(40);
  });

  test("limits every attempt to the time left, so a stalled npm cannot overrun", async () => {
    let time = 0;
    const limits = [];
    const attempt = downloadPublished("1.2.3", {
      // Each attempt stalls for four minutes unless its limit stops it sooner.
      pack(_version, timeoutMs = Number.POSITIVE_INFINITY) {
        limits.push(timeoutMs);
        time += Math.min(4 * 60_000, timeoutMs);
        return false;
      },
      async sleep(ms) {
        time += ms;
      },
      now: () => time,
    });
    await expect(quietly(() => attempt)).rejects.toThrow(
      "ragelayer@1.2.3 did not become available from the registry in time",
    );
    expect(limits).toEqual([600_000, 345_000, 90_000]);
    expect(time).toBeLessThanOrEqual(10 * 60_000 + 15_000);
  });

  test("stops an npm process that outlives its limit and reports a failed attempt", () => {
    // Stands in for npm: ignores SIGTERM and succeeds only after the limit.
    const stalled = (_command, _args, options) =>
      spawnSync("/bin/sh", ["-c", "trap '' TERM; exec /bin/sleep 3"], options);
    const startedAt = Date.now();
    expect(npmPack("1.2.3", 200, stalled)).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(2_500);
  });

  test("is what the release workflow runs after a successful publish", async () => {
    const workflow = await readFile(
      new URL("../.github/workflows/release.yml", import.meta.url),
      "utf8",
    );
    const step = workflow
      .split("- name: ")
      .find((part) => part.startsWith("Download published registry artifact"));
    expect(step).toContain("if: steps.changesets.outputs.published == 'true'");
    expect(step).toContain("run: node scripts/download-published.mjs");
  });
});
