import { beforeEach, describe, expect, test } from "bun:test";
import { ContentLayer } from "../src/content.ts";
import { OpacityMap } from "../src/opacity-map.ts";
import { alphaAt, makeCanvas, readPixels } from "./support/dom.mjs";

/**
 * These tests run against a real Canvas2D rasterizer, so they assert the thing
 * the library actually promises: destruction removes page pixels, repair puts
 * them back, and washing cleans stains without healing structure.
 */

const WIDTH = 400;
const HEIGHT = 300;

let layer;
let raster;

/** Alpha of the layer's presented surface at a document coordinate. */
function surfaceAlpha(x, y) {
  return alphaAt(layer.surface, x * layer.dpr, y * layer.dpr);
}

/** Fraction of a disc that has been removed from the page. */
function voidFraction(cx, cy, r, samples = 24) {
  let gone = 0;
  let total = 0;
  for (let i = 0; i < samples; i++) {
    const angle = (i / samples) * Math.PI * 2;
    for (const scale of [0, 0.35, 0.7, 1]) {
      total++;
      if (layer.opacityAt(cx + Math.cos(angle) * r * scale, cy + Math.sin(angle) * r * scale) < 0.3)
        gone++;
    }
  }
  return gone / total;
}

/** True when every pixel of a disc is still fully opaque. */
function discFullyOpaque(cx, cy, r) {
  for (let angle = 0; angle < Math.PI * 2; angle += Math.PI / 12) {
    for (const scale of [0, 0.5, 0.9, 1, 1.05]) {
      const x = Math.round(cx + Math.cos(angle) * r * scale);
      const y = Math.round(cy + Math.sin(angle) * r * scale);
      if (surfaceAlpha(x, y) !== 255) return { x, y, alpha: surfaceAlpha(x, y) };
    }
  }
  return null;
}

beforeEach(() => {
  raster = makeCanvas(WIDTH, HEIGHT, "#3d6fb5");
  layer = new ContentLayer();
  layer.adopt(raster, WIDTH, HEIGHT);
});

describe("adoption", () => {
  test("a fresh layer is not ready and reports the page as intact", () => {
    const empty = new ContentLayer();

    expect(empty.ready).toBe(false);
    // No destructible surface means nothing can be void.
    expect(empty.opacityAt(10, 10)).toBe(1);
    expect(empty.patch(10, 10, 20, 20)).toBeNull();
  });

  test("adopting a raster makes the layer live and solid", () => {
    expect(layer.ready).toBe(true);
    expect(layer.width).toBe(WIDTH);
    expect(layer.height).toBe(HEIGHT);
    expect(layer.opacityAt(200, 150)).toBe(1);
    expect(surfaceAlpha(200, 150)).toBe(255);
  });

  test("re-adopting discards wounds from the previous capture", () => {
    layer.punch(200, 150, 30);
    expect(layer.opacityAt(200, 150)).toBe(0);

    layer.adopt(makeCanvas(WIDTH, HEIGHT, "#3d6fb5"), WIDTH, HEIGHT);

    expect(layer.opacityAt(200, 150)).toBe(1);
    expect(surfaceAlpha(200, 150)).toBe(255);
  });
});

