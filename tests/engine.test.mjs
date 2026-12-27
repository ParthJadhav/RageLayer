import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ContentLayer } from "../src/content.ts";
import { RageLayerEngine } from "../src/engine.ts";
import { hammer, waterHose } from "../src/tools.ts";
import {
  flushResizeObservers,
  makeCanvas,
  pointerEvent,
  resetMediaMatches,
  resetScroll,
  setMediaMatch,
  setViewport,
  stubRect,
  trackGlobalListeners,
} from "./support/dom.mjs";

/**
 * Capture is switched off unless a test is specifically about it: it reaches
 * for the DOM rasterizer, and every other behaviour here is independent of
 * whether a page snapshot exists.
 */
const BASE = { captureContent: false, postFX: false, harvestElements: false, textMask: false };

const engines = new Set();

function makeEngine(options = {}) {
  const engine = new RageLayerEngine({ ...BASE, ...options });
  engines.add(engine);
  return engine;
}

beforeEach(() => {
  setViewport(1024, 768, 2000);
});

afterEach(() => {
  for (const engine of engines) {
    if (!engine.disposed) engine.dispose();
  }
  engines.clear();
  document.body.replaceChildren();
});

describe("whenReady", () => {
  test("overlay-only engines and failed captures resolve to idle", async () => {
    const engine = makeEngine();
    expect(await engine.whenReady()).toBe("idle");
    // The test DOM has no rasterizer, so a real capture must fall back.
    const errors = [];
    engine.onError((error) => errors.push(error.scope));
    const capture = engine.capture.capture();
    expect(engine.captureStatus).toBe("capturing");
    expect(await engine.whenReady()).toBe("idle");
    await capture;
    expect(errors).toEqual(["capture"]);
    expect(engine.listeners.get("statuschange")?.size).toBe(0);
  });

  test("each wait follows the current capture and removes its listener", async () => {
    const engine = makeEngine();
    for (const mode of ["snapshot", "live"]) {
      engine.capture.setStatus("capturing");
      const first = engine.whenReady();
      const second = engine.whenReady();
      engine.capture.setStatus(mode);
      expect(await Promise.all([first, second])).toEqual([mode, mode]);
      expect(await engine.whenReady()).toBe(mode);
      expect(engine.listeners.get("statuschange")?.size).toBe(0);
    }
  });

  test("aborting one wait leaves the capture and other callers alone", async () => {
    const engine = makeEngine();
    engine.capture.setStatus("capturing");
    const controller = new AbortController();
    const cancelled = engine.whenReady(controller.signal);
    const remaining = engine.whenReady();
    const reason = new Error("cancelled");
    controller.abort(reason);
    await expect(cancelled).rejects.toBe(reason);
    await expect(engine.whenReady(controller.signal)).rejects.toBe(reason);
    expect(engine.listeners.get("statuschange")?.size).toBe(1);
    engine.capture.setStatus("snapshot");
    expect(await remaining).toBe("snapshot");
  });

  test("disposal rejects pending and future waits instead of reporting a usable overlay", async () => {
    const engine = makeEngine();
    engine.capture.setStatus("capturing");
    const pending = engine.whenReady();
    engine.dispose();
    await expect(pending).rejects.toHaveProperty("name", "AbortError");
    await expect(engine.whenReady()).rejects.toHaveProperty("name", "AbortError");
  });
});

describe("engine lifecycle", () => {
  test("mounting attaches an inert, non-announced overlay", () => {
    const engine = makeEngine();

    const container = engine.container;
    expect(container.parentElement).toBe(document.body);
    expect(container.getAttribute("aria-hidden")).toBe("true");
    // The overlay must not be swept into its own page capture.
    expect(container.hasAttribute("data-ragelayer-ignore")).toBe(true);
    // With no tool selected the page underneath stays fully usable.
    expect(container.style.pointerEvents).toBe("none");
  });

  test("a custom target hosts the overlay instead of the body", () => {
    const host = document.createElement("section");
    document.body.appendChild(host);

    const engine = makeEngine({ target: host });

    expect(engine.container.parentElement).toBe(host);
  });

  test("dispose removes the overlay, fires once, and is idempotent", () => {
    const engine = makeEngine();
    let disposals = 0;
    engine.on("dispose", () => disposals++);

    engine.dispose();
    engine.dispose();

    expect(disposals).toBe(1);
    expect(engine.container.parentElement).toBeNull();
    expect(document.body.contains(engine.container)).toBe(false);
  });

  test("dispose detaches its window and document listeners", () => {
    const listeners = trackGlobalListeners();
    try {
      const engine = makeEngine();
      expect(listeners.outstanding).toBeGreaterThan(0);

      engine.dispose();

      expect(listeners.outstanding).toBe(0);
    } finally {
      listeners.restore();
    }
  });

  test("the overlay is sized to the document, not the viewport", () => {
    const engine = makeEngine();

    expect(engine.width).toBe(1024);
    // The document scrolls well past the viewport; damage has to reach all of it.
    expect(engine.height).toBe(2000);
    expect(engine.container.style.height).toBe("2000px");
  });

  test("event subscriptions can be cancelled", () => {
    const engine = makeEngine();
    let calls = 0;
    const off = engine.on("toolchange", () => calls++);

    engine.registerTool(hammer);
    engine.setTool("hammer");
    expect(calls).toBe(1);

    off();
    engine.setTool(null);
    expect(calls).toBe(1);
  });
});

