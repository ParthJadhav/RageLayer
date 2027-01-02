import { beforeEach, describe, expect, test } from "bun:test";
import { OpacityMap } from "../src/opacity-map.ts";
import { pointInPolygon } from "../src/topology.ts";
import { makeCanvas } from "./support/dom.mjs";

/**
 * `OpacityMap` is the single source of truth for "does the page still exist
 * here". Every content-aware tool routes through it: a hammer swung at a hole
 * must meet nothing, a repaired region must come back, and a long flamethrower
 * session must not degrade the answer as its operation lists flatten.
 */

const WIDTH = 400;
const HEIGHT = 300;

function discPath(x, y, r) {
  const path = new Path2D();
  path.arc(x, y, r, 0, Math.PI * 2);
  return path;
}

function discBounds(x, y, r) {
  return { x0: x - r, y0: y - r, x1: x + r, y1: y + r };
}

function removeDisc(map, x, y, r) {
  map.removeDisc(discPath(x, y, r), discBounds(x, y, r), x, y, r);
}

let map;
let source;

beforeEach(() => {
  source = makeCanvas(WIDTH, HEIGHT, "#204080");
  map = new OpacityMap();
  map.reset(source, WIDTH, HEIGHT);
});

describe("pristine capture", () => {
  test("an opaque page reads as solid everywhere", () => {
    expect(map.sample(0, 0)).toBe(1);
    expect(map.sample(WIDTH / 2, HEIGHT / 2)).toBe(1);
    expect(map.sample(WIDTH - 1, HEIGHT - 1)).toBe(1);
  });

  test("transparent regions of the capture stay void", () => {
    // A page can legitimately be see-through; assuming otherwise would let
    // tools "damage" pixels that were never there.
    const ctx = source.getContext("2d");
    ctx.clearRect(0, 0, 120, 120);
    map.reset(source, WIDTH, HEIGHT);

    expect(map.sample(40, 40)).toBe(0);
    expect(map.sample(300, 200)).toBe(1);
  });

  test("points outside the page are void", () => {
    expect(map.sample(-1, 10)).toBe(0);
    expect(map.sample(10, -1)).toBe(0);
    expect(map.sample(WIDTH, 10)).toBe(0);
    expect(map.sample(10, HEIGHT)).toBe(0);
  });
});

describe("a capture known to be opaque", () => {
  /** Every plane and size the map derives from a capture. */
  function state(target) {
    const { baseAlpha, pristineMask, maskCells, topology } = target;
    const { scaleX, scaleY, mapWidth, mapHeight, cols, maskRows } = target;
    const { topologyCols, topologyRows, width, height } = target;
    return {
      planes: [baseAlpha, pristineMask, maskCells, topology].map((plane) => Buffer.from(plane)),
      sizes: [scaleX, scaleY, mapWidth, mapHeight, cols, maskRows, topologyCols, topologyRows],
      page: [width, height],
    };
  }

  test("is never read back", () => {
    let reads = 0;
    const unreadable = new Proxy(source, {
      get(target, key) {
        reads++;
        return target[key];
      },
    });

    map.reset(unreadable, WIDTH, HEIGHT, true);

    expect(reads).toBe(0);
    expect(map.sample(WIDTH - 1, HEIGHT - 1)).toBe(1);
  });

  // Sizes off the 3px and 128px grids, fractional ones, and one past the
  // two-million-cell budget, where the map is smaller than the page.
  for (const [width, height] of [
    [400, 300],
    [385, 257],
    [777.5, 333.25],
    [1, 1],
    [1280, 2400],
  ]) {
    test(`matches the pixel scan at ${width}x${height}`, () => {
      const page = makeCanvas(Math.ceil(width), Math.ceil(height), "#204080");
      const scanned = new OpacityMap();
      scanned.reset(page, width, height);

      map.reset(page, width, height, true);

      expect(state(map)).toEqual(state(scanned));
    });
  }

  test("forgets the holes and transparency of the capture before it", () => {
    source.getContext("2d").clearRect(0, 0, 120, 120);
    map.reset(source, WIDTH, HEIGHT);
    removeDisc(map, 200, 150, 30);

    map.reset(source, WIDTH, HEIGHT, true);

    expect(map.sample(40, 40)).toBe(1);
    expect(map.stateAt(200, 150)).toBe(1);
    const suspect = [];
    map.collectMaskRects(0, 0, WIDTH, HEIGHT, suspect);
    expect(suspect).toEqual([]);
  });

  test("still breaks, repairs and clears", () => {
    map.reset(source, WIDTH, HEIGHT, true);

    removeDisc(map, 200, 150, 30);
    expect(map.sample(200, 150)).toBe(0);
    expect(map.stateAt(200, 150)).toBe(2);
    map.restoreDisc(200, 150, 30);
    expect(map.sample(200, 150)).toBe(1);
    expect(map.stateAt(200, 150)).toBe(1);
    removeDisc(map, 200, 150, 30);
    map.restoreAll();
    expect(map.sample(200, 150)).toBe(1);
    expect(map.stateAt(200, 150)).toBe(1);
  });
});

