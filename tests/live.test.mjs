import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { LiveContentSource, mutationTouchesCapture } from "../src/live.ts";
import { stubRect } from "./support/dom.mjs";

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
      delete document.body.getBoundingClientRect;
      document.body.removeAttribute("style");
      document.documentElement.removeAttribute("style");
    });

    /** A body centred by a 40px auto margin, in a 400px wide document. */
    async function drawn(css) {
      const { root } = makePage();
      root.style.cssText = `margin: 40px auto; overflow: hidden auto; ${css}`;
      stubRect(root, { x: 100, y: 40, width: 200, height: 500 });
      const source = new LiveContentSource();
      sources.push(source);
      await source.capture(root, 400, 600, 2, {
        source: { x: 100, y: 0, width: 200, height: 580 },
        rootSize: { width: "200px", height: "500px" },
        filter: rejectIgnored,
      });
      const [element, x, y] = draws[0];
      return { element, x, y };
    }

    test("a positioned body is drawn in a box, which its margin counts in", async () => {
      const { element, x, y } = await drawn("position: relative; top: 5px");

      expect([x, y]).toEqual([200, 0]);
      expect([element.style.width, element.style.height]).toEqual(["400px", "600px"]);
      const { style, tagName } = element.firstElementChild;
      expect(tagName).toBe("BODY");
      expect([style.marginTop, style.marginLeft, style.width]).toEqual(["40px", "0px", "200px"]);
      // Its offset is part of that margin, and a first heading's margin has to
      // collapse with it.
      expect([style.inset, style.overflow]).toEqual(["auto", "visible"]);
    });

    test("a body that scrolls inside the page goes on clipping", async () => {
      document.documentElement.style.overflow = "hidden";

      const { element } = await drawn("position: relative");

      expect(element.firstElementChild.style.overflow).toBe("hidden auto");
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