describe("cut topology and opacity", () => {
  test("matches full native probing for clipped, reversed, wide and degenerate cuts", () => {
    const source = makeCanvas(278, 182, "#204080");
    source.getContext("2d").clearRect(0, 0, 40, 60);
    layer.dpr = 2;
    layer.adopt(source, 139, 91);
    const full = new OpacityMap();
    full.reset(source, 139, 91);
    const map = layer.opacity;
    const removeCut = map.removeCut.bind(map);
    map.removeCut = (kerf, nicks, width, bounds, ...hints) => {
      // Use the very same native paths, omitting the segment and nick hints.
      full.removeCut(kerf, nicks, width, bounds);
      removeCut(kerf, nicks, width, bounds, ...hints);
    };

    const random = Math.random;
    try {
      // Drive nicks to opposite extremes of x/y jitter and maximum radius.
      let i = 0;
      Math.random = () => (i++ % 3 === 0 ? 0 : 1 - Number.EPSILON);
      for (const [x1, y1, x2, y2, width] of [
        [-8, -8, 110, 110, 1],
        [139, 91, 0.6, 1.5, 3.25],
        [141, -14, -10, 89.4, 25],
        [69.5, 0, 69.5, 91, 5],
        [0, 90.9, 139, 90.9, 3],
        [138.99, 110, 138.98, -10, 1],
        [139, 84.5, -11, 84.51, 1],
        // The second nick meets a corner probe at (3.6, 21.6).
        [0.6, 14.6, 132.6, 14.6, 1],
        [0, 45, 96, 45, 1],
        [0, 45, 96.01, 45, 1],
        [12, 12, 12, 12, 4],
        [71, 42, 71.01, 42.01, 1],
      ]) {
        for (const edge of ["torn", "clean"]) {
          full.restoreAll();
          map.restoreAll();
          i = 0;
          layer.cut(x1, y1, x2, y2, { edge, width });
          expect(map.topology).toEqual(full.topology);
          for (let y = 0.25; y < 91; y += 2) {
            for (let x = 0.5; x < 139; x += 2) {
              expect(map.sample(x, y)).toBe(full.sample(x, y));
            }
          }
        }
      }
    } finally {
      Math.random = random;
    }
  });

  test("a long torn cut probes local nicks but stores one complete wound through flattening", () => {
    const map = layer.opacity;
    const ctx = map.testCtx;
    const contains = ctx.isPointInPath.bind(ctx);
    const removeCut = map.removeCut.bind(map);
    let compound;
    let fullTests = 0;
    map.removeCut = (...args) => {
      compound = args[1];
      removeCut(...args);
    };
    ctx.isPointInPath = (path, ...point) => {
      if (path === compound) fullTests++;
      return contains(path, ...point);
    };
    // Radius 3, centered 3px below a 1px kerf. Adjacent circles just touch.
    const random = Math.random;
    let i = 0;
    try {
      Math.random = () => [0.5, 1 - Number.EPSILON, 2 / 3][i++ % 3];
      layer.cut(12, 60, 372, 60, { width: 1 });
    } finally {
      Math.random = random;
    }
    expect(fullTests).toBe(0);
    expect(map.cells.get(0)).toHaveLength(1);
    expect(map.stateAt(60, 64)).toBe(2);
    expect(surfaceAlpha(60, 64)).toBe(0);
    const before = fullTests;
    expect(map.sample(60, 64)).toBe(0);
    expect(fullTests).toBe(before + 1);

    // Only the first cell flattens. Its older cut must survive outside the repairs.
    for (let j = 0; j < 32; j++) map.restoreDisc(60, 64, 5);
    expect(map.cells.get(0)).toHaveLength(0);
    expect(map.sample(60, 64)).toBe(1);
    expect(map.sample(84, 64)).toBe(0);
    expect(map.sample(300, 64)).toBe(0);
  });

  test("a probe just outside a single arc's bounds still asks the original path", () => {
    const map = layer.opacity;
    const ctx = map.testCtx;
    const contains = ctx.isPointInPath.bind(ctx);
    const removeCut = map.removeCut.bind(map);
    const full = new OpacityMap();
    full.reset(raster, WIDTH, HEIGHT);
    let compound;
    let checked = false;
    map.removeCut = (stroke, nicks, width, bounds, ...hints) => {
      compound = nicks;
      full.removeCut(stroke, nicks, width, bounds);
      removeCut(stroke, nicks, width, bounds, ...hints);
    };
    ctx.isPointInPath = (path, x, y) => {
      if (path === compound && x === 23.4 && y === 32.4) checked = true;
      return contains(path, x, y);
    };
    // Chromium can accept (23.4, 32.4) for the combined path even though
    // the second circle's left edge is at 23.4001.
    const random = Math.random;
    let i = 0;
    try {
      Math.random = () => [0.5, 1 - Number.EPSILON, 0][i++ % 3];
      layer.cut(18.4001, 29.4001, 198.4001, 29.4001, { width: 1 });
    } finally {
      Math.random = random;
    }
    expect(checked).toBe(true);
    expect(map.topology).toEqual(full.topology);
  });

  test("a long diagonal still probes the stroke but skips distant cells", () => {
    const ctx = layer.opacity.testCtx;
    const stroke = ctx.isPointInStroke.bind(ctx);
    let probes = 0;
    ctx.isPointInStroke = (...args) => {
      probes++;
      return stroke(...args);
    };
    layer.cut(0, 0, WIDTH, HEIGHT, { edge: "clean" });
    expect(probes).toBeGreaterThan(0);
    // Even one probe per bounding-box cell would exceed this budget.
    expect(probes).toBeLessThan(layer.opacity.topology.length);
  });

  test("distant samples skip native tests, while nearby cuts and repairs keep their order", () => {
    const map = layer.opacity;
    let tests = 0;
    map.counters = {
      count(key, n = 1) {
        if (key === "opacityPathTests") tests += n;
      },
    };
    layer.cut(10, 10, 290, 290, { edge: "clean" });
    expect(map.sample(200, 40)).toBe(1);
    expect(tests).toBe(0);
    expect(map.sample(200, 200)).toBe(0);
    expect(tests).toBe(2);
    layer.restore(200, 200, 10);
    layer.cut(10, 290, 290, 10, { edge: "clean" });
    expect(map.sample(200, 200)).toBe(1);
    expect(map.sample(180, 180)).toBe(0);
    layer.cut(290, 290, 10, 10, { edge: "clean" });
    expect(map.sample(200, 200)).toBe(0);
  });

  test("a flattened cut still decides points missed by newer diagonals", () => {
    layer.cut(20, 100, 100, 20, { edge: "clean" });
    for (let i = 0; i < 33; i++) layer.cut(20, 20, 100, 100, { edge: "clean" });
    expect(layer.opacityAt(90, 30)).toBe(0);
    expect(layer.opacityAt(90, 45)).toBe(1);
    layer.restore(90, 30, 8);
    expect(layer.opacityAt(90, 30)).toBe(1);
  });

  test("missing or unsafe segment hints leave the entire box eligible", () => {
    const map = layer.opacity;
    const nicks = new Path2D();
    nicks.rect(70, 10, 10, 10);
    const box = { x0: 0, y0: 0, x1: 100, y1: 100 };
    const band = { x1: 0, y1: 0, dx: 90, dy: 90, length: Math.hypot(90, 90), radius: 3 };
    for (const [bounds, hint] of [
      [box, undefined],
      [box, { ...band, length: 0 }],
      [box, { ...band, dy: Infinity }],
      [{ ...box, x1: 1e9 }, band],
    ]) {
      map.restoreAll();
      // Neither hint can be used if the band is unsafe.
      map.removeCut(new Path2D(), nicks, 6, bounds, hint, [10, 10, 2]);
      expect(map.stateAt(75, 15)).toBe(2);
      expect(map.sample(75, 15)).toBe(0);
    }
  });
});

