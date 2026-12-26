import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { LiveContentSource, mutationTouchesCapture } from "../src/live.ts";
import "./support/dom.mjs";

/**
 * The live rasterizer itself is browser-only — `drawElementImage` exists in
 * Chrome behind a flag — so what is pinned here is the staleness bookkeeping
 * around it: a repaint redraws a *clone*, and the mirror must stop claiming it
 * can repaint the moment the real page changes in a way only a re-clone can
 * show. The software context below forwards draw calls to a test double.
 */

const rejectIgnored = (el) => !el.hasAttribute("data-test-ignore");

function makePage() {
  const root = document.body;
  const content = document.createElement("main");
  content.textContent = "hello";
  const toolbar = document.createElement("div");
  toolbar.setAttribute("data-test-ignore", "");
  toolbar.textContent = "0 fps";
  root.append(content, toolbar);
  return { root, content, toolbar };
}

/** MutationObserver callbacks are delivered async; let them land. */
function flush() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

describe("mutationTouchesCapture", () => {
  afterEach(() => document.body.replaceChildren());

  test("a change in kept content touches the capture", () => {
    const { root, content } = makePage();
    expect(mutationTouchesCapture(root, rejectIgnored, { target: content })).toBe(true);
  });

  test("a text-node target walks up to its owning element", () => {
    const { root, content } = makePage();
    expect(mutationTouchesCapture(root, rejectIgnored, { target: content.firstChild })).toBe(true);
  });

  test("a change inside a filtered-out element does not", () => {
    const { root, toolbar } = makePage();
    expect(mutationTouchesCapture(root, rejectIgnored, { target: toolbar })).toBe(false);
    expect(mutationTouchesCapture(root, rejectIgnored, { target: toolbar.firstChild })).toBe(false);
  });

  test("a change on the root itself counts", () => {
    const { root } = makePage();
    expect(mutationTouchesCapture(root, rejectIgnored, { target: root })).toBe(true);
  });

  test("a detached node does not", () => {
    const { root } = makePage();
    const orphan = document.createElement("div");
    expect(mutationTouchesCapture(root, rejectIgnored, { target: orphan })).toBe(false);
  });
});