describe("tool registration", () => {
  test("registering and selecting a tool arms the overlay", () => {
    const engine = makeEngine();
    engine.registerTool(hammer);

    expect(engine.getTools().map((tool) => tool.id)).toEqual(["hammer"]);
    expect(engine.tool).toBeNull();

    engine.setTool("hammer");

    expect(engine.tool?.id).toBe("hammer");
    // An armed overlay swallows pointer input and suppresses touch scrolling.
    expect(engine.container.style.pointerEvents).toBe("auto");
    expect(engine.container.style.touchAction).toBe("none");
  });

  test("selecting an unknown id deselects rather than throwing", () => {
    const engine = makeEngine();
    engine.registerTool(hammer);
    engine.setTool("hammer");

    engine.setTool("no-such-tool");

    expect(engine.tool).toBeNull();
    expect(engine.container.style.pointerEvents).toBe("none");
  });

  test("registerTools chains and accepts any iterable", () => {
    const engine = makeEngine();
    const result = engine.registerTools(new Set([hammer]));

    expect(result).toBe(engine);
    expect(engine.getTools()).toHaveLength(1);
  });

  test("toolschange reports the updated registry and selection in order", () => {
    const engine = makeEngine();
    const first = { ...hammer, name: "First" };
    const replacement = { ...hammer, name: "Replacement" };
    const other = { ...hammer, id: "other", name: "Other" };
    const seen = [];
    engine.on("toolschange", () => {
      seen.push([engine.getTools().map((tool) => tool.name), engine.tool?.name ?? null]);
    });

    engine.registerTools([first, other]);
    engine.setTool(first.id);
    engine.registerTool(replacement);
    engine.unregisterTool(other.id);
    engine.unregisterTool(first.id);
    engine.unregisterTool(first.id);

    expect(seen).toEqual([
      [["First"], null],
      [["First", "Other"], null],
      [["Replacement", "Other"], "Replacement"],
      [["Replacement"], "Replacement"],
      [[], null],
    ]);
  });

  test("unregistering the active tool deselects it first", () => {
    const engine = makeEngine();
    engine.registerTools([hammer]);
    engine.setTool("hammer");

    expect(engine.unregisterTool("hammer")).toBe(true);
    expect(engine.tool).toBeNull();
    expect(engine.getTools()).toHaveLength(0);
    expect(engine.unregisterTool("hammer")).toBe(false);
  });

  test("registration resets state a previous engine left in a shared tool", () => {
    let resets = 0;
    const tool = { id: "t", name: "T", icon: "x", hint: "h", reset: () => resets++ };

    const engine = makeEngine();
    engine.registerTool(tool);

    expect(resets).toBe(1);
  });

  test("replacing an active tool id releases the old tool and selects the replacement", () => {
    let oldUps = 0;
    let oldResets = 0;
    let newDowns = 0;
    let newResets = 0;
    let changes = 0;
    const first = {
      id: "same",
      name: "First",
      icon: "1",
      hint: "old",
      cursor: "grab",
      onUp: () => oldUps++,
      reset: () => oldResets++,
    };
    const replacement = {
      id: "same",
      name: "Replacement",
      icon: "2",
      hint: "new",
      cursor: "cell",
      onDown: () => newDowns++,
      reset: () => newResets++,
    };
    const engine = makeEngine();
    engine.registerTool(first);
    engine.setTool("same");
    engine.on("toolchange", () => changes++);
    engine.container.dispatchEvent(pointerEvent("pointerdown", 10, 10));

    engine.registerTool(replacement);

    expect(oldUps).toBe(1);
    expect(oldResets).toBe(2);
    expect(newResets).toBe(1);
    expect(changes).toBe(1);
    expect(engine.tool).toBe(replacement);
    expect(engine.getTools()).toEqual([replacement]);
    expect(engine.container.style.cursor).toBe("cell");

    engine.container.dispatchEvent(pointerEvent("pointerdown", 20, 20));
    expect(newDowns).toBe(1);
    expect(engine.unregisterTool("same")).toBe(true);
    expect(engine.tool).toBeNull();
  });

  test("an explicitly quiescent selected tool lets the frame scheduler sleep", () => {
    const tool = {
      id: "quiet",
      name: "Quiet",
      icon: "q",
      hint: "h",
      tick: () => {},
      hasPendingWork: () => false,
    };
    const engine = makeEngine({ toolStyle: "emoji" });
    engine.registerTool(tool);
    engine.setTool(tool.id);

    expect(engine.hasActiveWork()).toBe(false);
  });

  function holdOverVoid(tool = hammer, options = {}) {
    const engine = makeEngine({ quality: "high", ...options });
    engine.registerTool(tool);
    engine.setTool(tool.id);
    // A miss isolates the swing from the particles and shake of a hit.
    engine.onPage = () => false;
    engine.container.dispatchEvent(pointerEvent("pointerdown", 240, 200));
    return engine;
  }

  test("the held Hammer finishes its downswing and drains outstanding work before sleeping", () => {
    const engine = holdOverVoid();
    const start = engine.lastTime;
    engine.frame(start + 50);
    expect(engine.hasActiveWork()).toBe(true);
    let ticks = 0;
    engine.registerTool({
      id: "fuse",
      hasPendingWork: () => ticks < 2,
      backgroundTick: () => ticks++,
    });
    engine.frame(start + 70);
    engine.frame(start + 90);
    expect(ticks).toBe(2);
    expect(engine.frameClockSleeping).toBe(false);
    engine.monitor.record = () => "balanced";
    engine.frame(start + 110);
    expect(engine.qualityTier).toBe("balanced");
    expect(engine.frameClockSleeping).toBe(false);
    engine.monitor.record = () => null;
    engine.frame(start + 130);
    expect(engine.frameClockSleeping).toBe(true);
    expect(engine.pointerDown).toBe(true);
    engine.markSurface(100, 100, 5);
    expect(engine.frameClockSleeping).toBe(false);
  });

  test("copies, ticking tools and the animated Broom keep their held frames", async () => {
    const { broom } = await import("../src/tools.ts");
    const ticking = { ...hammer, tick() {}, hasPendingWork: () => false };
    for (const tool of [{ ...hammer }, ticking, broom]) {
      const engine = holdOverVoid(tool);
      engine.frame(engine.lastTime + 100);
      expect(engine.frameClockSleeping).toBe(false);
    }
    const engine = holdOverVoid(hammer, { toolStyle: "emoji" });
    engine.frame(engine.lastTime + 100);
    expect(engine.frameClockSleeping).toBe(false);
  });

  test("a custom art callback can retain its context across a held Hammer", () => {
    let retained;
    const engine = holdOverVoid({
      ...hammer,
      id: "custom",
      art: (ctx) => {
        retained = ctx;
      },
    });
    engine.frame(engine.lastTime + 80);
    window.dispatchEvent(pointerEvent("pointerup", 240, 200));
    engine.registerTool(hammer);
    engine.setTool(hammer.id);
    engine.container.dispatchEvent(pointerEvent("pointerdown", 240, 200));
    engine.frame(engine.lastTime + 100);
    expect(retained).toBeDefined();
    expect(engine.frameClockSleeping).toBe(false);
    retained.fillRect(0, 0, 5, 5);
    engine.frame(engine.lastTime + 20);
    expect(retained.getImageData(0, 0, 1, 1).data[3]).toBe(0);
  });

  test("a host taking the effects context keeps the held frame loop running", () => {
    const engine = holdOverVoid();
    engine.frame(engine.lastTime + 80);
    expect(engine.frameClockSleeping).toBe(true);
    const ctx = engine.fxCtx;
    expect(engine.raf).not.toBe(0);
    ctx.fillRect(0, 0, 5, 5);
    engine.frame(engine.lastTime + 20);
    expect(engine.frameClockSleeping).toBe(false);
    expect(ctx.getImageData(0, 0, 1, 1).data[3]).toBe(0);
  });

  test("ending a sleeping hold stamps the new frame clock even on cancel or a scripted strike", () => {
    for (const end of [
      () => window.dispatchEvent(pointerEvent("pointercancel", 240, 200)),
      (engine) => engine.pause(),
      (engine) => engine.clear(),
      (engine) => engine.undo(),
      (engine) => engine.strike(260, 210),
    ]) {
      const engine = holdOverVoid(hammer, { history: true });
      engine.frame(engine.lastTime + 80);
      expect(engine.frameClockSleeping).toBe(true);
      engine.lastTime -= 10_000;
      end(engine);
      expect(engine.pointerDown).toBe(false);
      expect(engine.frameClockSleeping).toBe(false);
      expect(engine.pointerInput.artUpAt).toBe(engine.lastTime / 1000);
      if (engine.paused) {
        expect(engine.raf).toBe(0);
        engine.resume();
        expect(engine.raf).not.toBe(0);
      }
      engine.dispose();
    }
  });

  test("waking an idle scheduler does not integrate or report the sleeping interval", () => {
    const deltas = [];
    const tool = {
      id: "quiet",
      name: "Quiet",
      icon: "q",
      hint: "h",
      tick: (_engine, dt) => deltas.push(dt),
      hasPendingWork: () => false,
    };
    const engine = makeEngine({ toolStyle: "emoji" });
    engine.registerTool(tool);
    engine.setTool(tool.id);

    cancelAnimationFrame(engine.raf);
    engine.raf = 0;
    engine.frame(performance.now() + 10);
    expect(engine.frameClockSleeping).toBe(true);

    // Model a long quiet period without making the test wait in wall time.
    engine.lastTime -= 10_000;
    engine.requestFrame();
    const wakeClock = engine.lastTime;
    engine.monitor.sampleStartedAt -= 1_000;
    engine.frame(wakeClock + 8);

    expect(deltas.at(-1)).toBeCloseTo(0.008, 4);
    expect(engine.performanceSnapshot.frame.max).toBeLessThan(20);
  });

  test("autonomous work advances after its tool is no longer selected", () => {
    let remaining = 2;
    let backgroundTicks = 0;
    const timed = {
      id: "timed",
      name: "Timed",
      icon: "t",
      hint: "h",
      tick: () => {},
      hasPendingWork: () => remaining > 0,
      backgroundTick: () => {
        backgroundTicks++;
        remaining--;
      },
    };
    const other = { id: "other", name: "Other", icon: "o", hint: "h" };
    const engine = makeEngine({ toolStyle: "emoji" });
    engine.registerTools([timed, other]);
    engine.setTool(timed.id);
    engine.setTool(other.id);

    engine.frame(performance.now() + 20);
    engine.frame(performance.now() + 40);

    expect(backgroundTicks).toBe(2);
    expect(engine.hasActiveWork()).toBe(false);
  });
});