describe("destruction removes page pixels", () => {
  test("punch clears the surface and the coverage map together", () => {
    layer.punch(200, 150, 30);

    expect(surfaceAlpha(200, 150)).toBe(0);
    expect(layer.opacityAt(200, 150)).toBe(0);
    // Far outside the blast the page is untouched.
    expect(surfaceAlpha(40, 40)).toBe(255);
    expect(layer.opacityAt(40, 40)).toBe(1);
  });

  test("a cut opens a void along its whole length, not just at its ends", () => {
    layer.cut(80, 150, 320, 150);

    expect(layer.opacityAt(200, 150)).toBe(0);
    expect(layer.opacityAt(120, 150)).toBe(0);
    expect(layer.opacityAt(300, 150)).toBe(0);
    expect(layer.opacityAt(200, 200)).toBe(1);
  });

  test("a clean cut keeps one constant kerf without torn nicks", () => {
    layer.cut(80, 150, 320, 150, { edge: "clean", width: 3 });

    for (const x of [80, 120, 200, 280, 320]) {
      expect(layer.opacityAt(x, 150)).toBe(0);
      expect(surfaceAlpha(x, 156)).toBe(255);
      expect(surfaceAlpha(x, 144)).toBe(255);
    }
  });

  test("carving a shape removes exactly that region", () => {
    const square = new Path2D();
    square.rect(150, 100, 100, 100);

    layer.carveShape(square, { x: 150, y: 100, w: 100, h: 100 });

    expect(layer.opacityAt(200, 150)).toBe(0);
    expect(surfaceAlpha(200, 150)).toBe(0);
    // Outside the carved square the page is untouched.
    expect(layer.opacityAt(120, 150)).toBe(1);
    expect(surfaceAlpha(120, 150)).toBe(255);
  });

  test("burning removes material rather than only darkening it", () => {
    layer.burn(200, 150, 25);

    // The blobs are scattered randomly inside the blast, so the assertion is
    // about area consumed rather than any one point.
    expect(voidFraction(200, 150, 25)).toBeGreaterThan(0);
  });

  test("charring stains surviving pixels but never punches through", () => {
    const before = readPixels(layer.surface, 200, 150, 1, 1);
    layer.char(200, 150, 30, 0.6);
    const after = readPixels(layer.surface, 200, 150, 1, 1);

    // Soot darkens the page...
    expect(after[0]).toBeLessThan(before[0]);
    // ...but `source-atop` keeps the page's own alpha, so it is still page.
    expect(after[3]).toBe(255);
    expect(layer.opacityAt(200, 150)).toBe(1);
  });
});

