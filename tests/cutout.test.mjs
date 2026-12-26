import { beforeEach, describe, expect, test } from "bun:test";
import { ContentLayer } from "../src/content.ts";
import { RageLayerEngine } from "../src/engine.ts";
import { makeCanvas } from "./support/dom.mjs";

const WIDTH = 400;
const HEIGHT = 300;

let layer;
let raster;

beforeEach(() => {
  raster = makeCanvas(WIDTH, HEIGHT, "#3d6fb5");
  layer = new ContentLayer();
  layer.adopt(raster, WIDTH, HEIGHT);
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

  test("dislodge honors a cutout override even if it delegates a different outline", () => {
    const original = RageLayerEngine.prototype.cutout;
    const first = island();
    const second = island();
    const calls = [];
    class CustomEngine extends RageLayerEngine {
      cutout(points) {
        calls.push(points);
        if (points === first) return false;
        const shifted = points.map((n, i) => (i % 2 ? n : n + 20));
        return super.cutout(shifted);
      }
    }
    const engine = new CustomEngine({ captureContent: false, postFX: false, physics: true });
    try {
      engine.capture.install(layer);
      layer.detachedPolygons = () => [first, second];
      expect(engine.dislodge(0, 0, WIDTH, HEIGHT)).toBe(1);
      expect(calls).toHaveLength(2);
      expect(calls[0]).toBe(first);
      expect(calls[1]).toBe(second);
      expect(layer.opacityAt(20, 100)).toBe(1);
      expect(layer.opacityAt(360, 100)).toBe(0);
      expect(layer.opacity.tileBytes).toBe(0);
      layer.restoreAll();
      engine.cutout = original;
      layer.detachedPolygons = () => [first];
      expect(engine.dislodge(0, 0, WIDTH, HEIGHT)).toBe(1);
      expect(layer.opacity.tileBytes).toBeGreaterThan(0);
    } finally {
      engine.dispose();
    }
  });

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
    expect(map.tileBytes).toBe(0);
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

  test("bounds retained tiles and releases the budget when cells flatten", () => {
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