describe("LiveContentSource staleness", () => {
  // Fake the two Chrome-only feature-detection points so `capture()` runs.
  // happy-dom registers no CanvasRenderingContext2D global, so supply one.
  let madeCtxClass = false;
  let getContext;
  beforeAll(() => {
    if (typeof globalThis.CanvasRenderingContext2D === "undefined") {
      globalThis.CanvasRenderingContext2D = class CanvasRenderingContext2D {};
      madeCtxClass = true;
    }
    globalThis.CanvasRenderingContext2D.prototype.drawElementImage = () => {};
    getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (...args) {
      const ctx = getContext.apply(this, args);
      if (ctx)
        ctx.drawElementImage = (...params) =>
          CanvasRenderingContext2D.prototype.drawElementImage(...params);
      return ctx;
    };
    HTMLCanvasElement.prototype.requestPaint = () => {};
    if (!("onpaint" in HTMLCanvasElement.prototype)) HTMLCanvasElement.prototype.onpaint = null;
  });

  afterAll(() => {
    HTMLCanvasElement.prototype.getContext = getContext;
    delete globalThis.CanvasRenderingContext2D.prototype.drawElementImage;
    if (madeCtxClass) delete globalThis.CanvasRenderingContext2D;
    delete HTMLCanvasElement.prototype.requestPaint;
    delete HTMLCanvasElement.prototype.onpaint;
  });

  const sources = [];
  afterEach(() => {
    for (const source of sources) source.dispose();
    sources.length = 0;
    document.body.replaceChildren();
  });

  async function capturedPage() {
    const page = makePage();
    const source = new LiveContentSource();
    sources.push(source);
    await source.capture(page.root, 400, 600, 1, {
      source: { x: 0, y: 0, width: 400, height: 600 },
      filter: rejectIgnored,
    });
    await flush();
    return { ...page, source };
  }

  function animation(target, currentTime, pseudoElement = null) {
    const effect = new KeyframeEffect(target, []);
    effect.pseudoElement = pseudoElement;
    return { effect, currentTime };
  }

  async function captureWithAnimations(getAnimations) {
    const original = Element.prototype.getAnimations;
    Element.prototype.getAnimations = getAnimations;
    try {
      await capturedPage();
    } finally {
      Element.prototype.getAnimations = original;
    }
  }

  test("one mirror scan pairs clocks by element and index, leaving pseudo-elements alone", async () => {
    const reads = [];
    let mirror;
    await captureWithAnimations(function (options) {
      reads.push(options);
      const child = this.firstElementChild;
      if (this === document.body) {
        return [
          animation(this, 10),
          animation(child, 20),
          animation(child, 30),
          animation(child, 40, "::after"),
          animation(child, 50), // script animation with no twin
        ];
      }
      mirror = [
        animation(this, 0),
        animation(child, 0),
        animation(child, 0),
        animation(child, 0, "::after"),
      ];
      return mirror;
    });
    expect(reads).toEqual([{ subtree: true }, { subtree: true }]);
    expect(mirror.map((a) => a.currentTime)).toEqual([10, 20, 30, 0]);
  });

  test("an unanimated page skips the mirror scan", async () => {
    let reads = 0;
    await captureWithAnimations(() => {
      reads++;
      return [];
    });
    expect(reads).toBe(1);
  });

  test("an ambiguous mirror scan falls back to per-element clocks", async () => {
    const twins = [];
    await captureWithAnimations(function (options) {
      if (this === document.body)
        return [animation(this, 10), animation(this.firstElementChild, 20)];
      if (options?.subtree) return [animation(this, 0), { effect: null }];
      const twin = animation(this, 0);
      twins.push(twin);
      return [twin];
    });
    expect(twins.map((a) => a.currentTime)).toEqual([10, 20]);
  });

  test("unavailable paint records reject instead of returning a blank canvas", async () => {
    const proto = CanvasRenderingContext2D.prototype;
    const draw = proto.drawElementImage;
    proto.drawElementImage = () => {
      throw new Error("no record");
    };
    try {
      await expect(capturedPage()).rejects.toThrow("Could not draw live capture");
    } finally {
      proto.drawElementImage = draw;
    }
  });

  test("the mirror is inert and hidden from assistive technology", async () => {
    await capturedPage();
    const host = document.querySelector('canvas[content="drawable"]');
    expect(host?.hasAttribute("inert")).toBe(true);
    expect(host?.getAttribute("aria-hidden")).toBe("true");
    expect(document.body.hasAttribute("inert")).toBe(false);
  });

  test("a fresh capture can repaint", async () => {
    const { source } = await capturedPage();
    expect(document.querySelector('canvas[content="drawable"] > [drawable]')).not.toBeNull();
    expect(source.canRepaint).toBe(true);
  });

  test("browser paints between refreshes do not redraw the mirror", async () => {
    const draw = spyOn(CanvasRenderingContext2D.prototype, "drawElementImage");
    try {
      const { source } = await capturedPage();
      const host = document.querySelector('canvas[content="drawable"]');
      const clone = host.firstElementChild;
      // Simulate Chrome reporting an animation frame, then the paint requested by repaint().
      host.onpaint?.();
      expect(draw).toHaveBeenCalledTimes(1);
      expect(source.repaint()).toBe(host);
      host.onpaint?.();
      expect(draw).toHaveBeenCalledTimes(2);
      expect(host.firstElementChild).toBe(clone);
    } finally {
      draw.mockRestore();
    }
  });

  test("a lost paint record disables reuse until the next capture", async () => {
    const { source } = await capturedPage();
    const draw = spyOn(CanvasRenderingContext2D.prototype, "drawElementImage");
    try {
      draw.mockImplementationOnce(() => {
        throw new Error("no record");
      });
      expect(source.repaint()).toBeNull();
      expect(source.canRepaint).toBe(false);
      expect(source.repaint()).toBeNull();
      expect(draw).toHaveBeenCalledTimes(1);
    } finally {
      draw.mockRestore();
    }
  });

  test("a mutation inside a filtered-out element leaves the mirror repaintable", async () => {
    const { source, toolbar } = await capturedPage();
    toolbar.textContent = "60 fps";
    await flush();
    expect(source.canRepaint).toBe(true);
  });

  test("a content mutation forces the next refresh to re-clone", async () => {
    const { source, content } = await capturedPage();
    content.textContent = "changed";
    await flush();
    expect(source.canRepaint).toBe(false);
    expect(source.repaint()).toBeNull();
  });

  test("an element inserted after capture forces a re-clone", async () => {
    const { source, root } = await capturedPage();
    root.prepend(document.createElement("aside"));
    await flush();
    expect(source.canRepaint).toBe(false);
  });

  test("re-capturing re-arms the watch", async () => {
    const { source, root, content } = await capturedPage();
    content.textContent = "changed";
    await flush();
    expect(source.canRepaint).toBe(false);

    await source.capture(root, 400, 600, 1, {
      source: { x: 0, y: 0, width: 400, height: 600 },
      filter: rejectIgnored,
    });
    await flush();
    expect(source.canRepaint).toBe(true);

    content.textContent = "changed again";
    await flush();
    expect(source.canRepaint).toBe(false);
  });
});