describe("repair", () => {
  test("restore brings back both the pixels and the coverage", () => {
    layer.punch(200, 150, 40);
    expect(layer.opacityAt(200, 150)).toBe(0);

    layer.restore(200, 150, 60);

    expect(layer.opacityAt(200, 150)).toBe(1);
    expect(surfaceAlpha(200, 150)).toBe(255);
  });

  test("restoring an undamaged page leaves no partial-alpha rim", () => {
    // Regression guard: composing the pristine disc with clip + clear + draw
    // antialiases the rim twice and leaves a ring of alpha < 255, which the
    // surface shader reads as a wound — the broom used to paint a trail of
    // phantom torn edges across intact pages.
    layer.restore(200, 150, 40);

    expect(discFullyOpaque(200, 150, 40)).toBeNull();
  });

  test("repeated overlapping sweeps still leave no seam", () => {
    for (let x = 150; x <= 250; x += 10) layer.restore(x, 150, 30);

    expect(discFullyOpaque(200, 150, 25)).toBeNull();
  });

  test("restoreAll returns the entire page to pristine", () => {
    layer.punch(100, 100, 30);
    layer.punch(300, 200, 30);

    layer.restoreAll();

    expect(layer.opacityAt(100, 100)).toBe(1);
    expect(layer.opacityAt(300, 200)).toBe(1);
    expect(surfaceAlpha(100, 100)).toBe(255);
  });
});

describe("washing cleans stains without repairing structure", () => {
  test("a hole stays a hole while soot around it is rinsed away", () => {
    layer.punch(200, 150, 25);
    layer.char(200, 150, 110, 0.9);
    // Sampled outside the punch's ragged rim (which reaches ~1.7r) but well
    // inside the soot, so the pixel is stained page rather than void.
    const stained = readPixels(layer.surface, 260, 150, 1, 1);
    expect(stained[3]).toBe(255);

    layer.wash(200, 150, 120, 1);

    // The stain lifted...
    const washed = readPixels(layer.surface, 260, 150, 1, 1);
    expect(washed[0]).toBeGreaterThan(stained[0]);
    // ...and the hole is still a hole. Washing is not repair.
    expect(layer.opacityAt(200, 150)).toBe(0);
    expect(surfaceAlpha(200, 150)).toBe(0);
  });
});

