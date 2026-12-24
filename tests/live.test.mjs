import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { RageLayerEngine } from "../src/engine.ts";
import { LiveContentSource, mutationTouchesCapture } from "../src/live.ts";
import { flushResizeObservers, resetScroll, setViewport, stubRect } from "./support/dom.mjs";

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

  describe("where the page is drawn", () => {
    let proto;
    let draw;
    let draws;
    beforeEach(() => {
      proto = CanvasRenderingContext2D.prototype;
      draw = proto.drawElementImage;
      draws = [];
      proto.drawElementImage = (...args) => draws.push(args);
    });
    afterEach(() => {
      proto.drawElementImage = draw;
      // What `stubRect` put there; other test files share this body.
      for (const property of ["getBoundingClientRect", "offsetWidth", "offsetHeight"]) {
        Reflect.deleteProperty(document.body, property);
      }
      document.body.removeAttribute("style");
      document.documentElement.removeAttribute("style");
    });

    /** A body centred by a 40px auto margin, in a 400px wide document. */
    async function drawn(css, bodyAt = null) {
      const { root } = makePage();
      root.style.cssText = `margin: 40px auto; overflow: hidden auto; ${css}`;
      stubRect(root, { x: 100, y: 40, width: 200, height: 500 });
      const source = new LiveContentSource();
      sources.push(source);
      await source.capture(root, 400, 600, 2, {
        source: { x: 100, y: 0, width: 200, height: 580 },
        rootSize: { width: "200px", height: "500px" },
        bodyAt,
        filter: rejectIgnored,
      });
      const [element, x, y] = draws[0];
      return { element, x, y };
    }

    const bodyAt = { x: 100, y: 40 };

    test("a positioned body is drawn in a box, which its margin counts in", async () => {
      const { element, x, y } = await drawn("position: relative; top: 5px", bodyAt);

      // At the document's corner, as wide as the document: `position: fixed`
      // content is laid out against this box.
      expect([x, y]).toEqual([0, 0]);
      expect([element.style.width, element.style.height]).toEqual(["400px", "600px"]);
      const { style, tagName } = element.firstElementChild;
      expect(tagName).toBe("BODY");
      expect([style.marginTop, style.marginLeft, style.width]).toEqual(["40px", "100px", "200px"]);
      // Its offset is part of that margin, and a first heading's margin has to
      // collapse with it.
      expect(style.overflow).toBe("visible");
      // On a right-to-left page a margin on the right, or no `left` for a fixed
      // body, would have it start from the right edge.
      expect(style.marginRight).toBe("auto");
      expect(style.inset).toMatch(/^auto auto auto 0(px)?$/);
    });

    test("a body that scrolls inside the page goes on clipping", async () => {
      document.documentElement.style.overflow = "hidden";

      const { element } = await drawn("position: relative", bodyAt);

      expect(element.firstElementChild.style.overflow).toBe("hidden auto");
    });

    test("a transform that comes later is left to the overlay, which it moves too", async () => {
      const { element } = await drawn("position: relative; transform: translateX(-90px)", bodyAt);

      expect(element.firstElementChild.style.transform).toBe("none");
    });

    test("any other body is drawn as it is", async () => {
      for (const css of ["", "position: relative; transform: translateY(40px)"]) {
        draws.length = 0;
        const { element, x, y } = await drawn(css);

        expect(element.tagName).toBe("BODY");
        expect([x, y]).toEqual([200, 0]);
        expect(element.style.margin).toBe("40px auto");
        document.body.replaceChildren();
      }
    });

    describe("in the overlay of a centred, positioned body", () => {
      const measure = Element.prototype.getBoundingClientRect;
      let engine;
      let body;
      beforeEach(() => {
        setViewport(1024, 768, 2000);
        body = { left: 112, top: 0 };
        document.body.style.cssText = "position: relative; margin: 0 112px";
        document.body.append(document.createElement("main"));
        // A positioned parent is what the overlay counts its `left` from.
        Object.defineProperty(HTMLElement.prototype, "offsetParent", {
          configurable: true,
          get() {
            return this.parentElement;
          },
        });
        Element.prototype.getBoundingClientRect = function () {
          const overlay = this === document.querySelector("[aria-hidden][data-ragelayer-ignore]");
          if (this !== document.body && !overlay) return measure.call(this);
          const left = body.left + (overlay ? Number.parseFloat(this.style.left) : 0);
          const top = body.top + (overlay ? Number.parseFloat(this.style.top) : 0);
          return { left, top, width: 800, height: 2000 };
        };
      });
      afterEach(() => {
        engine?.dispose();
        Element.prototype.getBoundingClientRect = measure;
        Reflect.deleteProperty(HTMLElement.prototype, "offsetParent");
        resetScroll();
      });

      async function open(options = {}) {
        engine = new RageLayerEngine({
          captureMode: "live",
          liveRefreshMs: 0,
          postFX: false,
          harvestElements: false,
          textMask: false,
          ...options,
        });
        expect(await engine.whenReady()).toBe("live");
        // Hiding the real page counts as a change to it.
        await flush();
      }

      /** The document x at which a visitor sees the copy's left edge. */
      function shownAt() {
        const [element, dx] = draws.at(-1);
        const boxed = element !== document.body && element.firstElementChild?.tagName === "BODY";
        const inset = boxed ? Number.parseFloat(element.firstElementChild.style.marginLeft) : 0;
        return engine.container.getBoundingClientRect().left + dx / engine.content.dpr + inset;
      }

      test("the copy covers the page, and goes on doing so", async () => {
        await open();
        expect(shownAt()).toBe(112);

        await engine.refreshContent();
        expect(shownAt()).toBe(112);
      });

      test("an entrance animation that ends does not shift the copy", async () => {
        document.body.style.transform = "translateY(40px)";
        body.top = 40;
        await open();
        expect(shownAt()).toBe(112);

        // Sends no resize, so the overlay stays where it is.
        document.body.style.transform = "";
        body.top = 0;
        await engine.refreshContent();
        expect(shownAt()).toBe(112);

        // Nor does a resize that leaves the document, and so the copy, as it was.
        flushResizeObservers();
        expect(shownAt()).toBe(112);
        await engine.refreshContent();
        expect(shownAt()).toBe(112);
      });

      test("a transform that starts later moves the copy no further than the page", async () => {
        await open();

        document.body.style.transform = "translateX(-90px)";
        body.left -= 90;
        flushResizeObservers();
        expect(shownAt()).toBe(22);
        await engine.refreshContent();
        expect(shownAt()).toBe(22);
      });

      test("a body that moves takes the copy along at the next refresh", async () => {
        await open();
        await engine.refreshContent();
        await flush();

        // By a media query, say: nothing in the page itself changes.
        body.left = 40;
        flushResizeObservers();
        await engine.refreshContent();
        expect(shownAt()).toBe(40);
      });

      test("the overlay's own size does not skew where the body is found", async () => {
        body.top = 8;
        await open();

        // Below the body's margin the overlay is too long for the document, and
        // the scrollbar that adds moves a centred body.
        const { style } = engine.container;
        Object.defineProperty(body, "left", {
          get() {
            const bottom = Number.parseFloat(style.top) + Number.parseFloat(style.height);
            return body.top + bottom > 2000 ? 104 : 112;
          },
        });
        flushResizeObservers();
        await engine.refreshContent();
        expect(shownAt()).toBe(112);
      });

      test("a positioned target inside the body gets the copy where the page is", async () => {
        const target = document.createElement("div");
        document.body.append(target);
        await open({ target });

        expect(shownAt()).toBe(112);
      });
    });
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
