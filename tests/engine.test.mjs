import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ContentLayer } from "../src/content.ts";
import { RageLayerEngine } from "../src/engine.ts";
import { hammer, waterHose } from "../src/tools.ts";
import {
  flushIntersectionObservers,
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

  test("a page that reflows shorter than the capture cap is covered whole again", async () => {
    const engine = makeEngine();
    const footer = document.createElement("footer");
    document.body.append(footer);
    stubRect(footer, { y: 12_500, width: 400, height: 100 });
    resizeTo(engine, { width: 400, height: 768, page: 13_000 });
    const { captures } = stubCapture(engine, { live: false });
    engine.capture.enterContentMode();
    expect(engine.container.style.height).toBe("12000px");
    expect(getComputedStyle(footer).visibility).toBe("visible");

    stubRect(footer, { y: 8_500, width: 1024, height: 100 });
    resizeTo(engine, { width: 1024, height: 768, page: 9000 });
    await settle();

    expect(captures).toEqual([9000]);
    expect(engine.container.style.height).toBe("9000px");
    expect(footer.style.visibility).toBe("");
    expect(getComputedStyle(footer).visibility).toBe("hidden");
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

  describe("inside a positioned body", () => {
    const measure = Element.prototype.getBoundingClientRect;
    const offsetLeft = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetLeft");
    afterEach(() => {
      Element.prototype.getBoundingClientRect = measure;
      // Put back, not deleted: other test files share this DOM, and without it
      // their pointers are at NaN.
      Object.defineProperty(HTMLElement.prototype, "offsetLeft", offsetLeft);
      Reflect.deleteProperty(HTMLElement.prototype, "offsetParent");
      Reflect.deleteProperty(document.body, "getBoundingClientRect");
      document.body.removeAttribute("style");
      resetScroll();
    });

    /**
     * Lay the overlay out from the corner of a positioned body at `left`/`top`
     * in the document, the way a browser would. Returned so a test can move it.
     */
    function positionedBody(left, top, width = 800) {
      const block = { left, top, width, scaleX: 1 };
      document.body.style.position = "relative";
      Object.defineProperty(HTMLElement.prototype, "offsetParent", {
        configurable: true,
        get() {
          return this.parentElement === document.body ? document.body : null;
        },
      });
      Element.prototype.getBoundingClientRect = function () {
        if (this.parentElement !== document.body) return measure.call(this);
        const { style } = this;
        const [, percent = 0, extra = 0] =
          /^(?:calc\()?(\d+)%(?: \+ (.+)px\))?$/.exec(style.width) ?? [];
        return {
          left: block.left + Number.parseFloat(style.left) - window.scrollX,
          top: block.top + Number.parseFloat(style.top) - window.scrollY,
          height: Number.parseFloat(style.height),
          width:
            block.scaleX *
            (style.width.endsWith("px")
              ? Number.parseFloat(style.width)
              : (block.width * Number(percent)) / 100 + Number(extra)),
        };
      };
      return block;
    }

    /** Where the overlay is in the document, and how wide. */
    function place(engine) {
      const { left, top, width } = engine.container.getBoundingClientRect();
      return { x: left + window.scrollX, y: top + window.scrollY, width };
    }

    test("an explicit document root works before the body exists", () => {
      const target = document.documentElement;
      Object.defineProperty(document, "body", { configurable: true, value: null });
      try {
        const engine = makeEngine({ target, contentRoot: target });
        expect(engine.container.parentElement).toBe(target);
      } finally {
        Reflect.deleteProperty(document, "body");
      }
    });

    test("the overlay covers the document, not the body", () => {
      positionedBody(112, 8);

      const engine = makeEngine();

      expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
      expect(engine.container.style.height).toBe("2000px");
    });

    test("a zoomed body keeps its percentage width", () => {
      positionedBody(0, 0, 800);
      setViewport(1000, 768);
      document.body.style.setProperty("zoom", "2");
      expect(makeEngine().container.style.width).toBe("100%");
    });

    test("a scaled document keeps the overlay at the body's CSS width", () => {
      positionedBody(0, 0, 1000);
      setViewport(1000, 768);
      const html = document.documentElement;
      html.style.transform = "scaleX(2)";
      try {
        expect(makeEngine().container.style.width).toBe("100%");
      } finally {
        html.style.removeProperty("transform");
      }
    });

    test("a translation after opening does not clip the right edge", () => {
      positionedBody(112, 0);
      const engine = makeEngine();
      document.body.style.transform = "translateY(40px)";
      window.dispatchEvent(new Event("resize"));
      expect(place(engine).width).toBe(1024);
    });

    test("translating right after opening adds no horizontal scrollbar", () => {
      const block = positionedBody(0, 0, 500);
      setViewport(1000, 768);
      const engine = makeEngine();
      block.left = 100;
      document.body.style.transform = "translateX(100px)";
      window.dispatchEvent(new Event("resize"));
      const { x, width } = place(engine);
      expect(x + width).toBeLessThanOrEqual(1000);
    });

    test("translating a negative margin back to zero clears the overlay offset", () => {
      const block = positionedBody(-100, 0, 1000);
      setViewport(1000, 768);
      const engine = makeEngine();
      block.left = 0;
      document.body.style.transform = "translateX(100px)";
      window.dispatchEvent(new Event("resize"));
      expect(place(engine)).toEqual({ x: 0, y: 0, width: 1000 });
    });

    test("a resize during the animation delay leaves room for the margin to move", () => {
      const block = positionedBody(0, 0, 500);
      setViewport(1000, 768);
      const engine = makeEngine();
      animate(document.body, "running", { marginLeft: "0px" }, { marginLeft: "100px" });
      try {
        window.dispatchEvent(new Event("resize"));
        block.left = 100;
        const { x, width } = place(engine);
        expect(x + width).toBeLessThanOrEqual(1000);
      } finally {
        Reflect.deleteProperty(document.body, "getAnimations");
      }
    });

    test("an animating margin cannot push the overlay past the window", () => {
      const block = positionedBody(0, 0, 500);
      setViewport(1000, 768);
      const engine = makeEngine();
      animate(document.body, "running", { marginLeft: "0px" }, { marginLeft: "100px" });
      try {
        block.left = 50;
        window.dispatchEvent(new Event("resize"));
        const { x, width } = place(engine);
        expect(x + width).toBeLessThanOrEqual(1000);
      } finally {
        Reflect.deleteProperty(document.body, "getAnimations");
      }
      block.left = 100;
      window.dispatchEvent(new Event("resize"));
      expect(place(engine)).toEqual({ x: 0, y: 0, width: 1000 });
    });

    test("a scale change at the origin fits the window without a resize", async () => {
      const block = positionedBody(0, 0, 500);
      setViewport(1000, 400);
      const engine = makeEngine();
      for (const scale of [2, 1]) {
        block.scaleX = scale;
        document.body.style.transform = scale === 2 ? "scaleX(2)" : "none";
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(place(engine).width).toBe(1000);
      }
    });

    test("translating a negative top back to zero adds no vertical scroll", () => {
      const block = positionedBody(0, -100, 1000);
      setViewport(1000, 400);
      const engine = makeEngine();
      block.top = 0;
      document.body.style.transform = "translateY(100px)";
      window.dispatchEvent(new Event("resize"));
      expect(place(engine).y).toBe(0);
    });

    test("scaling after opening does not double the document width", () => {
      const block = positionedBody(0, 0, 500);
      setViewport(1000, 768);
      const engine = makeEngine();
      expect(place(engine).width).toBe(1000);

      block.scaleX = 2;
      document.body.style.transformOrigin = "0 0";
      document.body.style.transform = "scaleX(2)";
      window.dispatchEvent(new Event("resize"));
      expect(place(engine).width).toBe(1000);

      block.scaleX = 1;
      document.body.style.removeProperty("transform");
      window.dispatchEvent(new Event("resize"));
      expect(place(engine).width).toBe(1000);
    });

    test("a decal survives a matching background moving under it and back", async () => {
      const block = positionedBody(0, 0, 500);
      document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
      const engine = makeEngine({ captureMode: "snapshot", history: true });
      stubCapture(engine, { live: false });
      await engine.capture.capture();
      const layer = engine.content;
      const base = layer.baseImage.getContext("2d");
      base.fillStyle = "white";
      base.fillRect(0, 0, 500, 40);
      base.fillStyle = "red";
      base.fillRect(10, 0, 10, 10);
      layer.restoreAll();
      engine.surfaceCtx.fillStyle = "red";
      engine.surfaceCtx.fillRect(110, 0, 10, 10);
      engine.markSurface(115, 5, 10);
      expect(engine.checkpoint()).toBe(true);
      const pixel = (ctx) => Array.from(ctx.getImageData(115, 5, 1, 1).data);
      for (const left of [100, 0]) {
        block.left = left;
        window.dispatchEvent(new Event("resize"));
        await settle();
        expect(pixel(base)).toEqual(left ? [255, 0, 0, 255] : [255, 255, 255, 255]);
        expect(pixel(layer.ctx)).toEqual([255, 0, 0, 255]);
      }
      layer.punch(115, 5, 10);
      expect(engine.undo()).toBe(true);
      expect(pixel(layer.ctx)).toEqual([255, 0, 0, 255]);
    });

    for (const repair of ["restore", "wash"]) {
      test(`${repair} clears a matching decal only inside the disc and preserves undo`, async () => {
        const block = positionedBody(0, 0, 500);
        document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
        const engine = makeEngine({ captureMode: "snapshot", history: true });
        stubCapture(engine, { live: false });
        await engine.capture.capture();
        const layer = engine.content;
        const base = layer.baseImage.getContext("2d");
        base.fillStyle = "white";
        base.fillRect(0, 0, 500, 40);
        base.fillStyle = "red";
        base.fillRect(10, 0, 20, 20);
        layer.restoreAll();
        engine.surfaceCtx.fillStyle = "red";
        engine.surfaceCtx.fillRect(110, 0, 20, 20);
        engine.markSurface(120, 10, 20);
        const move = async (left) => {
          block.left = left;
          window.dispatchEvent(new Event("resize"));
          await settle();
        };
        await move(100);
        expect(engine.checkpoint()).toBe(true);
        layer[repair](120, 10, 10);
        await move(0);
        const pixel = (x, y) => Array.from(layer.ctx.getImageData(x, y, 1, 1).data);
        expect(pixel(120, 10)).toEqual([255, 255, 255, 255]);
        expect(pixel(111, 1)).toEqual([255, 0, 0, 255]);
        expect(engine.undo()).toBe(true);
        expect(pixel(120, 10)).toEqual([255, 0, 0, 255]);
      });
    }

    for (const mode of ["snapshot", "live", "auto"]) {
      test(`demolition follows a moved ${mode} copy through undo and back`, async () => {
        const block = positionedBody(0, 0, 500);
        document.body.getBoundingClientRect = () => ({ ...block, height: 1800 });
        const image = document.createElement("img");
        image.getBoundingClientRect = () => ({
          left: block.left + 10,
          top: block.top + 10,
          width: 60,
          height: 40,
        });
        document.body.append(image);
        const engine = makeEngine({
          captureMode: mode,
          liveRefreshMs: 0,
          history: true,
          harvestElements: true,
        });
        stubCapture(engine, { live: mode !== "snapshot" });
        await engine.capture.capture();
        expect(engine.pageElements).toHaveLength(1);
        expect(engine.checkpoint()).toBe(true);
        const move = async (left, top) => {
          Object.assign(block, { left, top });
          window.dispatchEvent(new Event("resize"));
          await settle();
        };
        await move(100, 50);
        expect(engine.demolish(40, 30)).toBe(false);
        expect(engine.demolish(140, 80)).toBe(true);
        expect(engine.undo()).toBe(true);
        expect(engine.demolish(140, 80)).toBe(true);
        await move(0, 0);
        expect(engine.pageElements[0]).toMatchObject({ x: 10, y: 10, taken: true });
      });
    }

    test("fixed snapshot pixels and demolition targets stay put when the body moves", async () => {
      const block = positionedBody(100, 0, 500);
      document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
      const marker = document.createElement("img");
      marker.style.position = "fixed";
      stubRect(marker, { x: 150, y: 10, width: 60, height: 40 });
      document.body.append(marker);
      const engine = makeEngine({ captureMode: "snapshot", history: true, harvestElements: true });
      stubCapture(engine, { live: false });
      await engine.capture.capture();
      const layer = engine.content;
      const base = layer.baseImage.getContext("2d");
      base.fillStyle = "#ff0000";
      base.fillRect(150, 10, 60, 40);
      base.fillRect(400, 10, 60, 40);
      layer.restoreAll();
      expect(engine.checkpoint()).toBe(true);
      block.left = 0;
      window.dispatchEvent(new Event("resize"));
      await settle();
      const pixel = (x) => Array.from(layer.ctx.getImageData(x, 30, 1, 1).data);
      const red = [255, 0, 0, 255];
      expect(pixel(180)).toEqual(red);
      expect(pixel(80)).not.toEqual(red);
      expect(pixel(330)).toEqual(red);
      expect(engine.demolish(80, 30)).toBe(false);
      expect(engine.demolish(180, 30)).toBe(true);
      expect(engine.undo()).toBe(true);
      expect(pixel(180)).toEqual(red);
    });

    test.each(["empty", "nested", "painted child"])(
      "a marker behind a transparent fixed overlay (%s) moves through undo",
      async (contents) => {
        const block = positionedBody(0, 0, 500);
        document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
        const box = document.createElement("div");
        box.style.cssText = "position:fixed;background:transparent";
        if (contents === "nested") box.append(document.createElement("span"));
        if (contents === "painted child") {
          const child = document.createElement("span");
          child.style.background = "blue";
          stubRect(child, { x: 280, y: 0, width: 10, height: 40 });
          box.append(child);
        }
        stubRect(box, { x: 200, y: 0, width: 100, height: 40 });
        document.body.append(box);
        const engine = makeEngine({ captureMode: "snapshot", history: true });
        stubCapture(engine, { live: false });
        await engine.capture.capture();
        const layer = engine.content;
        const base = layer.baseImage.getContext("2d");
        base.fillStyle = "red";
        base.fillRect(220, 0, 20, 40);
        if (contents === "painted child") {
          base.fillStyle = "blue";
          base.fillRect(280, 0, 10, 40);
        }
        layer.restoreAll();
        expect(engine.checkpoint()).toBe(true);
        block.left = 100;
        window.dispatchEvent(new Event("resize"));
        await settle();
        const reds = () => [230, 330].map((x) => layer.ctx.getImageData(x, 20, 1, 1).data[0]);
        expect(reds()).toEqual([61, 255]);
        if (contents === "painted child") {
          expect(layer.ctx.getImageData(285, 20, 1, 1).data[2]).toBe(255);
          expect(layer.ctx.getImageData(385, 20, 1, 1).data[2]).toBe(181);
        }
        layer.punch(330, 20, 10);
        expect(engine.undo()).toBe(true);
        expect(reds()).toEqual([61, 255]);
        if (contents === "painted child") {
          expect(layer.ctx.getImageData(285, 20, 1, 1).data[2]).toBe(255);
          expect(layer.ctx.getImageData(385, 20, 1, 1).data[2]).toBe(181);
        }
      },
    );

    test("a fixed box does not duplicate a moving marker through undo", async () => {
      const block = positionedBody(0, 0, 500);
      document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
      const box = document.createElement("div");
      box.style.cssText = "position:fixed;background:blue";
      stubRect(box, { x: 200, y: 0, width: 40, height: 40 });
      document.body.append(box);
      const engine = makeEngine({ captureMode: "snapshot", history: true });
      stubCapture(engine, { live: false });
      await engine.capture.capture();
      const layer = engine.content;
      const base = layer.baseImage.getContext("2d");
      base.fillStyle = "white";
      base.fillRect(0, 0, 500, 40);
      base.fillStyle = "blue";
      base.fillRect(200, 0, 40, 40);
      base.fillStyle = "red";
      base.fillRect(300, 0, 20, 40);
      layer.restoreAll();
      expect(engine.checkpoint()).toBe(true);
      block.left = 100;
      window.dispatchEvent(new Event("resize"));
      await settle();
      const check = () => {
        const pixel = (x) => Array.from(layer.ctx.getImageData(x, 20, 1, 1).data);
        expect(pixel(210)).toEqual([0, 0, 255, 255]);
        expect(pixel(310)).toEqual([255, 255, 255, 255]);
        expect(pixel(410)).toEqual([255, 0, 0, 255]);
      };
      check();
      layer.punch(410, 20, 10);
      expect(engine.undo()).toBe(true);
      check();
    });

    test("moving a snapshot keeps the banner beneath a fixed box through undo", async () => {
      const block = positionedBody(100, 0, 500);
      document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
      const box = document.createElement("div");
      box.style.position = "fixed";
      stubRect(box, { x: 250, y: 0, width: 40, height: 40 });
      document.body.append(box);
      const engine = makeEngine({ captureMode: "snapshot", history: true });
      stubCapture(engine, { live: false });
      await engine.capture.capture();
      const layer = engine.content;
      const base = layer.baseImage.getContext("2d");
      base.fillStyle = "white";
      base.fillRect(0, 0, 1024, 40);
      base.fillStyle = "red";
      base.fillRect(100, 0, 500, 40);
      base.fillStyle = "blue";
      base.fillRect(250, 0, 40, 40);
      layer.restoreAll();
      expect(engine.checkpoint()).toBe(true);
      block.left = 0;
      window.dispatchEvent(new Event("resize"));
      await settle();
      const pixel = (x) => Array.from(layer.ctx.getImageData(x, 20, 1, 1).data);
      expect(pixel(170)).toEqual([255, 0, 0, 255]);
      expect(pixel(270)).toEqual([0, 0, 255, 255]);
      layer.punch(170, 20, 10);
      expect(engine.undo()).toBe(true);
      expect(pixel(170)).toEqual([255, 0, 0, 255]);
    });

    test("a checkpointed snapshot follows the body and keeps its hit coordinates", async () => {
      const block = positionedBody(0, 0, 500);
      document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
      const engine = makeEngine({ captureMode: "snapshot", history: true });
      stubCapture(engine, { live: false });
      await engine.capture.capture();
      expect(engine.checkpoint()).toBe(true);
      for (const left of [100, 0]) {
        block.left = left;
        window.dispatchEvent(new Event("resize"));
        await settle();
        expect(engine.overlay.originX).toBe(left);
        expect(engine.historyState.canUndo).toBe(true);
      }
    });

    for (const initial of ["relative", "static"]) {
      test(`a saved ${initial} snapshot moves without shifting effects or tool presses`, async () => {
        const block = positionedBody(initial === "relative" ? 112 : 0, 0);
        document.body.style.position = initial;
        document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
        const engine = makeEngine({ captureMode: "snapshot", history: true });
        stubCapture(engine, { live: false });
        await engine.capture.capture();
        const layer = engine.content;
        const base = layer.baseImage.getContext("2d");
        base.fillStyle = "#ff0000";
        base.fillRect(block.left, 0, 10, 10);
        layer.restoreAll();
        expect(engine.checkpoint()).toBe(true);
        layer.punch(250, 20, 12);
        document.body.style.position = "relative";
        block.left = 40;
        window.dispatchEvent(new Event("resize"));
        await settle();

        const alpha = () => layer.ctx.getImageData(250, 20, 1, 1).data[3];
        expect(alpha()).toBe(0);
        expect(engine.undo()).toBe(true);
        expect(alpha()).toBe(255);
        expect(layer.ctx.getImageData(45, 5, 1, 1).data[0]).toBe(255);
        expect(engine.redo()).toBe(true);
        expect(alpha()).toBe(0);

        const presses = [];
        engine.registerTool({
          id: "probe",
          name: "Probe",
          icon: "p",
          hint: "h",
          onDown: (_, { x, y }) => presses.push({ x, y }),
        });
        engine.setTool("probe");
        engine.container.dispatchEvent(pointerEvent("pointerdown", 300, 200));
        window.dispatchEvent(pointerEvent("pointerup", 300, 200));
        expect(presses).toEqual([{ x: 300, y: 200 }]);
        expect(engine.overlay.layers.style.translate || "").toBe("");
        expect(layer.ctx.getImageData(45, 5, 1, 1).data[0]).toBe(255);
      });
    }

    for (const [left, position] of [
      [-100, "relative"],
      [100, "static"],
    ]) {
      test(`snapshot pixels return after moving to ${left}px and back to ${position}`, async () => {
        const block = positionedBody(0, 0, 500);
        document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
        const engine = makeEngine({ captureMode: "snapshot", history: true });
        stubCapture(engine, { live: false });
        await engine.capture.capture();
        const layer = engine.content;
        const base = layer.baseImage.getContext("2d");
        base.fillStyle = "#ff0000";
        base.fillRect(10, 0, 10, 10);
        layer.restoreAll();
        expect(engine.checkpoint()).toBe(true);
        layer.punch(250, 20, 12);
        const marker = (ctx) => Array.from(ctx.getImageData(15, 5, 1, 1).data);
        block.left = left;
        window.dispatchEvent(new Event("resize"));
        await settle();
        expect(marker(layer.ctx)).not.toEqual([255, 0, 0, 255]);
        document.body.style.position = position;
        block.left = 0;
        window.dispatchEvent(new Event("resize"));
        await settle();
        expect(marker(base)).toEqual([255, 0, 0, 255]);
        expect(marker(layer.ctx)).toEqual([255, 0, 0, 255]);
        expect(engine.undo()).toBe(true);
        expect(marker(layer.ctx)).toEqual([255, 0, 0, 255]);
        expect(engine.redo()).toBe(true);
        expect(marker(layer.ctx)).toEqual([255, 0, 0, 255]);
        expect(layer.ctx.getImageData(250, 20, 1, 1).data[3]).toBe(0);
      });
    }

    /**
     * A checkpointed snapshot whose page is painted by `paint`. Returned with a
     * way to move the body and to read the colour of a point.
     */
    async function savedPage(block, paint, options) {
      document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
      const engine = makeEngine({ captureMode: "snapshot", history: true, ...options });
      stubCapture(engine, { live: false });
      const { rasterize } = engine.capture;
      engine.capture.rasterize = async (layer, geometry, ...rest) => {
        const live = await rasterize(layer, geometry, ...rest);
        const base = layer.baseImage.getContext("2d");
        base.fillStyle = "white";
        base.fillRect(0, 0, layer.width, 400);
        for (const [color, ...rect] of paint) {
          base.fillStyle = color;
          base.fillRect(...rect);
        }
        layer.restoreAll();
        return live;
      };
      await engine.capture.capture();
      expect(engine.checkpoint()).toBe(true);
      return {
        engine,
        async move(left, position = "relative") {
          block.left = left;
          document.body.style.position = position;
          window.dispatchEvent(new Event("resize"));
          await settle();
        },
        color(x, y) {
          const rgb = engine.content.ctx.getImageData(x, y, 1, 1).data.slice(0, 3).join();
          const names = { "255,0,0": "red", "0,0,255": "blue", "255,255,255": "white" };
          return names[rgb] ?? rgb;
        },
      };
    }

    /** Add an element inside `parent` with a stubbed box. */
    function addBox(parent, cssText, x, y, width, height, tag = "div") {
      const box = document.createElement(tag);
      box.style.cssText = cssText;
      stubRect(box, { x, y, width, height });
      parent.append(box);
      return box;
    }

    test("a saved snapshot goes where the body is once it stops being positioned", async () => {
      const block = positionedBody(100, 0, 500);
      const image = addBox(document.body, "", 110, 0, 60, 40, "img");
      const { engine, move, color } = await savedPage(block, [["red", 110, 0, 60, 40]], {
        harvestElements: true,
      });

      // As `position: relative; left: 100px` does when it is removed.
      await move(0, "static");
      expect([color(20, 20), color(140, 20)]).toEqual(["red", "white"]);
      expect(engine.pageElements[0]).toMatchObject({ x: 10, y: 0 });
      engine.content.punch(20, 20, 10);
      expect(engine.undo()).toBe(true);
      expect(color(20, 20)).toBe("red");

      // Neither the pixels nor the targets lose count of where they were left.
      await move(40);
      expect([color(20, 20), color(80, 20)]).toEqual(["white", "red"]);
      expect(engine.pageElements[0]).toMatchObject({ x: 50, y: 0 });
      await move(100);
      expect(color(140, 20)).toBe("red");
      expect(engine.pageElements[0]).toMatchObject({ x: 110, y: 0 });
      image.remove();
    });

    test("a page the host installed itself survives a body that moves", async () => {
      const block = positionedBody(0, 0, 500);
      const engine = makeEngine({ captureMode: "snapshot", history: true });
      stubCapture(engine, { live: false });
      expect(engine.checkpoint()).toBe(true);
      engine.content.punch(250, 20, 12);
      block.left = 100;
      window.dispatchEvent(new Event("resize"));
      await settle();
      expect(engine.content.ctx.getImageData(250, 20, 1, 1).data[3]).toBe(0);
      expect(engine.historyState.canUndo).toBe(true);
    });

    test("a menu that hangs out of a painted fixed bar stays with it", async () => {
      const block = positionedBody(0, 0, 500);
      const bar = addBox(document.body, "position:fixed;background-color:blue", 200, 0, 100, 40);
      // Ends inside the bar, so there is nothing more to keep for this one.
      addBox(bar, "background-color:blue", 210, 0, 20, 30);
      const menu = addBox(bar, "position:absolute;background-color:red", 220, 30, 60, 90);
      addBox(menu, "", 220, 60, 60, 40, "img");
      const { engine, move, color } = await savedPage(
        block,
        [
          ["blue", 200, 0, 100, 40],
          ["red", 220, 30, 60, 90],
        ],
        { harvestElements: true },
      );

      await move(100);
      const check = () => {
        expect([color(210, 20), color(250, 35), color(250, 80)]).toEqual(["blue", "red", "red"]);
        // And no second copy of either where the body went.
        expect([color(310, 20), color(350, 35), color(350, 80)]).toEqual([
          "white",
          "white",
          "white",
        ]);
      };
      check();
      expect(engine.pageElements[0]).toMatchObject({ x: 220, y: 60 });
      engine.content.punch(250, 80, 10);
      expect(engine.undo()).toBe(true);
      check();
    });

    test("what a fixed box clips does not hold the page in place", async () => {
      const block = positionedBody(0, 0, 500);
      const box = "position:fixed;background-color:blue;overflow:auto";
      const list = addBox(document.body, box, 200, 0, 100, 40);
      addBox(list, "background-color:blue", 200, 0, 100, 300);
      const { move, color } = await savedPage(block, [
        ["blue", 200, 0, 100, 40],
        ["red", 220, 100, 20, 40],
      ]);

      await move(100);
      expect([color(250, 20), color(230, 120), color(330, 120)]).toEqual(["blue", "white", "red"]);
    });

    test.each(["transform:translateZ(0)", "filter:blur(0px)", "will-change:transform"])(
      "a fixed box inside a wrapper with %s moves with the page",
      async (style) => {
        const block = positionedBody(0, 0, 500);
        const app = addBox(document.body, style, 0, 0, 500, 400);
        const box = "position:fixed;background-color:blue";
        const local = addBox(app, box, 200, 0, 100, 40);
        addBox(local, "", 200, 0, 60, 40, "img");
        const { engine, move, color } = await savedPage(block, [["blue", 200, 0, 100, 40]], {
          harvestElements: true,
        });

        await move(100);
        expect([color(220, 20), color(320, 20)]).toEqual(["white", "blue"]);
        expect(engine.pageElements[0]).toMatchObject({ x: 300, y: 0 });
      },
    );

    test("the text mask moves with the page, but not under a fixed box", async () => {
      const block = positionedBody(0, 0, 500);
      const text = addBox(document.body, "", 40, 40, 80, 40, "input");
      const bar = addBox(document.body, "position:fixed;background-color:blue", 240, 0, 80, 40);
      addBox(bar, "", 240, 0, 80, 40, "input");
      const shaded = Object.getOwnPropertyDescriptor(ContentLayer.prototype, "shaded");
      const { setTextMask } = ContentLayer.prototype;
      let mask;
      Object.defineProperty(ContentLayer.prototype, "shaded", { ...shaded, get: () => true });
      ContentLayer.prototype.setTextMask = (canvas) => {
        mask = canvas;
      };
      try {
        const { move } = await savedPage(block, [], { textMask: true });
        // A quarter of the page's size.
        const masked = (...points) =>
          points.map(([x, y]) => mask.getContext("2d").getImageData(x / 4, y / 4, 1, 1).data[3]);
        const points = [
          [60, 60],
          [180, 60],
          [280, 20],
          [380, 20],
        ];
        expect(masked(...points)).toEqual([255, 0, 255, 0]);
        await move(100);
        expect(masked(...points)).toEqual([0, 255, 255, 0]);
        await move(-200);
        expect(masked(...points)).toEqual([0, 0, 255, 0]);
        // From the whole mask, not from what the last move left of it.
        await move(0, "static");
        expect(masked(...points)).toEqual([255, 0, 255, 0]);
      } finally {
        Object.defineProperty(ContentLayer.prototype, "shaded", shaded);
        ContentLayer.prototype.setTextMask = setTextMask;
        text.remove();
      }
    });

    test("a static body that becomes positioned gets the overlay moved without a resize", async () => {
      positionedBody(112, 8);
      document.body.style.position = "static";
      const engine = makeEngine();
      expect(engine.container.style.width).toBe("100%");

      document.body.style.position = "relative";
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
    });

    test("a body that cannot be placed does not hold off the new copy", async () => {
      positionedBody(112, 8);
      const { style } = document.body;
      for (const css of ["position:static", "position:sticky", "position:relative;zoom:2"]) {
        style.cssText = css;
        const engine = makeEngine();
        let placements = 0;
        engine.onWindowResize = () => {
          placements++;
        };
        document.body.className = css;
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect([css, placements]).toEqual([css, 0]);
        engine.dispose();
      }
      document.body.removeAttribute("class");
    });

    test("live undo keeps the refreshed page at the new body position", async () => {
      const block = positionedBody(0, 0, 500);
      document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
      const engine = makeEngine({ captureMode: "live", liveRefreshMs: 0, history: true });
      stubCapture(engine, { live: true });
      await engine.capture.capture();
      const layer = engine.content;
      const repaint = () => {
        const page = makeCanvas(layer.width, layer.height, "#3d6fb5");
        const ctx = page.getContext("2d");
        ctx.fillStyle = "#ff0000";
        ctx.fillRect(block.left, 0, 10, 10);
        return page;
      };
      engine.capture.liveSource.repaint = repaint;
      layer.refreshBase(repaint());
      layer.punch(250, 20, 12);
      expect(engine.checkpoint()).toBe(true);
      layer.punch(300, 20, 12);
      block.left = 100;
      window.dispatchEvent(new Event("resize"));
      await settle();
      const pixel = (x, y) => layer.ctx.getImageData(x, y, 1, 1).data;
      expect(pixel(105, 5)[0]).toBe(255);
      expect(engine.undo()).toBe(true);
      expect(pixel(105, 5)[0]).toBe(255);
      expect(pixel(5, 5)[0]).toBe(61);
      expect(pixel(250, 20)[3]).toBe(0);
      expect(pixel(300, 20)[3]).toBe(255);
      expect(engine.redo()).toBe(true);
      expect(pixel(105, 5)[0]).toBe(255);
      expect(pixel(300, 20)[3]).toBe(0);
    });

    test("a hidden live body catches up on return without timed refreshes", async () => {
      const block = positionedBody(0, 0, 500);
      document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
      const engine = makeEngine({ captureMode: "live", liveRefreshMs: 0 });
      const { repaints } = stubCapture(engine, { live: true });
      await engine.capture.capture();
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      try {
        block.left = 100;
        window.dispatchEvent(new Event("resize"));
        await settle();
        expect(repaints).toEqual([]);
      } finally {
        Reflect.deleteProperty(document, "hidden");
      }
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
      expect(repaints).toEqual([2000]);
    });

    test("a live refresh superseded while hidden retries at the latest position", async () => {
      const block = positionedBody(0, 0, 500);
      document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
      const engine = makeEngine({ captureMode: "live", liveRefreshMs: 0 });
      stubCapture(engine, { live: true });
      await engine.capture.capture();
      const positions = [];
      const frames = Promise.withResolvers();
      engine.capture.liveSource.repaint = () => null;
      engine.capture.liveSource.capture = async (_, width, height, _dpr, { bodyAt }) => {
        positions.push(bodyAt.x);
        await frames.promise;
        return makeCanvas(width, height, bodyAt.x === 200 ? "#ff0000" : "#000000");
      };
      block.left = 100;
      window.dispatchEvent(new Event("resize"));
      await settle();
      expect(positions).toEqual([100]);
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      try {
        block.left = 200;
        window.dispatchEvent(new Event("resize"));
        await settle();
      } finally {
        Reflect.deleteProperty(document, "hidden");
      }
      document.dispatchEvent(new Event("visibilitychange"));
      frames.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(positions).toEqual([100, 200]);
      expect(engine.content.ctx.getImageData(205, 5, 1, 1).data[0]).toBe(255);
    });

    test("moving a live body refreshes offscreen rows and keeps damage", async () => {
      const block = positionedBody(0, 0, 500);
      document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
      const engine = makeEngine({ captureMode: "live", liveRefreshMs: 0 });
      stubCapture(engine, { live: true });
      await engine.capture.capture();
      const layer = engine.content;
      layer.punch(250, 20, 12);
      engine.capture.liveSource.repaint = () => makeCanvas(layer.width, layer.height, "#ff0000");
      block.left = 100;
      window.dispatchEvent(new Event("resize"));
      await settle();

      expect(layer.ctx.getImageData(250, 20, 1, 1).data[3]).toBe(0);
      expect(layer.ctx.getImageData(250, 1900, 1, 1).data[0]).toBe(255);
    });

    test("a negative body margin adds no horizontal scrollbar", () => {
      positionedBody(-20, 0, 1020);
      setViewport(1000, 768);
      expect(place(makeEngine())).toEqual({ x: 0, y: 0, width: 1000 });
    });

    test("opening while the body is sticky leaves no offset after scrolling back", () => {
      const body = positionedBody(0, 500, 1024);
      document.body.style.position = "sticky";
      window.scrollY = 500;
      const engine = makeEngine();
      body.top = window.scrollY = 0;
      window.dispatchEvent(new Event("scroll"));
      expect(place(engine).y).toBe(0);
    });

    test("a body wider than the window keeps its full overlay width", () => {
      positionedBody(0, 0, 1200);
      setViewport(1000, 768, 2000);
      const engine = makeEngine();

      expect(place(engine).width).toBe(1200);
      setViewport(1400, 768, 2000);
      window.dispatchEvent(new Event("resize"));
      expect(place(engine).width).toBe(1400);
      setViewport(1000, 768, 2000);
      window.dispatchEvent(new Event("resize"));
      expect(place(engine).width).toBe(1200);
    });

    test("page changes do not hold off the new copy once the overlay is in place", () => {
      const block = positionedBody(0, 0, 1200);
      setViewport(1000, 768, 2000);
      const engine = makeEngine();
      let placements = 0;
      const { onWindowResize } = engine;
      engine.onWindowResize = () => {
        placements++;
        onWindowResize();
      };
      // Wider than the window, as the body is.
      flushIntersectionObservers();
      flushIntersectionObservers();
      expect(placements).toBe(0);

      // Moved by a transform that adds no scroll area, and left there.
      document.body.style.transform = "translateX(-50px)";
      block.left = -50;
      flushIntersectionObservers();
      flushIntersectionObservers();
      flushIntersectionObservers();
      expect(placements).toBe(1);
    });

    test("with a tool selected, only the overlay's own area takes the pointer", () => {
      positionedBody(0, 0, 500);
      const engine = makeEngine();
      engine.registerTool(hammer);
      engine.setTool("hammer");
      expect(engine.container.style.pointerEvents).toBe("auto");
      // The container doesn't clip a fixed box, and it would inherit "auto".
      const fixed = [...engine.container.children].filter(
        ({ style }) => style.position === "fixed",
      );
      expect(fixed.map(({ style }) => style.pointerEvents)).toEqual(["none"]);
    });

    test("the page's own styles cannot paint the boxes that only watch the layout", () => {
      positionedBody(0, 0, 500);
      const { container } = makeEngine();
      const layers = container.firstElementChild;
      const helpers = [container.previousElementSibling, ...container.children].filter(
        (element) => element !== layers,
      );
      expect(helpers).toHaveLength(2);
      for (const { style } of helpers) {
        expect([style.all, style.visibility]).toEqual(["initial", "hidden"]);
      }
    });

    test("opening on a scrolled page puts it in the same place", () => {
      positionedBody(112, 8);
      window.scrollX = 40;
      window.scrollY = 700;

      const engine = makeEngine();

      expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
      expect(engine.container.style.top).toBe("-8px");
    });

    test("it stays there through repeated resizes", () => {
      const body = positionedBody(112, 8);
      const engine = makeEngine();

      for (const width of [1024, 900, 900, 1024]) {
        setViewport(width, 768, 2000);
        body.left = (width - body.width) / 2;
        window.dispatchEvent(new Event("resize"));
        expect(place(engine)).toEqual({ x: 0, y: 0, width });
      }
    });

    test("it follows a body that moves while the document keeps its size", () => {
      const body = positionedBody(112, 8);
      const engine = makeEngine();

      body.left = 40;
      body.top = 60;
      flushResizeObservers();

      expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
    });

    test("a tool works at the document point under the pointer", () => {
      positionedBody(112, 8);
      // Browsers count this from the body, whose own offset they report as 0.
      Object.defineProperty(HTMLElement.prototype, "offsetLeft", {
        configurable: true,
        get() {
          return Number.parseFloat(this.style.left) || 0;
        },
      });
      const engine = makeEngine();
      const downs = [];
      engine.registerTool({
        id: "probe",
        name: "Probe",
        icon: "p",
        hint: "h",
        onDown: (_engine, { x, y }) => downs.push({ x, y }),
      });
      engine.setTool("probe");
      const strike = () => engine.container.dispatchEvent(pointerEvent("pointerdown", 300, 200));

      strike();
      window.dispatchEvent(pointerEvent("pointerup", 300, 200));
      window.scrollY = 500;
      window.dispatchEvent(new Event("scroll"));
      strike();

      expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
      expect(downs).toEqual([
        { x: 300, y: 200 },
        { x: 300, y: 700 },
      ]);
    });

    // A window can be 1000 screen pixels wide at 150%: `clientWidth` says 667,
    // and an overlay that wide would add a horizontal scrollbar.
    test("it is exactly as wide as a window that ends between two pixels", () => {
      positionedBody(8, 8, 650.6875);
      setViewport(667, 768, 2000);
      stubRect(document.documentElement, { x: 0, y: 0, width: 666.6875, height: 2000 });

      expect(place(makeEngine()).width).toBe(666.6875);
    });

    test("a page that narrows <html> itself does not narrow the overlay", () => {
      positionedBody(112, 8);
      stubRect(document.documentElement, { x: 112, y: 0, width: 800, height: 2000 });

      expect(place(makeEngine()).width).toBe(1024);
    });

    test("the overlay's old width leaves no scrollbar in a narrower window", () => {
      const body = positionedBody(112, 8);
      setViewport(1024, 768);
      const engine = makeEngine();

      // A box wider than the window costs it a horizontal scrollbar's height.
      setViewport(600, 768);
      Object.assign(body, { left: 0, width: 600 });
      for (const side of ["scrollHeight", "clientHeight"]) {
        Object.defineProperty(document.documentElement, side, {
          configurable: true,
          get: () => (place(engine).width > 600 ? 753 : 768),
        });
      }
      window.dispatchEvent(new Event("resize"));

      expect(place(engine).width).toBe(600);
      expect(engine.container.style.height).toBe("768px");
    });

    test("a transformed body, positioned or not, is left alone", () => {
      const body = positionedBody(0, 40);
      const { style } = document.body;
      for (const position of ["static", "relative"]) {
        for (const [property, value] of [
          ["transform", "translateY(40px)"],
          ["translate", "0 40px"],
          ["rotate", "180deg"],
          ["scale", "0.8"],
        ]) {
          body.top = 40;
          style.position = position;
          style.setProperty(property, value);
          const engine = makeEngine();
          // The end of an entrance animation sends no resize.
          style.removeProperty(property);
          body.top = 0;

          const { top, left, width } = engine.container.style;
          expect([property, top, left, width]).toEqual([property, "0px", "0px", "100%"]);
          engine.dispose();
        }
      }
    });

    /**
     * Give an element one animation, as `getAnimations` reports it. Returns what
     * ends it the way a browser does: nothing but its own promise says so.
     */
    function animate(element, playState, ...keyframes) {
      const { promise: finished, resolve, reject } = Promise.withResolvers();
      const effect = {
        getKeyframes: () =>
          keyframes.map((frame, offset) => ({
            offset,
            computedOffset: offset,
            easing: "ease",
            composite: "auto",
            ...frame,
          })),
      };
      element.getAnimations = () => [{ playState, effect, finished }];
      return async (cancelled = false) => {
        Reflect.deleteProperty(element, "getAnimations");
        if (cancelled) reject(new DOMException("cancelled", "AbortError"));
        else resolve();
        await new Promise((done) => setTimeout(done, 20));
      };
    }

    /** A page centred at 112px with its picture taken, and where the body was in each. */
    async function capturedPage(options) {
      const block = positionedBody(112, 0);
      document.body.getBoundingClientRect = () => ({ ...block, height: 2000 });
      const engine = makeEngine({ captureMode: "snapshot", ...options });
      const { captures } = stubCapture(engine, { live: false });
      return { block, engine, captures };
    }

    for (const cancelled of [false, true]) {
      test(`the overlay is placed again once a motion is ${cancelled ? "cancelled" : "over"}`, async () => {
        const { block, engine, captures } = await capturedPage();
        await engine.capture.capture();
        const taken = captures.length;
        try {
          const end = animate(document.body, "running", { left: "0px" }, { left: "250px" });
          document.body.className = "menu";
          block.left = 225;
          await settle();
          // The good picture is not swapped for one of the page halfway there.
          expect(captures).toHaveLength(taken);
          expect(engine.captureStatus).toBe("snapshot");

          block.left = 362;
          await end(cancelled);
          expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
          await settle();
          expect(captures).toHaveLength(taken + 1);
          expect(engine.capture.capturedBodyAt).toEqual({ x: 362, y: 0 });
        } finally {
          Reflect.deleteProperty(document.body, "getAnimations");
          document.body.removeAttribute("class");
        }
      });
    }

    test("a motion that brings the body back leaves the picture as it was", async () => {
      const { block, engine, captures } = await capturedPage();
      await engine.capture.capture();
      const taken = captures.length;
      try {
        const end = animate(document.body, "running", { translate: "0px" }, { translate: "9px" });
        flushIntersectionObservers();
        block.left = 116;
        await settle();
        block.left = 112;
        await end();
        await settle();
        expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
        expect(captures).toHaveLength(taken);
      } finally {
        Reflect.deleteProperty(document.body, "getAnimations");
      }
    });

    test("a second motion that takes over from the first is waited for too", async () => {
      const { block, engine } = await capturedPage();
      await engine.capture.capture();
      try {
        const open = animate(document.body, "running", { left: "0px" }, { left: "250px" });
        flushIntersectionObservers();
        const ended = open(true);
        const close = animate(document.body, "running", { left: "90px" }, { left: "0px" });
        block.left = 200;
        await ended;
        expect(engine.container.style.width).toBe("100%");
        block.left = 112;
        await close();
        expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
      } finally {
        Reflect.deleteProperty(document.body, "getAnimations");
      }
    });

    test("a motion that starts during the first capture does not repeat it", async () => {
      const { block, engine, captures } = await capturedPage();
      const { rasterize } = engine.capture;
      let end;
      engine.capture.rasterize = (...args) => {
        if (!end) {
          end = animate(document.body, "running", { left: "0px" }, { left: "250px" });
          block.left = 225;
          flushIntersectionObservers();
        }
        return rasterize(...args);
      };
      try {
        await engine.capture.capture();
        expect(captures).toHaveLength(1);
        block.left = 362;
        await end();
        await settle();
        expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
        expect(engine.capture.capturedBodyAt).toEqual({ x: 362, y: 0 });
      } finally {
        Reflect.deleteProperty(document.body, "getAnimations");
      }
    });

    test("damage made before a motion is kept, and the page follows the body", async () => {
      const { block, engine, captures } = await capturedPage({ history: true });
      await engine.capture.capture();
      const taken = captures.length;
      expect(engine.checkpoint()).toBe(true);
      try {
        const end = animate(document.body, "running", { left: "0px" }, { left: "50px" });
        flushIntersectionObservers();
        await settle();
        block.left = 162;
        await end();
        await settle();
        expect(engine.overlay.originX).toBe(50);
        expect(captures).toHaveLength(taken);
        expect(engine.historyState.canUndo).toBe(true);
      } finally {
        Reflect.deleteProperty(document.body, "getAnimations");
      }
    });

    test("opening during an entrance animation places the overlay at its end", async () => {
      const body = positionedBody(112, 300);
      try {
        const end = animate(document.body, "running", { bottom: "-300px" }, { bottom: "0px" });
        const engine = makeEngine();
        expect(engine.container.style.width).toBe("100%");
        body.top = 0;
        await end();
        expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
      } finally {
        Reflect.deleteProperty(document.body, "getAnimations");
      }
    });

    test("a body that an animation is moving is left alone", () => {
      const { body, documentElement: html } = document;
      const layout = positionedBody(0, 300);
      try {
        for (const [element, from, to] of [
          [body, { bottom: "-300px", opacity: "0" }, { bottom: "0px", opacity: "1" }],
          [body, { marginTop: "300px" }, { marginTop: "0px" }],
          [html, { transform: "translateY(300px)" }, { transform: "none" }],
        ]) {
          layout.top = 300;
          animate(element, "running", from, to);
          const engine = makeEngine();
          layout.top = 295;
          flushResizeObservers();
          // Its end sends no resize.
          Reflect.deleteProperty(element, "getAnimations");
          layout.top = 0;

          const { top, left, width } = engine.container.style;
          expect([top, left, width]).toEqual(["0px", "0px", "100%"]);
          engine.dispose();
        }
      } finally {
        for (const element of [html, body]) Reflect.deleteProperty(element, "getAnimations");
      }
    });

    test("a body that only fades, or has finished moving, still gets the overlay moved", () => {
      const { body } = document;
      positionedBody(112, 8);
      try {
        for (const [playState, from, to] of [
          ["running", { opacity: "0" }, { opacity: "1" }],
          ["running", { backgroundColor: "red" }, { backgroundColor: "blue" }],
          ["running", { backgroundPositionX: "0%" }, { backgroundPositionX: "100%" }],
          ["finished", { bottom: "-300px" }, { bottom: "0px" }],
        ]) {
          animate(body, playState, from, to);
          const engine = makeEngine();
          expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
          engine.dispose();
        }
      } finally {
        Reflect.deleteProperty(body, "getAnimations");
      }
    });

    // The window scrolls by <html>'s overflow, so the body keeps its own and
    // scrolls itself: anything wider than it would give it a scrollbar.
    test("a body that scrolls itself gets no scrollbar from the overlay", () => {
      const { style: html } = document.documentElement;
      try {
        // 15px of the window go to the body's own scrollbar.
        positionedBody(0, 0, 1009);
        html.overflow = "hidden";
        document.body.style.overflow = "auto";
        const engine = makeEngine();
        expect(place(engine).width).toBe(1009);
        window.dispatchEvent(new Event("resize"));
        const { top, left, width } = engine.container.style;
        expect([top, left, width]).toEqual(["0px", "0px", "100%"]);
      } finally {
        html.removeProperty("overflow");
      }
    });

    test("a margin change alone keeps the overlay at the document origin", async () => {
      const block = positionedBody(0, 0, 500);
      const engine = makeEngine();
      for (const left of [100, 0]) {
        block.left = left;
        document.body.style.marginLeft = `${left}px`;
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
      }
    });

    test("focus can make the body scroll without a mutation or resize", () => {
      positionedBody(0, 0, 500);
      const input = document.createElement("input");
      document.body.append(input);
      const html = document.documentElement.style;
      const computed = globalThis.getComputedStyle;
      try {
        html.overflow = "hidden";
        globalThis.getComputedStyle = (node) => {
          const style = computed(node);
          if (node !== document.body) return style;
          return new Proxy(style, {
            get: (target, key) =>
              key === "overflow"
                ? document.activeElement === input
                  ? "auto"
                  : "visible"
                : target[key],
          });
        };
        const engine = makeEngine();
        expect(place(engine).width).toBe(1024);
        input.focus();
        expect(place(engine).width).toBe(500);
        input.blur();
        expect(place(engine).width).toBe(1024);
      } finally {
        globalThis.getComputedStyle = computed;
        html.removeProperty("overflow");
      }
    });

    test("a paused positioned overlay schedules no more frames", async () => {
      positionedBody(0, 0, 500);
      const engine = makeEngine();
      engine.pause();
      const frame = globalThis.requestAnimationFrame;
      let scheduled = 0;
      try {
        globalThis.requestAnimationFrame = (callback) => {
          scheduled++;
          return frame(callback);
        };
        await new Promise((resolve) => frame(resolve));
        expect(scheduled).toBe(0);
      } finally {
        globalThis.requestAnimationFrame = frame;
      }
    });

    test("a silent checkbox transform cannot widen the document", async () => {
      const block = positionedBody(0, 0, 500);
      const input = document.createElement("input");
      input.type = "checkbox";
      document.body.append(input);
      const computed = globalThis.getComputedStyle;
      const frame = async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        flushIntersectionObservers();
      };
      try {
        globalThis.getComputedStyle = (node) => {
          const style = computed(node);
          if (node !== document.body) return style;
          return new Proxy(style, {
            get: (target, key) =>
              key === "transform" && input.checked ? "translateX(100px)" : target[key],
          });
        };
        const engine = makeEngine();
        await frame();
        block.left = 100;
        input.checked = true;
        await frame();
        expect(place(engine)).toEqual({ x: 100, y: 0, width: 500 });
        block.left = 0;
        input.checked = false;
        await frame();
        expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
        engine.dispose();
        input.checked = true;
        expect(input.checked).toBe(true);
      } finally {
        globalThis.getComputedStyle = computed;
      }
    });

    test.each(["html", "body"])(
      "a silent checkbox change on %s overflow can start and stop body scrolling",
      async (element) => {
        positionedBody(0, 0, 500);
        const input = document.createElement("input");
        input.type = "checkbox";
        document.body.append(input);
        const html = document.documentElement.style;
        const computed = globalThis.getComputedStyle;
        const frame = async () => {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          flushIntersectionObservers();
        };
        try {
          const root = element === "html";
          if (root) document.body.style.overflow = "auto";
          else html.overflow = "hidden";
          globalThis.getComputedStyle = (node) => {
            const style = computed(node);
            if (node !== (root ? document.documentElement : document.body)) return style;
            const overflow = root ? "hidden" : "auto";
            return new Proxy(style, {
              get: (target, key) =>
                key === "overflow" ? (input.checked ? overflow : "visible") : target[key],
            });
          };
          const engine = makeEngine();
          await frame();
          expect(place(engine).width).toBe(1024);
          input.checked = true;
          await frame();
          expect(place(engine).width).toBe(500);
          input.checked = false;
          await frame();
          expect(place(engine).width).toBe(1024);
        } finally {
          globalThis.getComputedStyle = computed;
          document.body.style.removeProperty("overflow");
          html.removeProperty("overflow");
        }
      },
    );

    test("form.reset() can make the body scroll without an event", () => {
      positionedBody(0, 0, 500);
      const form = document.createElement("form");
      form.innerHTML = '<input type="checkbox" checked>';
      document.body.append(form);
      const input = form.firstElementChild;
      input.checked = false;
      const html = document.documentElement.style;
      const computed = globalThis.getComputedStyle;
      try {
        html.overflow = "hidden";
        globalThis.getComputedStyle = (node) => {
          const style = computed(node);
          if (node !== document.body) return style;
          return new Proxy(style, {
            get: (target, key) =>
              key === "overflow" ? (input.checked ? "auto" : "visible") : target[key],
          });
        };
        const engine = makeEngine();
        expect(place(engine).width).toBe(1024);
        form.reset();
        expect(input.checked).toBe(true);
        flushIntersectionObservers();
        expect(place(engine).width).toBe(500);
        input.checked = false;
        flushIntersectionObservers();
        expect(place(engine).width).toBe(1024);
      } finally {
        globalThis.getComputedStyle = computed;
        html.removeProperty("overflow");
      }
    });

    test("the page's own inputs and elements are left alone", () => {
      const html = document.documentElement.style;
      const { style } = document.body;
      positionedBody(0, 0, 500);
      document.body.innerHTML = '<input type="checkbox"><input type="radio">';
      const inputs = [...document.body.children];
      const own = () =>
        inputs.map((input) => [Object.hasOwn(input, "checked"), Object.keys(input)]);
      const before = own();
      try {
        for (const page of ["placed", "scrolling", "transformed"]) {
          html.overflow = page === "scrolling" ? "hidden" : "";
          style.overflow = page === "scrolling" ? "auto" : "";
          style.transform = page === "transformed" ? "translateX(10px)" : "";
          const engine = makeEngine();
          expect(own()).toEqual(before);
          // Pages the new placement skips get nothing but the overlay itself.
          if (page !== "placed") {
            expect([...document.body.children]).toEqual([...inputs, engine.container]);
          }
          engine.dispose();
          expect([...document.body.children]).toEqual(inputs);
        }
      } finally {
        html.removeProperty("overflow");
        style.removeProperty("overflow");
        style.removeProperty("transform");
      }
    });

    test("a descendant class can make the body scroll without a resize", async () => {
      positionedBody(0, 0, 500);
      const child = document.createElement("div");
      document.body.append(child);
      const html = document.documentElement.style;
      const computed = globalThis.getComputedStyle;
      try {
        html.overflow = "hidden";
        globalThis.getComputedStyle = (node) => {
          const style = computed(node);
          if (node !== document.body) return style;
          return new Proxy(style, {
            get: (target, key) =>
              key === "overflow" ? (child.className ? "auto" : "visible") : target[key],
          });
        };
        const engine = makeEngine();
        await settle();
        expect(place(engine).width).toBe(1024);
        child.className = "scroll";
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(place(engine).width).toBe(500);
        child.className = "";
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(place(engine).width).toBe(1024);
      } finally {
        globalThis.getComputedStyle = computed;
        html.removeProperty("overflow");
      }
    });

    test("a details toggle can give the body its own scrollbar without resizing", () => {
      positionedBody(0, 0, 500);
      const details = document.createElement("details");
      document.body.append(details);
      const html = document.documentElement.style;
      try {
        html.overflow = "hidden";
        document.body.style.overflow = "visible";
        const engine = makeEngine();
        expect(place(engine).width).toBe(1024);
        // Simulate body:has(details[open]) before any attribute observers run.
        document.body.style.overflow = "auto";
        details.dispatchEvent(new Event("toggle"));
        expect(place(engine).width).toBe(500);
        document.body.style.overflow = "visible";
        details.dispatchEvent(new Event("toggle"));
        expect(place(engine).width).toBe(1024);
      } finally {
        html.removeProperty("overflow");
      }
    });

    test("overflow changes without a resize restore the body width and back", async () => {
      const { style } = document.documentElement;
      positionedBody(262, 0, 500);
      try {
        style.overflow = "hidden";
        document.body.style.overflow = "visible";
        const engine = makeEngine();
        expect(place(engine).width).toBe(1024);
        document.body.style.overflow = "auto";
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(place(engine)).toEqual({ x: 262, y: 0, width: 500 });
        style.overflow = "visible";
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
      } finally {
        style.removeProperty("overflow");
      }
    });

    test("the overlay fits the body when scrolling switches to it and back", () => {
      const { style } = document.documentElement;
      positionedBody(262, 0, 500);
      const engine = makeEngine();
      try {
        style.overflow = "hidden";
        document.body.style.overflow = "auto";
        window.dispatchEvent(new Event("resize"));
        expect(place(engine)).toEqual({ x: 262, y: 0, width: 500 });

        style.removeProperty("overflow");
        window.dispatchEvent(new Event("resize"));
        expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
      } finally {
        style.removeProperty("overflow");
      }
    });

    // Containment on either of them keeps the body's overflow from the window.
    test("nor does one that scrolls itself because of containment", () => {
      const { body, documentElement: html } = document;
      try {
        for (const { style } of [html, body]) {
          for (const [property, value] of [
            ["contain", "content"],
            ["container-type", "inline-size"],
          ]) {
            positionedBody(0, 0, 1009);
            style.setProperty(property, value);
            body.style.overflow = "auto";
            const scrolling = makeEngine();
            const { top, left, width } = scrolling.container.style;
            expect([property, top, left, width]).toEqual([property, "0px", "0px", "100%"]);
            scrolling.dispose();

            // Without an overflow it is a body like any other.
            body.style.removeProperty("overflow");
            const engine = makeEngine();
            expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
            engine.dispose();
            style.removeProperty(property);
          }
        }
      } finally {
        html.removeAttribute("style");
      }
    });

    test("overflow on <html> or the body alone scrolls the window, not the body", () => {
      const body = document.body.style;
      const { style: html } = document.documentElement;
      try {
        for (const style of [html, body]) {
          positionedBody(112, 8);
          style.overflow = "hidden auto";
          const engine = makeEngine();
          expect(place(engine)).toEqual({ x: 0, y: 0, width: 1024 });
          engine.dispose();
          style.removeProperty("overflow");
        }
      } finally {
        html.removeProperty("overflow");
      }
    });

    test("a body that stops being positioned gets the overlay back as it was", () => {
      positionedBody(112, 8);
      const engine = makeEngine();

      document.body.style.position = "static";
      flushResizeObservers();

      const { top, left, width } = engine.container.style;
      expect([top, left, width]).toEqual(["0px", "0px", "100%"]);
    });

    test("a target that is positioned itself keeps the overlay to itself", () => {
      const target = document.createElement("div");
      document.body.append(target);
      positionedBody(112, 8);
      Object.defineProperty(HTMLElement.prototype, "offsetParent", {
        configurable: true,
        get() {
          return this.parentElement === target ? target : null;
        },
      });

      const { top, left, width } = makeEngine({ target }).container.style;

      expect([top, left, width]).toEqual(["0px", "0px", "100%"]);
    });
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

  test("soundchange reports the new setting synchronously and only on changes", () => {
    const engine = makeEngine();
    const seen = [];
    const off = engine.on("soundchange", () => seen.push(engine.sound.enabled));

    engine.setSound(false);
    engine.setSound(true);
    expect(seen).toEqual([true]);
    engine.setSound(true);
    engine.setSound(false);
    expect(seen).toEqual([true, false]);
    off();
    engine.setSound(true);
    expect(seen).toEqual([true, false]);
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