describe("removal", () => {
  test("a removed disc is void inside and untouched outside", () => {
    removeDisc(map, 200, 150, 40);

    expect(map.sample(200, 150)).toBe(0);
    expect(map.sample(200, 185)).toBe(0);
    // Just beyond the rim the page survives.
    expect(map.sample(200, 195)).toBe(1);
    expect(map.sample(20, 20)).toBe(1);
  });

  test("a cut is detected along its stroke, not just its fill", () => {
    // The chainsaw kerf is a stroked line a few pixels wide; sampling it as a
    // fill would report the whole page intact.
    const kerf = new Path2D();
    kerf.moveTo(50, 150);
    kerf.lineTo(350, 150);
    const nicks = new Path2D();
    map.removeCut(kerf, nicks, 8, { x0: 50, y0: 140, x1: 350, y1: 160 });

    expect(map.sample(200, 150)).toBe(0);
    expect(map.sample(200, 152)).toBe(0);
    expect(map.sample(200, 170)).toBe(1);
  });

  test("overlapping removals stay void where they meet", () => {
    removeDisc(map, 180, 150, 30);
    removeDisc(map, 220, 150, 30);

    expect(map.sample(200, 150)).toBe(0);
    expect(map.sample(180, 150)).toBe(0);
    expect(map.sample(220, 150)).toBe(0);
  });
});

describe("repair", () => {
  test("the newest operation wins, so a restore reopens the page", () => {
    removeDisc(map, 200, 150, 50);
    expect(map.sample(200, 150)).toBe(0);

    map.restoreDisc(200, 150, 50);

    expect(map.sample(200, 150)).toBe(1);
  });

  test("removing again after a restore wins in turn", () => {
    removeDisc(map, 200, 150, 50);
    map.restoreDisc(200, 150, 50);
    removeDisc(map, 200, 150, 20);

    expect(map.sample(200, 150)).toBe(0);
    // Outside the second, smaller hole the repair still stands.
    expect(map.sample(200, 180)).toBe(1);
  });

  test("a restore cannot resurrect page that was never there", () => {
    const ctx = source.getContext("2d");
    ctx.clearRect(0, 0, 120, 120);
    map.reset(source, WIDTH, HEIGHT);

    map.restoreDisc(60, 60, 40);

    expect(map.sample(60, 60)).toBe(0);
  });

  test("restoreAll returns the whole page to pristine", () => {
    removeDisc(map, 100, 100, 40);
    removeDisc(map, 300, 200, 40);

    map.restoreAll();

    expect(map.sample(100, 100)).toBe(1);
    expect(map.sample(300, 200)).toBe(1);
  });

  test("clear and history reuse an unflagged capture even after damage", () => {
    // Alpha 250 is just high enough to leave the mask clear. The last pixel
    // occupies a partial cell on both the mask and topology grids.
    const page = makeCanvas(130, 130, "#204080fa");
    map.reset(page, 130, 130);
    removeDisc(map, 50, 50, 10);
    map.pristineStateAt = () => {
      throw new Error("unexpected per-cell alpha lookup");
    };

    page.getContext("2d").clearRect(129, 129, 1, 1);
    map.restoreState(page);
    expect(map.stateAt(50, 50)).toBe(1);
    expect(map.stateAt(129, 129)).toBe(2);
    expect(map.sample(129, 129)).toBe(0);

    map.restoreAll();
    expect(map.stateAt(129, 129)).toBe(1);
    expect(map.sample(129, 129)).toBe(250 / 255);
    expect(map.maskCells.includes(1)).toBe(false);
  });

  test("a resized capture keeps its own transparent edge through history and clear", () => {
    map.reset(source, WIDTH, HEIGHT, true);
    const page = makeCanvas(130, 130, "#204080");
    const ctx = page.getContext("2d");
    ctx.clearRect(129, 129, 1, 1);
    map.reset(page, 130, 130);

    ctx.clearRect(0, 0, 30, 30);
    map.restoreState(page);
    expect(map.stateAt(10, 10)).toBe(2);
    expect(map.stateAt(129, 129)).toBe(0);
    map.restoreAll();
    expect(map.stateAt(10, 10)).toBe(1);
    expect(map.stateAt(129, 129)).toBe(0);
    const suspect = [];
    map.collectMaskRects(0, 0, 130, 130, suspect);
    expect(suspect).toEqual([128, 128, 130, 130]);
  });

  test("tainted history falls back to the pristine capture", () => {
    source.getContext("2d").clearRect(0, 0, 30, 30);
    map.reset(source, WIDTH, HEIGHT);
    map.rasterCtx.getImageData = () => {
      throw new DOMException("Tainted canvas", "SecurityError");
    };
    removeDisc(map, 50, 50, 10);
    map.restoreState(source);
    expect(map.stateAt(10, 10)).toBe(0);
    expect(map.stateAt(50, 50)).toBe(1);

    // When even the capture is unreadable, the existing fallback is solid.
    map.reset(source, WIDTH, HEIGHT);
    map.restoreState(source);
    expect(map.stateAt(10, 10)).toBe(1);
    map.restoreAll();
    expect(map.sample(10, 10)).toBe(1);
  });
});

