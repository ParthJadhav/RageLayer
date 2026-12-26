import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { hammer } from "../src/tools.ts";
import { alphaAt, makeCanvas, pointerEvent, resetScroll, setViewport } from "./support/dom.mjs";
import { createTestEngine, disposeTestEngines, tick } from "./support/engine.mjs";

afterEach(() => {
  disposeTestEngines();
  resetScroll();
});

function scrollTo(y) {
  window.scrollY = y;
  window.dispatchEvent(new Event("scroll"));
}

function flash(engine, y) {
  engine.spawnParticle({
    kind: "flash",
    x: 100,
    y,
    vx: 0,
    vy: 0,
    gravity: 0,
    life: 0,
    maxLife: 2,
    size: 30,
  });
}

test("scrolling away clears once while the simulation keeps moving, then redraws on return", () => {
  const engine = createTestEngine({ height: 3000 });
  engine.spawnFlame(200, 200, 0.9);
  engine.spawnBugs(400, 200, 3);
  flash(engine, 100);
  tick(engine);
  const { fxCanvas } = engine.overlay;
  expect(alphaAt(fxCanvas, 100, 100)).toBeGreaterThan(0);
  const clear = spyOn(engine.overlay, "clearFx");
  const mask = spyOn(engine, "maskFxToPage");
  const present = spyOn(engine, "present");
  const age = engine.flames[0].age;
  const ttl = engine.bugs.bugs[0].ttl;

  scrollTo(2000);
  tick(engine, 4);
  expect(clear).toHaveBeenCalledTimes(1);
  expect(mask).not.toHaveBeenCalled();
  expect(present).not.toHaveBeenCalled();
  expect(alphaAt(fxCanvas, 100, 100)).toBe(0);
  expect(engine.frameRender).toEqual({ wet: 0, puffs: 0, solids: 0, hot: 0, flames: 0, bodies: 0 });
  expect(engine.flames[0].age).toBeGreaterThan(age);
  expect(engine.bugs.bugs[0].ttl).toBeLessThan(ttl);
  expect(engine.particles.flashJetCount).toBe(1);

  scrollTo(0);
  tick(engine);
  expect(alphaAt(fxCanvas, 100, 100)).toBeGreaterThan(0);
  expect(present).toHaveBeenCalledTimes(1);
  expect(engine.frameRender.flames).toBe(1);
});

test("the padded FX band includes each renderer's exact margin and follows resize", () => {
  const engine = createTestEngine({ height: 3000 });
  const bottom = engine.overlay.fxHeight;
  engine.spawnFlame(200, bottom + 301);
  engine.spawnBugs(400, bottom, 1);
  const bug = engine.bugs.bugs[0];
  bug.y = bottom + 21;
  flash(engine, bottom + 201);
  engine.render();
  expect(engine.fxPainted).toBe(false);

  bug.y--;
  engine.render();
  expect(engine.fxPainted).toBe(true);
  bug.y++;
  engine.flames[0].y--;
  engine.render();
  expect(engine.frameRender.flames).toBe(1);
  engine.flames[0].y++;
  flash(engine, bottom + 200);
  engine.render();
  expect(engine.frameRender.hot).toBe(1);

  setViewport(800, 1100, 3000);
  window.dispatchEvent(new Event("resize"));
  engine.render();
  expect(engine.frameRender.hot).toBe(2);
  expect(engine.frameRender.flames).toBe(1);
});

test("hover art, a singularity and rigid debris each require a frame without visible particles", () => {
  const engine = createTestEngine({ height: 3000 });
  flash(engine, 2500);
  engine.registerTool(hammer);
  engine.setTool("hammer");
  engine.container.dispatchEvent(pointerEvent("pointermove", 100, 100, { buttons: 0 }));
  engine.render();
  expect(alphaAt(engine.overlay.fxCanvas, 100, 100)).toBeGreaterThan(0);
  engine.setTool(null);
  engine.setSingularity({ x: 200, y: 200, radius: 50, charge: 1 });
  engine.render();
  expect(alphaAt(engine.overlay.fxCanvas, 200, 200)).toBeGreaterThan(0);
  engine.setSingularity(null);
  const drawBodies = spyOn(engine.physics, "render");
  const bodies = engine.fracture(300, 300, 60);
  expect(bodies).toBeGreaterThan(0);
  engine.render();
  expect(engine.frameRender.bodies).toBe(bodies);
  expect(drawBodies).toHaveBeenCalledTimes(1);
});

test("a retained public effects context can paint between otherwise blank frames", () => {
  const engine = createTestEngine({ height: 3000 });
  const ctx = engine.fxCtx;
  flash(engine, 2500);
  engine.render();
  ctx.fillRect(0, 0, 10, 10);
  expect(alphaAt(ctx.canvas, 5, 5)).toBe(255);
  engine.render();
  expect(alphaAt(ctx.canvas, 5, 5)).toBe(0);
});

test("post-FX clears once, then keeps heat and offscreen flash bloom on visible frames", () => {
  const engine = createTestEngine({ height: 3000 });
  // The test DOM has no WebGL. Record what the engine submits to the shader.
  const render = mock(() => {});
  const clear = mock(() => {});
  engine.postfx = { available: true, canvas: makeCanvas(800, 1008), render, clear, dispose() {} };
  engine.postfxEnabled = true;
  engine.heatCanvas = makeCanvas(100, 126);
  engine.heatCtx = engine.heatCanvas.getContext("2d");
  flash(engine, 100);
  engine.render();
  scrollTo(2000);
  engine.render();
  engine.render();
  expect(clear).toHaveBeenCalledTimes(1);
  expect(render).toHaveBeenCalledTimes(1);

  engine.heat(200, 2100, 50, 1);
  engine.spawnParticle({
    kind: "water",
    x: 200,
    y: 2100,
    vx: 0,
    vy: 0,
    life: 0,
    maxLife: 1,
    size: 5,
  });
  engine.render();
  expect(engine.frameRender.hot).toBe(0);
  expect(render).toHaveBeenCalledTimes(2);
  expect(render.mock.calls[1][2]).toMatchObject({ heatDrawn: true, heat: 0.012, bloom: 0.45 });
});