describe("pointer dispatch", () => {
  function armed(engine, tool) {
    engine.registerTool(tool);
    engine.setTool(tool.id);
    stubRect(engine.container, { x: 0, y: 0, width: 800, height: 600 });
    return engine;
  }

  test("a press, drag and release reach the tool in order", () => {
    const seen = [];
    const tool = {
      id: "probe",
      name: "Probe",
      icon: "p",
      hint: "h",
      onDown: (_engine, event) => seen.push(["down", event.x, event.y]),
      onMove: (_engine, event) => seen.push(["move", event.x, event.y]),
      onUp: (_engine, event) => seen.push(["up", event.x, event.y]),
    };
    const engine = armed(makeEngine(), tool);

    engine.container.dispatchEvent(pointerEvent("pointerdown", 100, 120));
    engine.container.dispatchEvent(pointerEvent("pointermove", 140, 160));
    window.dispatchEvent(pointerEvent("pointerup", 140, 160));

    expect(seen.map((entry) => entry[0])).toEqual(["down", "move", "up"]);
    expect(seen[0].slice(1)).toEqual([100, 120]);
  });

  test("pointercancel releases the tool like a clean lift", () => {
    let ups = 0;
    const tool = {
      id: "probe",
      name: "Probe",
      icon: "p",
      hint: "h",
      onUp: () => ups++,
    };
    const engine = armed(makeEngine(), tool);

    engine.container.dispatchEvent(pointerEvent("pointerdown", 10, 10));
    window.dispatchEvent(pointerEvent("pointercancel", 10, 10));

    expect(ups).toBe(1);
  });

  test("a non-primary pointer is ignored so multi-touch cannot double-fire", () => {
    let downs = 0;
    const tool = {
      id: "probe",
      name: "Probe",
      icon: "p",
      hint: "h",
      onDown: () => downs++,
    };
    const engine = armed(makeEngine(), tool);

    engine.container.dispatchEvent(pointerEvent("pointerdown", 10, 10, { isPrimary: false }));

    expect(downs).toBe(0);
  });

  test("switching tools mid-gesture releases the outgoing tool", () => {
    let ups = 0;
    const first = {
      id: "first",
      name: "First",
      icon: "1",
      hint: "h",
      onUp: () => ups++,
    };
    const second = { id: "second", name: "Second", icon: "2", hint: "h" };
    const engine = armed(makeEngine(), first);
    engine.registerTool(second);

    engine.container.dispatchEvent(pointerEvent("pointerdown", 10, 10));
    engine.setTool("second");

    expect(ups).toBe(1);
  });

  test("ending a gesture immediately silences tool-only audio loops", () => {
    const stopped = [];
    const tool = { id: "probe", name: "Probe", icon: "p", hint: "h" };
    const engine = armed(makeEngine(), tool);
    engine.sound.loop = (name, target) => {
      if (target === 0) stopped.push(name);
    };

    engine.container.dispatchEvent(pointerEvent("pointerdown", 10, 10));
    window.dispatchEvent(pointerEvent("pointerup", 10, 10));

    expect([...stopped].sort()).toEqual(["flamethrower", "saw", "void", "water"]);
  });

  test("clear cancels a held tool without firing its release action", () => {
    let ups = 0;
    const heldStates = [];
    const tool = {
      id: "probe",
      name: "Probe",
      icon: "p",
      hint: "h",
      onUp: () => ups++,
      tick: (_engine, _dt, held) => heldStates.push(held),
    };
    const engine = armed(makeEngine(), tool);

    engine.container.dispatchEvent(pointerEvent("pointerdown", 10, 10));
    engine.clear();
    engine.frame(performance.now() + 20);

    expect(ups).toBe(0);
    expect(heldStates.at(-1)).toBe(false);
  });

  test("undo cancels a held tool instead of resuming on restored pixels", () => {
    let ups = 0;
    const heldStates = [];
    const tool = {
      id: "probe",
      name: "Probe",
      icon: "p",
      hint: "h",
      onUp: () => ups++,
      tick: (_engine, _dt, held) => heldStates.push(held),
    };
    const engine = armed(makeEngine({ history: true }), tool);

    engine.container.dispatchEvent(pointerEvent("pointerdown", 10, 10));
    expect(engine.undo()).toBe(true);
    engine.frame(performance.now() + 20);

    expect(ups).toBe(0);
    expect(heldStates.at(-1)).toBe(false);
  });

  describe("surface uploads", () => {
    function trackMarks(engine) {
      const layer = new ContentLayer();
      layer.adopt(makeCanvas(800, 600, "#fff"), 800, 600);
      // The test DOM has no WebGL. Mount the shaded canvas and inspect what
      // the engine submits to the renderer before its upload/merge step.
      layer.renderer.available = true;
      engine.contentLayer = layer;
      const direct = [];
      const bounded = [];
      layer.renderer.markDirty = (x0, y0, x1, y1, reconcile) => {
        (reconcile ? direct : bounded).push([(x0 + x1) / 2, (y0 + y1) / 2]);
      };
      return { direct, bounded, layer };
    }

    test("water marks its wash alone, then a quick hammer tap gets both pointer marks", () => {
      const engine = armed(makeEngine(), waterHose);
      const { direct, bounded } = trackMarks(engine);
      const now = performance.now();
      engine.container.dispatchEvent(pointerEvent("pointerdown", 400, 300));
      engine.frame(now + 20);
      engine.frame(now + 40);
      window.dispatchEvent(pointerEvent("pointerup", 400, 300));
      engine.frame(now + 60);
      expect(bounded).toContainEqual([400, 300]);
      expect(direct).toEqual([]);

      armed(engine, hammer);
      engine.container.dispatchEvent(pointerEvent("pointerdown", 100, 120));
      window.dispatchEvent(pointerEvent("pointerup", 700, 500));
      engine.frame(now + 80);
      expect(direct).toEqual([
        [100, 120],
        [700, 500],
      ]);
    });

    test("first access on release covers the press, and a cached context works after clear", () => {
      let ctx;
      let start;
      const engine = armed(makeEngine(), {
        id: "stamp",
        onDown(_engine, event) {
          start = event;
        },
        onUp(engine) {
          ctx ??= engine.surfaceCtx;
          ctx.fillRect(start.x, start.y, 5, 5);
        },
      });
      const { direct } = trackMarks(engine);
      engine.container.dispatchEvent(pointerEvent("pointerdown", 100, 120));
      window.dispatchEvent(pointerEvent("pointerup", 700, 500));
      engine.frame(performance.now() + 20);
      expect(direct).toContainEqual([100, 120]);
      expect(direct).toContainEqual([700, 500]);

      engine.clear();
      engine.strike(300, 300);
      expect(direct).toContainEqual([300, 300]);
    });

    test("a caller can retain the concrete page canvas through engine.content", () => {
      const engine = armed(makeEngine(), waterHose);
      const { direct } = trackMarks(engine);
      const ctx = engine.content.surface.getContext("2d");
      engine.container.dispatchEvent(pointerEvent("pointerdown", 300, 300));
      ctx.fillRect(300, 300, 5, 5);
      engine.frame(performance.now() + 20);
      expect(direct).toContainEqual([300, 300]);
    });

    test("a context cached from the 2D fallback remains covered after GL recovery", () => {
      let ctx;
      const engine = armed(makeEngine(), {
        id: "stamp",
        onDown: (_engine, event) => ctx.fillRect(event.x, event.y, 5, 5),
      });
      const { layer, direct } = trackMarks(engine);
      layer.renderer.available = false;
      ctx = layer.canvas.getContext("2d");
      layer.renderer.available = true;
      engine.strike(200, 250);
      expect(direct).toEqual([[200, 250]]);
    });
  });

  describe("scrolling under a still pointer", () => {
    afterEach(resetScroll);

    /** A probe that records every callback, and the pointer each tick was given. */
    function scrollProbe() {
      const calls = [];
      const ticks = [];
      const engine = armed(makeEngine(), {
        id: "probe",
        name: "Probe",
        icon: "p",
        hint: "h",
        onDown: (_engine, { x, y }) => calls.push({ type: "down", x, y }),
        onMove: (_engine, { x, y, dx, dy }) => calls.push({ type: "move", x, y, dx, dy }),
        onUp: (_engine, { x, y }) => calls.push({ type: "up", x, y }),
        tick: (_engine, _dt, held, { x, y }) => ticks.push({ held, x, y }),
      });
      let now = performance.now();
      const frame = () => {
        now += 20;
        engine.frame(now);
        return ticks.at(-1);
      };
      const scrollTo = (y) => {
        window.scrollY = y;
        window.dispatchEvent(new Event("scroll"));
      };
      return { engine, calls, frame, scrollTo };
    }

    test("a hovering tool stays under the pointer without firing its handlers", () => {
      const { engine, calls, frame, scrollTo } = scrollProbe();
      engine.container.dispatchEvent(pointerEvent("pointermove", 100, 120, { buttons: 0 }));
      expect(frame()).toEqual({ held: false, x: 100, y: 120 });
      calls.length = 0;

      scrollTo(300);
      expect(frame()).toEqual({ held: false, x: 100, y: 420 });
      scrollTo(50);
      expect(frame()).toEqual({ held: false, x: 100, y: 170 });

      expect(calls).toEqual([]);
    });

    test("a held tool keeps working on the spot now under the pointer", () => {
      const { engine, calls, frame, scrollTo } = scrollProbe();
      engine.container.dispatchEvent(pointerEvent("pointerdown", 100, 120));
      calls.length = 0;

      scrollTo(300);

      expect(frame()).toEqual({ held: true, x: 100, y: 420 });
      expect(calls).toEqual([]);
    });

    test("a pointer that left the page stays parked", () => {
      const { engine, frame, scrollTo } = scrollProbe();
      engine.container.dispatchEvent(pointerEvent("pointermove", 100, 120, { buttons: 0 }));
      engine.container.dispatchEvent(pointerEvent("pointerleave", 100, 120, { buttons: 0 }));
      const parked = frame();

      scrollTo(300);

      expect(frame()).toEqual(parked);
    });

    test("a scripted strike stays at its document point", () => {
      const { engine, frame, scrollTo } = scrollProbe();
      engine.container.dispatchEvent(pointerEvent("pointermove", 100, 120, { buttons: 0 }));
      engine.strike(400, 500);

      scrollTo(300);

      expect(frame()).toEqual({ held: false, x: 400, y: 500 });
    });

    test("the next real move still reports the whole document distance", () => {
      const { engine, calls, frame, scrollTo } = scrollProbe();
      engine.container.dispatchEvent(pointerEvent("pointerdown", 100, 120));
      engine.container.dispatchEvent(pointerEvent("pointermove", 110, 120));
      scrollTo(300);
      frame();
      engine.container.dispatchEvent(pointerEvent("pointermove", 115, 125));
      frame();

      expect(calls).toEqual([
        { type: "down", x: 100, y: 120 },
        { type: "move", x: 110, y: 120, dx: 10, dy: 0 },
        { type: "move", x: 115, y: 425, dx: 5, dy: 305 },
      ]);
    });
  });
});