describe("checkpoints", () => {
  test("a checkpoint restores the exact page state it captured", () => {
    layer.punch(150, 150, 30);
    const checkpoint = layer.createCheckpoint();
    expect(checkpoint).not.toBeNull();

    layer.punch(280, 150, 30);
    expect(layer.opacityAt(280, 150)).toBe(0);

    layer.restoreCheckpoint(checkpoint);

    // The later hole is gone...
    expect(layer.opacityAt(280, 150)).toBe(1);
    expect(surfaceAlpha(280, 150)).toBe(255);
    // ...and the earlier one survived the round trip.
    expect(layer.opacityAt(150, 150)).toBe(0);
    checkpoint.dispose();
  });

  test("checkpoint cost is reported so history can bound its memory", () => {
    const checkpoint = layer.createCheckpoint();

    expect(checkpoint.pixelCost).toBeGreaterThan(0);
    expect(layer.checkpointPixelCost).toBeGreaterThan(0);
    checkpoint.dispose();
  });

  test("an unready layer has nothing to check point", () => {
    expect(new ContentLayer().createCheckpoint()).toBeNull();
  });
});

describe("shard sourcing", () => {
  test("a patch addresses the pristine snapshot in device pixels", () => {
    const patch = layer.patch(200, 150, 40, 20);

    expect(patch.img).toBe(raster);
    expect(patch.sx).toBe((200 - 20) * layer.dpr);
    expect(patch.sy).toBe((150 - 10) * layer.dpr);
    expect(patch.sw).toBe(40 * layer.dpr);
    expect(patch.sh).toBe(20 * layer.dpr);
  });

  test("a patch never addresses outside the snapshot", () => {
    const patch = layer.patch(5, 5, 40, 40);

    expect(patch.sx).toBe(0);
    expect(patch.sy).toBe(0);
  });
});

describe("material measurement", () => {
  test("surviving area inside a polygon shrinks as the page is destroyed", () => {
    const region = [150, 100, 250, 100, 250, 200, 150, 200];
    const before = layer.materialArea(region);

    layer.punch(200, 150, 40);

    expect(before).toBeGreaterThan(0);
    expect(layer.materialArea(region)).toBeLessThan(before);
  });
});

describe("lifecycle", () => {
  test("dispose makes the layer inert without throwing", () => {
    layer.punch(200, 150, 20);
    layer.dispose();

    expect(() => layer.punch(100, 100, 20)).not.toThrow();
    expect(() => layer.present()).not.toThrow();
  });

  test("operations on an unready layer are no-ops", () => {
    const empty = new ContentLayer();

    expect(() => {
      empty.punch(10, 10, 5);
      empty.cut(0, 0, 10, 10);
      empty.restore(10, 10, 5);
      empty.wash(10, 10, 5);
      empty.restoreAll();
    }).not.toThrow();
  });
});

describe("scaled snapshot composition", () => {
  test("a capped raster fills an inset root but leaves the backdrop outside", () => {
    const target = new ContentLayer();
    target.dpr = 1.5;
    target.composeSnapshot(
      makeCanvas(55, 164, "#ff0000"),
      50,
      125,
      { x: 1, y: 1, width: 39, height: 115 },
      "#0000ff",
    );
    const ctx = target.surface.getContext("2d");
    const pixel = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data);
    expect(pixel(59, 173)).toEqual([255, 0, 0, 255]);
    expect(pixel(60, 173)).toEqual([0, 0, 255, 255]);
    expect(pixel(59, 174)).toEqual([0, 0, 255, 255]);
    expect(pixel(1, 1)).toEqual([0, 0, 255, 255]);
  });
});

