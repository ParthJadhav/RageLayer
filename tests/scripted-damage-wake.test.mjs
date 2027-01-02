import { afterEach, describe, expect, test } from "bun:test";
import { createTestEngine, disposeTestEngines, tick } from "./support/engine.mjs";

afterEach(disposeTestEngines);

const X = 360;
const Y = 260;
const SQUARE = [300, 200, 420, 200, 420, 320, 300, 320];

/** Damage methods a host can call from its own button, with no tool selected. */
const calls = [
  {
    name: "fracture()",
    run: (engine) => expect(engine.fracture(X, Y, 60)).toBeGreaterThan(0),
  },
  {
    name: "cutout()",
    run: (engine) => expect(engine.cutout(SQUARE)).toBe(true),
  },
  {
    name: "dislodge()",
    // A closed moat leaves the square in the middle ready to drop.
    prepare: (engine) => {
      for (const [x, y, w, h] of [
        [280, 180, 160, 20],
        [280, 320, 160, 20],
        [280, 180, 20, 160],
        [420, 180, 20, 160],
      ]) {
        const side = new Path2D();
        side.rect(x, y, w, h);
        engine.contentLayer.carveShape(side, { x, y, w, h });
      }
    },
    run: (engine) => expect(engine.dislodge(280, 180, 440, 340)).toBe(1),
  },
  {
    name: "eraseDamage()",
    prepare: (engine) => engine.contentLayer.punch(X, Y, 30),
    run: (engine) => {
      expect(engine.pageOpacityAt(X, Y)).toBeLessThan(0.3);
      engine.eraseDamage(X, Y, 60);
      expect(engine.pageOpacityAt(X, Y)).toBeGreaterThan(0.9);
    },
  },
];

function cancelFrame(engine) {
  cancelAnimationFrame(engine.raf);
  engine.raf = 0;
}

/** An engine whose loop has run out of work and stopped asking for frames. */
function sleepingEngine(prepare) {
  const engine = createTestEngine();
  prepare?.(engine);
  cancelFrame(engine);
  for (let i = 0; i < 120 && !engine.frameClockSleeping; i++) {
    tick(engine);
    if (engine.raf) cancelFrame(engine);
  }
  expect(engine.frameClockSleeping).toBe(true);
  expect(engine.raf).toBe(0);
  return engine;
}

describe("scripted damage on a sleeping engine", () => {
  for (const { name, prepare, run } of calls) {
    test(`${name} schedules a frame`, () => {
      const engine = sleepingEngine(prepare);
      run(engine);
      expect(engine.raf).not.toBe(0);
      expect(engine.frameClockSleeping).toBe(false);
    });

    test(`${name} waits for resume() while paused`, () => {
      const engine = sleepingEngine(prepare);
      engine.pause();
      run(engine);
      expect(engine.raf).toBe(0);
      engine.resume();
      expect(engine.raf).not.toBe(0);
    });
  }

  test("a fracture or cutout that removes nothing leaves the loop asleep", () => {
    const engine = sleepingEngine((fresh) => fresh.contentLayer.punch(X, Y, 200));
    expect(engine.fracture(X, Y, 30)).toBe(0);
    expect(engine.cutout(SQUARE)).toBe(false);
    expect(engine.cutout([300, 200, 302, 200, 302, 202, 300, 202])).toBe(false);
    expect(engine.raf).toBe(0);
    expect(engine.frameClockSleeping).toBe(true);
  });
});