describe("bounded history", () => {
  test("flattened and off-page wounds leave no operation slots behind", () => {
    // Each group of 33 flattens the only cell in use. Count slots, since
    // replacing old operations with undefined still grows the backing array.
    for (let i = 0; i < 33 * 10; i++) {
      removeDisc(map, 64, 64, 8);
      removeDisc(map, -32, 64, 8);
    }

    expect(map.cells.size).toBe(1);
    expect(map.cells.get(0)).toHaveLength(0);
    expect(map.operations?.length ?? 0).toBe(0);
    expect(map.sample(64, 64)).toBe(0);
  });

  test("a shared wound survives when only its first cell flattens", () => {
    for (let i = 0; i < 32; i++) removeDisc(map, 32, 64, 8);
    removeDisc(map, 128, 64, 24);

    expect(map.cells.get(0)).toHaveLength(0);
    expect(map.cells.get(1)).toHaveLength(1);
    expect(map.sample(124, 64)).toBe(0);
    expect(map.sample(132, 64)).toBe(0);

    map.restoreDisc(128, 64, 10);
    expect(map.sample(124, 64)).toBe(1);
    expect(map.sample(132, 64)).toBe(1);
    expect(map.sample(148, 64)).toBe(0);
  });

  test("sustained damage in one cell keeps answering correctly after flattening", () => {
    // Well past the per-cell flatten threshold: the oldest wounds are
    // rasterized into the resolved plane and their Path2D state is dropped.
    // Every one of them must still read as a hole.
    const centres = [];
    for (let i = 0; i < 80; i++) {
      const x = 200 + (i % 8);
      const y = 150 + Math.floor(i / 8);
      centres.push([x, y]);
      removeDisc(map, x, y, 6);
    }

    for (const [x, y] of centres) expect(map.sample(x, y)).toBe(0);
    // And a point far from the barrage is still page.
    expect(map.sample(40, 40)).toBe(1);
  });

  test("a restore issued after flattening still wins over the flattened plane", () => {
    for (let i = 0; i < 80; i++) removeDisc(map, 200 + (i % 5), 150 + (i % 5), 8);
    expect(map.sample(200, 150)).toBe(0);

    map.restoreDisc(200, 150, 30);

    expect(map.sample(200, 150)).toBe(1);
  });
});

describe("structural topology", () => {
  test("states distinguish void, material and removed material", () => {
    const ctx = source.getContext("2d");
    ctx.clearRect(0, 0, 60, 60);
    map.reset(source, WIDTH, HEIGHT);

    removeDisc(map, 200, 150, 30);

    expect(map.stateAt(20, 20)).toBe(0); // never existed
    expect(map.stateAt(320, 250)).toBe(1); // surviving page
    expect(map.stateAt(200, 150)).toBe(2); // torn out
  });

  test("a repair marks removed material as material again", () => {
    removeDisc(map, 200, 150, 30);
    expect(map.stateAt(200, 150)).toBe(2);

    map.restoreDisc(200, 150, 30);

    expect(map.stateAt(200, 150)).toBe(1);
  });
});

