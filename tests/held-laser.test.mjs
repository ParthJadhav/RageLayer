import { afterEach, expect, spyOn, test } from "bun:test";
import { laserCutter } from "../src/advanced-tools.ts";
import { pointerEvent, resetScroll } from "./support/dom.mjs";
import { createTestEngine, disposeTestEngines, tick } from "./support/engine.mjs";

afterEach(() => {
  disposeTestEngines();
  resetScroll();
});

function press(tool = laserCutter) {
  const engine = createTestEngine({ tools: [tool], height: 3000 });
  const present = spyOn(engine, "present");
  engine.setTool(tool.id);
  engine.container.dispatchEvent(pointerEvent("pointerdown", 40, 75));
  tick(engine);
  const pose = () => {
    tick(engine);
    return present.mock.calls.at(-1)[1];
  };
  return { engine, pose };
}

test("the held laser reports the exact pose only while alone", () => {
  const { engine, pose } = press();
  expect(pose()).toMatchObject({ x: 40, y: 75 });
  window.scrollY = 500;
  window.dispatchEvent(new Event("scroll"));
  expect(pose()).toBeUndefined();
  expect(pose()).toMatchObject({ y: 575 - engine.overlay.fxOffsetY });
  engine.spawnFlame(100, 2500);
  expect(pose()).toBeUndefined();
  engine.fire.clear();
  // Smoke or embers from the previous tick outlive the flame.
  engine.particles.clear();
  expect(pose()).toBeDefined();
  engine.container.dispatchEvent(pointerEvent("pointermove", 280, 120));
  expect(pose()).toBeUndefined();
  window.dispatchEvent(pointerEvent("pointerup", 280, 120));
  engine.particles.clear();
  expect(pose()).toBeUndefined();
});

test("a copy with the same id and art cannot opt in", () => {
  const { pose } = press({ ...laserCutter });
  expect(pose()).toBeUndefined();
});

test("custom art can retain the context even after switching back to the original laser", () => {
  const { pose } = press();
  expect(pose()).toBeDefined();
  let retained;
  const art = laserCutter.art;
  try {
    laserCutter.art = (ctx) => {
      retained = ctx;
    };
    expect(pose()).toBeUndefined();
  } finally {
    laserCutter.art = art;
  }
  expect(pose()).toBeUndefined();
  retained.shadowOffsetX = 500;
  retained.shadowColor = "red";
  expect(pose()).toBeUndefined();
});

test("the public context and an inherited nonstandard stroke require a full frame", () => {
  const { engine, pose } = press();
  engine.overlay.fxCtx.lineWidth = 40;
  expect(pose()).toBeUndefined();
  expect(pose()).toBeDefined();
  engine.fxCtx.fillRect(0, 0, 5, 5);
  expect(pose()).toBeUndefined();
  expect(pose()).toBeUndefined();
});
