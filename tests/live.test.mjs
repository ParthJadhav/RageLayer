<<<<<<< HEAD
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
||||||| 3f242f7
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { LiveContentSource, mutationTouchesCapture } from "../src/live.ts";
import "./support/dom.mjs";
=======
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { LiveContentSource, mutationTouchesCapture, twinOf } from "../src/live.ts";
import "./support/dom.mjs";
>>>>>>> d1ee275c9c0dce46061c9965592478dffcdf470b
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

describe("twinOf", () => {
  test("finds an element's counterpart in a clone of the page", () => {
    const root = document.createElement("div");
    // The text and the comment count as well, or the second <p> would be missed.
    root.innerHTML = "text<!-- note --><p>one</p> <section>more<p>two</p></section>";
    const clone = root.cloneNode(true);
    const [one, two] = root.querySelectorAll("p");

    expect(twinOf(root, clone, root)).toBe(clone);
    expect(twinOf(root, clone, one)).toBe(clone.querySelectorAll("p")[0]);
    expect(twinOf(root, clone, two)).toBe(clone.querySelectorAll("p")[1]);
  });

  test("follows the DOM through forms with fields named parentNode and childNodes", () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<form><input name="parentNode"><input name="childNodes"><button></button></form>';
    const clone = root.cloneNode(true);
    // Model the named properties exposed on forms in Chrome.
    const form = root.firstChild;
    Object.defineProperty(form, "parentNode", { value: form.firstChild });
    for (const node of [form, clone.firstChild]) {
      Object.defineProperty(node, "childNodes", { value: node.firstChild.nextSibling });
    }
    expect(twinOf(root, clone, form.lastChild)).toBe(clone.firstChild.lastChild);
  });

  test("finds nothing for what is not in the clone", () => {
    const root = document.createElement("div");
    root.innerHTML = "<section></section>";
    const clone = root.cloneNode(true);
    const added = document.createElement("p");

    expect(twinOf(root, clone, added)).toBeNull();
    root.firstChild.append(added);
    expect(twinOf(root, clone, added)).toBeNull();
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

    // As the canvas's own child it was a stacking context. Without one here, its
    // background is painted over anything the page has on a negative z-index.
    test("content behind the page stays in front of the body's background", async () => {
      const { element } = await drawn("position: relative", bodyAt);

      expect(element.firstElementChild.style.isolation).toBe("isolate");
    });

    test("a heading's margin stays inside a body that <html> lays out as flex or grid", async () => {
      const { style: html } = document.documentElement;
      const display = async (css) =>
        (await drawn(`position: relative; ${css}`, bodyAt)).element.firstElementChild.style.display;

      expect(await display("display: block")).toBe("block");
      for (const layout of ["flex", "inline-flex", "grid"]) {
        html.display = layout;
        draws.length = 0;
        expect(await display("display: block")).toBe("flow-root");
        draws.length = 0;
        // Margins never collapse in these.
        expect(await display("display: grid")).toBe("grid");
      }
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

      test("a body that moves before the first refresh takes the copy along", async () => {
        // Styled from a sheet, so that the first refresh may redraw the mirror.
        document.body.removeAttribute("style");
        const sheet = document.createElement("style");
        document.head.append(sheet);
        try {
          for (const [left, waiting] of [
            [40, false],
            [72, true],
          ]) {
            engine?.dispose();
            body.left = 112;
            sheet.textContent = "body { position: relative; margin: 0 112px }";
            await open();
            // The margin takes up all of the move, so the copy's own box stays put.
            const move = () => {
              body.left = left;
              sheet.textContent = `body { position: relative; margin: 0 ${224 - left}px 0 ${left}px }`;
              flushResizeObservers();
            };
            if (!waiting) move();
            const refreshed = engine.refreshContent();
            if (waiting) move();
            await refreshed;
            // A move during a refresh is picked up by the next one.
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(shownAt()).toBe(left);
          }
        } finally {
          sheet.remove();
        }
      });

      test("a move alone refreshes the live copy without resetting damage", async () => {
        await open();
        engine.content.punch(200, 150, 30);
        body.left = 40;
        flushResizeObservers();
        engine.capture.recaptureAfterReflow();
        await flush();
        expect(engine.captureStatus).toBe("live");
        expect(shownAt()).toBe(40);
        expect(engine.content.hasDamage).toBe(true);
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

  describe("the first live refresh", () => {
    let engine;
    afterEach(() => {
      engine?.dispose();
      document.body.removeAttribute("style");
    });

    async function open({ beforeHide, ...options } = {}) {
      document.body.removeAttribute("style");
      const { content } = makePage();
      engine = new RageLayerEngine({
        captureContent: false,
        liveRefreshMs: 0,
        surface: false,
        postFX: false,
        harvestElements: false,
        ...options,
      });
      // The controller mounts the layer immediately before it hides the body.
      const canvas = engine.overlay.damageCanvas;
      const mount = canvas.before.bind(canvas);
      canvas.before = (layer) => {
        mount(layer);
        beforeHide?.(content);
      };
      await engine.capture.capture();
      await flush();
      expect(engine.captureStatus).toBe("live");
      return engine.capture.liveSource;
    }

    test("the engine's own changes allow reuse, but a same-task page edit does not", async () => {
      const source = await open();
      expect(document.body.style.visibility).toBe("hidden");
      expect(source.canRepaint).toBe(true);
      const clone = source.mounted;
      await engine.refreshContent();
      expect(source.mounted).toBe(clone);
      document.body.style.color = "red";
      await engine.refreshContent();
      expect(source.mounted.style.color).toBe("red");
    });

    test("a queued content attribute survives the visibility write", async () => {
      const source = await open({ beforeHide: (el) => el.setAttribute("title", "new") });
      expect(source.canRepaint).toBe(false);
      await engine.refreshContent();
      expect(source.mounted.querySelector("main").title).toBe("new");
    });

    test("a custom element may render new state when the mirror connects", async () => {
      let value = "first";
      customElements.define(
        "live-counter",
        class extends HTMLElement {
          connectedCallback() {
            this.textContent = value;
          }
        },
      );
      document.body.append(document.createElement("live-counter"));
      const source = await open();
      expect(source.mounted.querySelector("live-counter").textContent).toBe("first");
      value = "second";
      await engine.refreshContent();
      expect(source.mounted.querySelector("live-counter").textContent).toBe("second");
    });

    test("the first refresh replaces a retained page canvas", async () => {
      document.body.append(document.createElement("canvas"));
      const source = await open();
      const original = source.mounted.querySelector("canvas");
      expect(original).not.toBeNull();
      await engine.refreshContent();
      expect(source.mounted.querySelector("canvas")).not.toBe(original);
    });

    test("a page edit while awaiting the first paint still invalidates the mirror", async () => {
      const source = await open();
      const refresh = engine.refreshContent();
      document.querySelector("main").textContent = "changed during paint";
      await refresh;
      expect(source.mounted.querySelector("main").textContent).toBe("changed during paint");
    });

    test("disposal settles a first refresh even if no more frames arrive", async () => {
      await open();
      const request = globalThis.requestAnimationFrame;
      const cancel = globalThis.cancelAnimationFrame;
      let pending = false;
      try {
        globalThis.requestAnimationFrame = () => {
          pending = true;
          return -1;
        };
        globalThis.cancelAnimationFrame = (id) => {
          if (id === -1) pending = false;
          else cancel(id);
        };
        const refresh = engine.refreshContent();
        expect(pending).toBe(true);
        engine.dispose();
        expect(pending).toBe(false);
        await refresh;
      } finally {
        globalThis.requestAnimationFrame = request;
        globalThis.cancelAnimationFrame = cancel;
      }
    });

    for (const mode of ["open", "closed"]) {
      test(`a clonable ${mode} shadow tree on a native host forces a fresh clone`, async () => {
        const host = document.createElement("div");
        const shadow = host.attachShadow({ mode, clonable: true });
        shadow.textContent = "before";
        document.body.append(host);
        const source = await open();
        const clone = source.mounted;
        shadow.textContent = "after";
        await engine.refreshContent();
        expect(source.mounted).not.toBe(clone);
        expect(shadow.textContent).toBe("after");
      });
    }

    test("a shadow tree attached during the paint wait is captured", async () => {
      const source = await open();
      const refresh = engine.refreshContent();
      const host = document.querySelector("main");
      host.attachShadow({ mode: "open", clonable: true }).textContent = "new";
      await refresh;
      expect(source.mounted.querySelector("main").shadowRoot.textContent).toBe("new");
    });

    for (const side of ["page", "mirror"]) {
      test(`seeking a paused animation on the ${side} forces clock synchronization`, async () => {
        const source = await open();
        const clone = source.mounted;
        const target = side === "page" ? document.body : clone;
        const animation = target.animate({ opacity: [0, 1] }, 3000);
        animation.pause();
        try {
          animation.currentTime = 2250;
          await engine.refreshContent();
          expect(source.mounted).not.toBe(clone);
        } finally {
          animation.finished.catch(() => {});
          animation.cancel();
        }
      });
    }

    test("failed animation inspection falls back to a fresh clone", async () => {
      const source = await open();
      const clone = source.mounted;
      clone.getAnimations = () => {
        throw new Error("animation data unavailable");
      };
      await engine.refreshContent();
      expect(source.mounted).not.toBe(clone);
    });

    test("a queued body style survives the visibility write", async () => {
      const source = await open({
        beforeHide: () => document.body.style.setProperty("color", "red"),
      });
      expect(source.canRepaint).toBe(false);
    });

    test("a newly excluded element still has to leave the clone", async () => {
      const source = await open({
        beforeHide: (el) => el.setAttribute("data-ragelayer-ignore", ""),
      });
      expect(source.canRepaint).toBe(false);
    });

    test("a custom filter keeps the normal root mutation", async () => {
      const source = await open({ captureFilter: rejectIgnored });
      expect(source.canRepaint).toBe(false);
    });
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