describe("surviving share of a rect", () => {
  test("follows a rect from intact through removed to half restored", () => {
    expect(map.survivingShare(90, 90, 120, 60)).toBe(1);

    const path = new Path2D();
    path.rect(90, 90, 120, 60);
    map.remove(path, { x0: 90, y0: 90, x1: 210, y1: 150 }, [[90, 90, 210, 90, 210, 150, 90, 150]]);
    expect(map.survivingShare(90, 90, 120, 60)).toBe(0);
    // The hole is exactly the rect, so its neighbours are untouched.
    expect(map.survivingShare(210, 90, 60, 60)).toBe(1);

    // Covers the left half, short of its far corners.
    map.restoreDisc(105, 120, 48);
    const half = map.survivingShare(90, 90, 120, 60);
    expect(half).toBeGreaterThan(0.4);
    expect(half).toBeLessThan(0.6);

    map.restoreDisc(150, 120, 120);
    expect(map.survivingShare(90, 90, 120, 60)).toBe(1);
  });

  test("ignores what was transparent to begin with", () => {
    source.getContext("2d").clearRect(0, 0, 120, 120);
    map.reset(source, WIDTH, HEIGHT);

    // Half of this rect never existed; the other half is all there.
    expect(map.survivingShare(60, 30, 120, 60)).toBe(1);
    expect(map.survivingShare(30, 30, 60, 60)).toBe(0);
  });

  test("counts only the part of a rect that is on the page", () => {
    expect(map.survivingShare(-60, -60, 120, 120)).toBe(1);
    expect(map.survivingShare(WIDTH - 30, HEIGHT - 30, 300, 300)).toBe(1);
    expect(map.survivingShare(-200, 0, 100, 100)).toBe(0);
    expect(map.survivingShare(0, HEIGHT + 30, 100, 100)).toBe(0);
    expect(new OpacityMap().survivingShare(0, 0, 100, 100)).toBe(0);
  });
});

describe("polygon topology", () => {
  // Both dimensions leave a partial 3px cell whose centre is clamped to the page.
  const width = 40;
  const height = 31;
  const bounds = { x0: 0, y0: 0, x1: width, y1: height };

  beforeEach(() => {
    const page = makeCanvas(width, height, "#204080");
    page.getContext("2d").clearRect(9, 9, 9, 9);
    map.reset(page, width, height);
  });

  function checkRemoval(...polygons) {
    const path = new Path2D();
    for (const p of polygons) {
      path.moveTo(p[0], p[1]);
      for (let i = 2; i < p.length; i += 2) path.lineTo(p[i], p[i + 1]);
      path.closePath();
    }
    const expected = [];
    for (let row = 0; row < height; row += 3) {
      const y = Math.min(height - 0.01, row + 1.5);
      for (let col = 0; col < width; col += 3) {
        const x = Math.min(width - 0.01, col + 1.5);
        const hit = polygons.some((p) => pointInPolygon(p, x, y));
        expected.push([x, y, hit ? 2 : map.stateAt(x, y)]);
      }
    }
    map.remove(path, bounds, polygons);
    for (const [x, y, state] of expected) expect(map.stateAt(x, y)).toBe(state);
  }

  test("vertices on centres, horizontal edges and repeated crossings match pointInPolygon", () => {
    checkRemoval([1.5, 1.5, 34.5, 1.5, 34.5, 25.5, 16.5, 7.5, 1.5, 25.5]);
    map.restoreAll();
    checkRemoval([1.5, 1.5, 25.5, 25.5, 1.5, 25.5, 25.5, 1.5]);
  });

  test("a doubled-back edge to an inner loop leaves a hole", () => {
    const outer = [0, 0, 39, 0, 39, 30, 0, 30, 0, 0];
    const inner = [6, 6, 6, 21, 27, 21, 27, 6, 6, 6];
    checkRemoval([...outer, ...inner]);
  });

  test("clipping keeps the final partial row and column and ignores off-page polygons", () => {
    checkRemoval([-8, 30.5, 39.5, 30.5, 39.5, -5, 40, -5, 40, 31, -8, 31]);
    checkRemoval([2, -30, 30, -30, 12, -10]);
  });

  test("overlaps remove their union across transparent regions and repairs", () => {
    const left = [-3, 3, 24, 3, 24, 25, -3, 25];
    const right = [12, 6, 48, 6, 36, 28, 12, 28];
    checkRemoval(left, right);
    map.restoreDisc(15, 15, 9);
    expect(map.stateAt(13.5, 13.5)).toBe(0);
    expect(map.stateAt(19.5, 13.5)).toBe(1);
    checkRemoval(right);
  });
});

describe("lifecycle", () => {
  test("an unreset map reports everything as void rather than throwing", () => {
    const fresh = new OpacityMap();
    fresh.restoreAll();
    fresh.restoreState(source);
    expect(fresh.sample(10, 10)).toBe(0);
    expect(fresh.stateAt(10, 10)).toBe(0);
  });

  test("dispose is safe and leaves the map inert", () => {
    removeDisc(map, 200, 150, 30);
    map.dispose();
    map.restoreState(source);
    map.restoreAll();
    expect(map.sample(200, 150)).toBe(0);
    expect(map.stateAt(200, 150)).toBe(0);
    expect(map.topology).toHaveLength(0);
  });
});