describe("detached island opacity", () => {
  // A traced outline with a comb along its top and a thin notch in the bottom.
  function island() {
    const points = [10, 10];
    for (let x = 10; x < 350; x += 5) {
      points.push(x, 15, x + 2, 15, x + 2, 10, x + 5, 10);
    }
    points.push(350, 280, 245, 280, 245, 130, 243, 130, 243, 280, 10, 280);
    return points.map((n) => n + 0.25);
  }

  const bounds = { x0: 10.25, y0: 10.25, x1: 350.25, y1: 280.25 };

  function countTests(map) {
    let tests = 0;
    map.counters = {
      count(key, n = 1) {
        if (key === "opacityPathTests") tests += n;
      },
    };
    return () => tests;
  }

  test("reuses native results away from edges and keeps the path for repair and flattening", () => {
    const map = layer.opacity;
    const tests = countTests(map);
    const points = island();
    const drawn = map.removeCutout(points, bounds);
    drawn.rect(200, 100, 100, 150);
    points.fill(0);
    expect(map.sample(70, 70)).toBe(0);
    expect(map.sample(71, 71)).toBe(0);
    expect(tests()).toBe(1);
    for (const x of [242, 244, 246, 244]) {
      expect(map.sample(x, 180)).toBe(x === 244 ? 1 : 0);
    }
    expect(tests()).toBe(5);
    for (let i = 0; i < 32; i++) map.restoreDisc(70, 70, 3);
    expect(map.sample(70, 70)).toBe(1);
    expect(map.sample(82, 70)).toBe(0);
    expect(map.sample(244, 180)).toBe(1);
    map.restoreAll();
    expect(map.sample(82, 70)).toBe(1);
  });

  test("a cached miss still checks older wounds and a later repair wins", () => {
    const map = layer.opacity;
    const path = new Path2D();
    path.rect(175, 180, 12, 12);
    map.remove(path, { x0: 175, y0: 180, x1: 187, y1: 192 }, []);
    const points = island();
    // Widen the notch enough to span multiple tiles, including an older wound.
    points[points.length - 6] = 120;
    points[points.length - 4] = 120;
    map.removeCutout(points, bounds);
    const tests = countTests(map);
    expect(map.sample(172, 178)).toBe(1);
    expect(map.sample(180, 185)).toBe(0);
    expect(tests()).toBe(2);
    map.restoreDisc(180, 185, 3);
    expect(map.sample(180, 185)).toBe(1);
  });

  test("uses native tests for arbitrary mutable paths even with one complex topology hint", () => {
    const map = layer.opacity;
    const tests = countTests(map);
    const path = new Path2D();
    path.rect(10, 10, 15, 15);
    layer.carveShape(path, { x: 0, y: 0, w: WIDTH, h: HEIGHT }, [island()]);
    expect(map.sample(70, 70)).toBe(1);
    path.rect(60, 60, 20, 20);
    expect(map.sample(70, 70)).toBe(0);
    expect(tests()).toBe(2);
  });

  test("skips the cache for sloping, subpixel and extreme edges", () => {
    const map = layer.opacity;
    const tests = countTests(map);
    for (const x of [10.2500001, 11.75, -70000]) {
      const points = island();
      points[2] = x;
      if (x === 11.75) {
        points[0] = x;
        points[points.length - 2] = x;
      }
      map.restoreAll();
      map.removeCutout(points, { ...bounds, x0: Math.min(x, bounds.x0) });
      expect(map.sample(70, 70)).toBe(0);
      expect(map.sample(71, 71)).toBe(0);
    }
    expect(tests()).toBe(6);
  });

  test("bounds retained tiles and releases the budget with the last reference", () => {
    const map = layer.opacity;
    for (let i = 0; i < 33; i++) {
      map.removeCutout(island(), { ...bounds, x1: 2020, y1: 2020 });
      expect(map.tileBytes).toBeLessThanOrEqual(32768);
    }
    expect(map.tileBytes).toBe(0);
    map.removeCutout(island(), { ...bounds, x1: 2020, y1: 2020 });
    expect(map.tileBytes).toBeGreaterThan(0);
    map.restoreState(raster);
    expect(map.tileBytes).toBe(0);
    expect(map.sample(70, 70)).toBe(1);
  });
});
