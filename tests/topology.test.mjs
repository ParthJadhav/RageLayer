import { describe, expect, test } from "bun:test";
import {
  findDetachedPolygons,
  includeTopologySegment,
  polygonArea2,
  surfaceRuns,
} from "../src/topology.ts";

function distanceToSegment(x, y, [ax, ay, bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x - (ax + dx * t), y - (ay + dy * t));
}

function detached(cuts, bounds, pristineVoid = () => false) {
  const removed = (x, y) => cuts.some((cut) => distanceToSegment(x, y, cut) < 2.05);
  return findDetachedPolygons(
    {
      width: 200,
      height: 200,
      stateAt(x, y) {
        if (removed(x, y)) return 2;
        return pristineVoid(x, y) ? 0 : 1;
      },
    },
    bounds,
  );
}

describe("topology scan bounds", () => {
  test("starts with the unordered endpoints of the first segment", () => {
    expect(includeTopologySegment(null, 9, 4, 2, 12)).toEqual({
      x0: 2,
      y0: 4,
      x1: 9,
      y1: 12,
    });
  });

  test("expands one retained region across later segments", () => {
    const bounds = { x0: 10, y0: 20, x1: 30, y1: 40 };

    expect(includeTopologySegment(bounds, 22, 8, 46, 35)).toBe(bounds);
    expect(bounds).toEqual({ x0: 10, y0: 8, x1: 46, y1: 40 });
  });
});

describe("material topology", () => {
  test("equal corner pieces keep the first sheet and release the rest in scan order", () => {
    const pieces = findDetachedPolygons(
      {
        width: 93,
        height: 93,
        stateAt: (x, y) => (Math.floor(x / 3) === 15 || Math.floor(y / 3) === 15 ? 2 : 1),
      },
      { x0: 0, y0: 0, x1: 93, y1: 93 },
    );
    expect(pieces).toEqual([
      [48, 0, 93, 0, 93, 45, 48, 45],
      [0, 48, 45, 48, 45, 93, 0, 93],
      [48, 48, 93, 48, 93, 93, 48, 93],
    ]);
  });

  test("diagonal contact cannot join islands or transmit damage across pristine void", () => {
    const pieces = findDetachedPolygons(
      {
        width: 150,
        height: 150,
        stateAt(x, y) {
          if (x >= 42 && x < 60 && y >= 42 && y < 60) return 1;
          if (x >= 60 && x < 78 && y >= 60 && y < 78) return 1;
          if (x >= 42 && x < 57 && y >= 78 && y < 99) return 1;
          // The first island touches damage on its right. The second sees
          // only diagonal damage. The third has 35 cells, just under 320px².
          if (x >= 60 && x < 63 && y >= 54 && y < 57) return 2;
          if (x >= 57 && x < 60 && y >= 78 && y < 81) return 2;
          return 0;
        },
      },
      { x0: 54, y0: 54, x1: 90, y1: 90 },
    );
    expect(pieces).toEqual([[42, 42, 60, 42, 60, 60, 42, 60]]);
  });

  test("custom sources receive both probes in order even on void and clipped cells", () => {
    const probes = [];
    findDetachedPolygons(
      {
        width: 12.5,
        height: 12.5,
        stateAt(x, y) {
          probes.push([x, y]);
          return 0;
        },
      },
      { x0: 0, y0: 0, x1: 12, y1: 12 },
    );
    const offset = 3 * 0.28;
    expect(probes).toHaveLength(50);
    expect(probes.slice(0, 4)).toEqual([
      [1.5, 1.5],
      [1.5 - offset, 1.5 - offset],
      [4.5, 1.5],
      [4.5 + offset, 1.5 + offset],
    ]);
    expect(probes.slice(-2)).toEqual([
      [12.49, 12.49],
      [12.49 - offset, 12.49 - offset],
    ]);
  });

  test("an open cut releases nothing", () => {
    expect(
      detached(
        [
          [50.7, 50.3, 149.4, 51.1],
          [149.4, 51.1, 150.2, 149.8],
        ],
        { x0: 50, y0: 50, x1: 151, y1: 150 },
      ),
    ).toHaveLength(0);
  });

  test("an imperfect endpoint still closes the physical kerf", () => {
    const pieces = detached(
      [
        [50.7, 50.3, 149.4, 51.1],
        [149.4, 51.1, 150.2, 149.8],
        [150.2, 149.8, 49.8, 150.6],
        [49.8, 150.6, 52.8, 51.9],
      ],
      { x0: 49, y0: 50, x1: 151, y1: 151 },
    );
    expect(pieces).toHaveLength(1);
    expect(Math.abs(polygonArea2(pieces[0])) / 2).toBeGreaterThan(8_000);
  });

  test("a self-crossing trail releases the closed lobe", () => {
    const pieces = detached(
      [
        [40.3, 40.6, 160.1, 160.4],
        [160.1, 160.4, 39.7, 159.8],
        [39.7, 159.8, 160.5, 39.9],
      ],
      { x0: 39, y0: 39, x1: 161, y1: 161 },
    );
    expect(pieces).toHaveLength(1);
  });

  test("the document edge can complete a cut without dropping the main sheet", () => {
    const pieces = detached(
      [
        [50.4, 0, 50.7, 100.3],
        [50.7, 100.3, 150.2, 99.7],
        [150.2, 99.7, 150.6, 0],
      ],
      { x0: 50, y0: 0, x1: 151, y1: 101 },
    );
    expect(pieces).toHaveLength(1);
    expect(Math.abs(polygonArea2(pieces[0])) / 2).toBeLessThan(12_000);
  });

  test("a severed document corner falls instead of acting permanently anchored", () => {
    const pieces = detached([[0, 72.4, 74.1, 0]], { x0: 0, y0: 0, x1: 75, y1: 73 });
    expect(pieces).toHaveLength(1);
    expect(Math.abs(polygonArea2(pieces[0])) / 2).toBeGreaterThan(1_800);
    expect(Math.abs(polygonArea2(pieces[0])) / 2).toBeLessThan(3_500);
  });

  test("an existing hole participates in connectivity", () => {
    const pieces = detached(
      [
        [79.2, 100, 50.3, 100.2],
        [50.3, 100.2, 50.7, 50.3],
        [50.7, 50.3, 149.6, 50.8],
        [149.6, 50.8, 150.1, 100.3],
        [150.1, 100.3, 120.5, 100],
      ],
      { x0: 50, y0: 50, x1: 150, y1: 100 },
      (x, y) => Math.hypot(x - 100, y - 100) < 21,
    );
    expect(pieces).toHaveLength(1);
  });

  test("a stroke crossing void is clipped into independent material runs", () => {
    const runs = surfaceRuns(0, 50, 100, 50, (x, y) => Math.hypot(x - 50, y - 50) > 15);
    expect(runs).toHaveLength(2);
    expect(runs[0].x2).toBeCloseTo(35, 0);
    expect(runs[1].x1).toBeCloseTo(65, 0);
  });
});