describe("pause and resume", () => {
  test("explicit pause and resume emit a single change each", () => {
    const engine = makeEngine();
    const states = [];
    engine.on("pausechange", () => states.push(engine.paused));

    engine.pause();
    engine.pause();
    engine.resume();
    engine.resume();

    expect(states).toEqual([true, false]);
  });

  test("a hidden document suspends the engine on mount", () => {
    withVisibility("hidden", () => {
      const engine = makeEngine();
      expect(engine.paused).toBe(true);
    });
  });

  test("pauseWhenHidden: false keeps a background tab running", () => {
    withVisibility("hidden", () => {
      const engine = makeEngine({ pauseWhenHidden: false });
      expect(engine.paused).toBe(false);
    });
  });
});

describe("layout tracking", () => {
  test("a late-loading page growing taller is observed and re-measured", () => {
    const engine = makeEngine();
    expect(engine.height).toBe(2000);

    setViewport(1024, 768, 3200);
    flushResizeObservers();

    expect(engine.height).toBe(3200);
    expect(engine.container.style.height).toBe("3200px");
  });

  test("a window resize re-measures the overlay", () => {
    const engine = makeEngine();

    setViewport(800, 600, 1500);
    window.dispatchEvent(new Event("resize"));

    expect(engine.width).toBe(800);
    expect(engine.height).toBe(1500);
  });

  /**
   * The test DOM has no layout, so give the document the part that matters
   * here: the overlay's own box counts towards `scrollHeight`, and a document
   * taller than the window loses a scrollbar's width.
   */
  function layOut(engine, { width, height, page }) {
    setViewport(width, height);
    const html = document.documentElement;
    const scrollHeight = () =>
      Math.max(height, page, Number.parseFloat(engine.container.style.height) || 0);
    Object.defineProperty(html, "scrollHeight", { configurable: true, get: scrollHeight });
    Object.defineProperty(html, "clientWidth", {
      configurable: true,
      get: () => (scrollHeight() > height ? width - 15 : width),
    });
  }

  function resizeTo(engine, layout) {
    layOut(engine, layout);
    window.dispatchEvent(new Event("resize"));
  }

  /** Stand in for the browser-only rasterizers, and record what they are asked for. */
  function stubCapture(engine, { live }) {
    const adopt = (layer, { width, height }) => {
      layer.live = live;
      layer.adopt(makeCanvas(width, height, "#3d6fb5"), width, height);
    };
    const captures = [];
    const repaints = [];
    engine.capture.rasterize = async (layer, geometry) => {
      captures.push(geometry.height);
      adopt(layer, geometry);
      return live;
    };
    const layer = new ContentLayer();
    if (live) {
      const repaint = () => {
        repaints.push(layer.height);
        return makeCanvas(layer.width, layer.height, "#3d6fb5");
      };
      engine.capture.liveSource = { repaint, dispose() {} };
    }
    adopt(layer, engine);
    engine.capture.install(layer);
    return { captures, repaints };
  }

  test("a page that reflows shorter takes the overlay with it", () => {
    const engine = makeEngine();
    resizeTo(engine, { width: 400, height: 768, page: 3000 });
    expect(engine.height).toBe(3000);

    resizeTo(engine, { width: 1024, height: 768, page: 1200 });

    expect(engine.height).toBe(1200);
    expect(engine.container.style.height).toBe("1200px");
  });

  test("a short page gains no scrollbar when the window gets less tall", () => {
    setViewport(1024, 768);
    const engine = makeEngine();
    expect(engine.height).toBe(768);

    resizeTo(engine, { width: 1024, height: 500, page: 300 });

    expect(engine.height).toBe(500);
    expect(engine.width).toBe(1024);
    expect(engine.container.style.height).toBe("500px");
  });

  /** Longer than a recapture waits for the page to settle. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 450));

  test("a page that goes on reflowing after the resize is measured once it settles", async () => {
    const engine = makeEngine();
    resizeTo(engine, { width: 400, height: 768, page: 3000 });
    const { captures } = stubCapture(engine, { live: false });

    // A masonry grid, say, that lays itself out again a moment after the event.
    resizeTo(engine, { width: 1024, height: 768, page: 2000 });
    layOut(engine, { width: 1024, height: 768, page: 1200 });
    await settle();

    expect(captures).toEqual([1200]);
    expect(engine.content.height).toBe(1200);
    expect(engine.container.style.height).toBe("1200px");
  });

  // Something positioned out of the flow, such as an open menu or a decoration
  // that moves, can change the document's height without resizing the window or
  // an observed box. Nothing is captured again for that: it would cost every
  // wound.
  const menuOpen = { width: 1024, height: 768, page: 900 };
  const menuClosed = { width: 1024, height: 768, page: 300 };

  test("live refresh still presents while a held Hammer sleeps", async () => {
    const engine = makeEngine({ captureMode: "live", liveRefreshMs: 0 });
    const { repaints } = stubCapture(engine, { live: true });
    engine.registerTool(hammer);
    engine.setTool(hammer.id);
    engine.onPage = () => false;
    engine.container.dispatchEvent(pointerEvent("pointerdown", 240, 200));
    engine.frame(engine.lastTime + 80);
    expect(engine.frameClockSleeping).toBe(true);

    let presents = 0;
    engine.contentLayer.present = () => presents++;
    await engine.refreshContent();

    expect(repaints).toEqual([engine.height]);
    expect(presents).toBe(1);
    expect(engine.pointerDown).toBe(true);
  });

  test("a menu that closes on a live page costs no damage and does not freeze it", async () => {
    const engine = makeEngine({ captureMode: "live", liveRefreshMs: 0, history: true });
    resizeTo(engine, menuOpen);
    const { captures, repaints } = stubCapture(engine, { live: true });
    engine.checkpoint();

    layOut(engine, menuClosed);
    await engine.refreshContent();
    await settle();
    await engine.refreshContent();

    expect(repaints).toEqual([900, 900]);
    expect(captures).toEqual([]);
    expect(engine.historyState.canUndo).toBe(true);

    // The next resize that is heard brings everything to the page's own size.
    window.dispatchEvent(new Event("resize"));
    await settle();
    expect(captures).toEqual([768]);
    expect(engine.container.style.height).toBe("768px");
  });

  test("the overlay and the copy agree when a menu closes during the capture", async () => {
    const engine = makeEngine();
    resizeTo(engine, menuOpen);
    const { captures } = stubCapture(engine, { live: false });
    const rasterize = engine.capture.rasterize;
    engine.capture.rasterize = (...args) => {
      layOut(engine, menuClosed);
      return rasterize(...args);
    };

    await engine.capture.capture();

    expect(captures).toEqual([900]);
    expect(engine.container.style.height).toBe(`${engine.content.height}px`);
  });

  test("a live page whose end keeps moving is repainted on every refresh", async () => {
    const engine = makeEngine({ captureMode: "live", liveRefreshMs: 0, history: true });
    const page = { width: 1024, height: 768, page: 2020 };
    resizeTo(engine, page);
    const { captures, repaints } = stubCapture(engine, { live: true });
    engine.checkpoint();

    for (const height of [2013, 2000, 2007, 2020]) {
      layOut(engine, { ...page, page: height });
      await engine.refreshContent();
    }
    await settle();

    expect(repaints).toEqual([2020, 2020, 2020, 2020]);
    expect(captures).toEqual([]);
    expect(engine.historyState.canUndo).toBe(true);
  });

  test("a live page is still repainted while observed resizes hold off its recapture", async () => {
    const engine = makeEngine({ captureMode: "live", liveRefreshMs: 0 });
    const page = { width: 1024, height: 768, page: 2020 };
    resizeTo(engine, page);
    const { captures, repaints } = stubCapture(engine, { live: true });

    for (const height of [2013, 2000, 2007]) {
      layOut(engine, { ...page, page: height });
      flushResizeObservers();
      await engine.refreshContent();
    }
    expect(repaints).toEqual([2020, 2020, 2020]);
    expect(captures).toEqual([]);

    await settle();
    expect(captures).toEqual([2007]);
    expect(engine.container.style.height).toBe("2007px");
  });

  test("a page that keeps changing height is not captured over and over", async () => {
    const engine = makeEngine({ history: true });
    const { captures } = stubCapture(engine, { live: false });
    const rasterize = engine.capture.rasterize;
    engine.capture.rasterize = (...args) => {
      layOut(engine, { width: 1024, height: 768, page: 2000 + (captures.length % 2) * 20 });
      return rasterize(...args);
    };

    await engine.capture.capture();
    const attempts = captures.length;
    engine.checkpoint();
    await settle();

    expect(captures).toHaveLength(attempts);
    expect(engine.captureStatus).toBe("snapshot");
    expect(engine.historyState.canUndo).toBe(true);
  });

  test("a toast that makes a live page taller for a while costs no damage", async () => {
    const engine = makeEngine({ captureMode: "live", liveRefreshMs: 0, history: true });
    const page = { width: 1024, height: 768, page: 2000 };
    resizeTo(engine, page);
    const { captures, repaints } = stubCapture(engine, { live: true });
    engine.checkpoint();

    layOut(engine, { ...page, page: 2100 });
    await engine.refreshContent();
    await settle();
    layOut(engine, page);
    await engine.refreshContent();

    expect(captures).toEqual([]);
    expect(repaints).toEqual([2000]);
    expect(engine.container.style.height).toBe("2000px");
    expect(engine.historyState.canUndo).toBe(true);
  });
});

describe("history", () => {
  test("history is opt-in", () => {
    const engine = makeEngine();
    expect(engine.historyState).toEqual({
      canUndo: false,
      canRedo: false,
      undoDepth: 0,
      redoDepth: 0,
    });
    expect(engine.checkpoint()).toBe(false);
    expect(engine.undo()).toBe(false);
    expect(engine.redo()).toBe(false);
  });

  test("enabling history makes checkpoints undoable and redoable", () => {
    const engine = makeEngine({ history: true });
    let changes = 0;
    engine.on("historychange", () => changes++);

    expect(engine.checkpoint("first")).toBe(true);
    expect(engine.historyState.canUndo).toBe(true);

    expect(engine.undo()).toBe(true);
    expect(engine.historyState.canUndo).toBe(false);
    expect(engine.historyState.canRedo).toBe(true);

    expect(engine.redo()).toBe(true);
    expect(engine.historyState.canRedo).toBe(false);
    expect(changes).toBeGreaterThanOrEqual(3);
  });

  test("clearHistory drops both stacks", () => {
    const engine = makeEngine({ history: true });
    engine.checkpoint();
    engine.clearHistory();

    expect(engine.historyState.canUndo).toBe(false);
    expect(engine.historyState.canRedo).toBe(false);
  });
});

describe("page queries without capture", () => {
  test("an uncaptured page is solid everywhere", () => {
    const engine = makeEngine();

    expect(engine.pageOpacityAt(10, 10)).toBe(1);
    expect(engine.onPage(10, 10)).toBe(true);
    expect(engine.content).toBeNull();
  });
});

describe("reduced motion", () => {
  const QUERY = "(prefers-reduced-motion: reduce)";

  afterEach(resetMediaMatches);

  test("the system preference removes nonessential transitions by default", () => {
    setMediaMatch(QUERY, true);
    const engine = makeEngine();

    expect(engine.overlay.vignette.style.transition).toBe("none");
  });

  test("only system sessions subscribe, and disposal detaches the listener", () => {
    const original = window.matchMedia;
    const listeners = new Set();
    const query = {
      matches: false,
      addEventListener(type, cb) {
        if (type === "change") listeners.add(cb);
      },
      removeEventListener(type, cb) {
        if (type === "change") listeners.delete(cb);
      },
    };
    window.matchMedia = (name) => (name === QUERY ? query : original(name));
    try {
      const first = makeEngine();
      const second = makeEngine({ reducedMotion: "system" });
      const full = makeEngine({ reducedMotion: false });
      const reduced = makeEngine({ reducedMotion: true });
      expect(listeners.size).toBe(2);
      first.shake(10);
      for (const cb of listeners) cb({ matches: true });
      expect(first.overlay.isShaking).toBe(false);
      expect(first.overlay.vignette.style.transition).toBe("none");
      expect(full.overlay.vignette.style.transition).not.toBe("none");
      first.dispose();
      expect(listeners.size).toBe(1);
      for (const cb of listeners) cb({ matches: false });
      expect(second.overlay.vignette.style.transition).not.toBe("none");
      expect(reduced.overlay.vignette.style.transition).toBe("none");
      second.dispose();
      expect(listeners.size).toBe(0);
    } finally {
      window.matchMedia = original;
    }
  });

  test("an explicit false keeps full motion even when the system asks to reduce", () => {
    setMediaMatch(QUERY, true);
    const engine = makeEngine({ reducedMotion: false });

    expect(engine.overlay.vignette.style.transition).not.toBe("none");
  });

  test("an explicit true reduces motion even when the system does not ask", () => {
    setMediaMatch(QUERY, false);
    const engine = makeEngine({ reducedMotion: true });

    expect(engine.overlay.vignette.style.transition).toBe("none");
  });
});

describe("sound", () => {
  test("sound is off unless the host opts in", () => {
    expect(makeEngine().sound.enabled).toBe(false);
    expect(makeEngine({ soundEnabled: true }).sound.enabled).toBe(true);
  });

  test("setSound toggles at runtime", () => {
    const engine = makeEngine();
    engine.setSound(true);
    expect(engine.sound.enabled).toBe(true);
    engine.setSound(false);
    expect(engine.sound.enabled).toBe(false);
  });
});

function withVisibility(state, body) {
  const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  try {
    body();
  } finally {
    delete document.visibilityState;
    if (descriptor) Object.defineProperty(Document.prototype, "visibilityState", descriptor);
  }
}
