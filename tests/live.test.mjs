import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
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

  test("the page is drawn together with its margins", async () => {
    // `drawElementImage` ignores the margins of the element it is given, but
    // `source` is where the page's margin box starts.
    const proto = CanvasRenderingContext2D.prototype;
    const draw = proto.drawElementImage;
    const draws = [];
    proto.drawElementImage = (...args) => draws.push(args);
    try {
      const { root } = makePage();
      const source = new LiveContentSource();
      sources.push(source);
      await source.capture(root, 400, 600, 2, {
        source: { x: 10, y: 20, width: 380, height: 580 },
        rootSize: { width: "364px", height: "564px" },
        filter: rejectIgnored,
      });

      const [box, x, y] = draws[0];
      expect([x, y]).toEqual([20, 40]);
      expect(box.style.width).toBe("380px");
      expect(box.children).toHaveLength(1);
      expect(box.firstElementChild.tagName).toBe("BODY");
      expect(box.firstElementChild.style.width).toBe("364px");
    } finally {
      proto.drawElementImage = draw;
    }
  });

  test("only its measured margins move the clone inside the drawn box", async () => {
    // `source` is where the page ended up. An offset, a transform or a
    // percentage of the narrower box would move the clone a second time, and a
    // fixed clone gives the box no height of its own to be drawn with.
    const proto = CanvasRenderingContext2D.prototype;
    const draw = proto.drawElementImage;
    const draws = [];
    proto.drawElementImage = (...args) => draws.push(args);
    const page = document.createElement("style");
    page.textContent =
      "body { position: fixed; top: -300px; left: 40px; margin: 5% 10%; padding: 0 10%; max-width: 60%; overflow: hidden auto }";
    document.head.append(page);
    try {
      const { root } = makePage();
      root.style.transform = "translate(50px, 20px)";
      root.style.translate = "-50%";
      const source = new LiveContentSource();
      sources.push(source);
      const rootSize = {
        width: "600px",
        height: "564px",
        inset: "auto",
        marginTop: "50px",
        marginLeft: "100px",
        marginRight: "100px",
        padding: "0px 100px",
        maxWidth: "none",
        overflow: "visible",
      };
      await source.capture(root, 1000, 600, 1, {
        source: { x: 0, y: 0, width: 800, height: 614 },
        rootSize,
        filter: rejectIgnored,
      });

      const [box] = draws[0];
      const { style } = box.firstElementChild;
      expect(box.style.width).toBe("800px");
      expect(box.style.minHeight).toBe("614px");
      expect(style.marginTop).toBe("50px");
      expect(style.marginLeft).toBe("100px");
      expect(style.marginRight).toBe("100px");
      expect(style.paddingLeft).toBe("100px");
      expect(style.maxWidth).toBe("none");
      expect(style.inset).toBe("auto");
      // Or a first child's margin would push the page down again.
      expect(style.overflow).toBe("visible");
      expect([style.transform, style.translate]).toEqual(["none", "none"]);
      // A stylesheet's own `!important` must not win over the measurement.
      expect(style.getPropertyPriority("margin-left")).toBe("important");
    } finally {
      proto.drawElementImage = draw;
      page.remove();
      document.body.removeAttribute("style");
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
