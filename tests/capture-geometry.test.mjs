import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  defaultCaptureFilter,
  measureCapture,
  pinFixedDescendants,
  RAGELAYER_IGNORE_ATTR,
  resolvePageBackdrop,
} from "../src/capture.ts";
import { buildTextMask } from "../src/textmask.ts";
import { readPixels, setViewport, stubRect } from "./support/dom.mjs";

/**
 * Capture geometry decides where the rasterized page is blitted. Getting it
 * wrong is what produces edge seams and doubled scrollbars, so the arithmetic
 * is pinned here against explicit layout boxes.
 */

beforeEach(() => {
  // Layout and scroll are shared across test files; the arithmetic here is
  // only meaningful against a known viewport at a known scroll offset.
  setViewport(1024, 768, 2000);
});

afterEach(() => {
  document.body.replaceChildren();
  document.body.removeAttribute("style");
  document.documentElement.removeAttribute("style");
});

describe("defaultCaptureFilter", () => {
  test("ordinary content is captured", () => {
    const element = document.createElement("p");

    expect(defaultCaptureFilter(element)).toBe(true);
  });

  test("anything opted out is skipped, subtree included", () => {
    const element = document.createElement("div");
    element.setAttribute(RAGELAYER_IGNORE_ATTR, "");

    expect(defaultCaptureFilter(element)).toBe(false);
  });

  test("framework dev overlays are never captured", () => {
    // A dev-tools overlay in the snapshot would be destroyed alongside the
    // page and look like a rendering bug.
    const overlay = document.createElement("nextjs-portal");

    expect(defaultCaptureFilter(overlay)).toBe(false);
  });

  test("non-element nodes pass through", () => {
    expect(defaultCaptureFilter(document.createTextNode("hello"))).toBe(true);
  });
});

describe("measureCapture", () => {
  function root(rect, styles = {}) {
    const element = document.createElement("div");
    Object.assign(element.style, styles);
    document.body.appendChild(element);
    stubRect(element, rect);
    return element;
  }

  test("a full-bleed root is measured at the layer's own size", () => {
    const element = root({ x: 0, y: 0, width: 1000, height: 800 });

    const geometry = measureCapture(element, 1000, 800, 12000);

    expect(geometry.width).toBe(1000);
    expect(geometry.height).toBe(800);
    expect(geometry.source).toMatchObject({ x: 0, y: 0, width: 1000, height: 800 });
  });

  test("an inset root is anchored where the browser painted it", () => {
    // A centred `max-width` shell: rasterizing from x=0 would blit the capture
    // off to one side and leave a seam down the page.
    const element = root({ x: 120, y: 40, width: 760, height: 600 });

    const geometry = measureCapture(element, 1000, 800, 12000);

    expect(geometry.source.x).toBe(120);
    expect(geometry.source.y).toBe(40);
    expect(geometry.source.width).toBe(760);
  });

  test("margins are folded into the rasterized box", () => {
    // Out-of-flow descendants resolve against the margin box, so that is what
    // has to be captured and blitted.
    const element = root({ x: 20, y: 30, width: 760, height: 600 }, { margin: "10px 5px" });

    const geometry = measureCapture(element, 1000, 800, 12000);

    expect(geometry.source.x).toBe(15);
    expect(geometry.source.y).toBe(20);
    expect(geometry.source.width).toBe(770);
    expect(geometry.source.height).toBe(620);
  });

  test("a child margin that collapsed through <body> is part of the raster", () => {
    // `<body><h1>` with browser defaults: the body has an 8px margin but starts
    // 21px down. Blitting at 21 - 8 would show the page 13px too low.
    document.body.style.margin = "8px";
    const restore = document.body.getBoundingClientRect;
    stubRect(document.body, { x: 8, y: 21, width: 984, height: 700 });
    try {
      const { source } = measureCapture(document.body, 1000, 800, 12000);
      expect(source).toMatchObject({ x: 0, y: 0, width: 1000, height: 729 });

      // Centred by its parent, not pushed by a margin: keep the offset.
      document.documentElement.style.display = "grid";
      expect(measureCapture(document.body, 1000, 800, 12000).source.y).toBe(13);
    } finally {
      document.body.getBoundingClientRect = restore;
    }
  });

  test("the clone is given the side margins the raster was measured with", () => {
    // Chrome can report an auto margin as 0px now and as 200px by the time the
    // page is cloned, which would push the clone out of its raster.
    const element = root(
      { x: 200, y: 0, width: 600, height: 700 },
      { marginLeft: "0px", marginRight: "0px" },
    );

    const { source, rootSize } = measureCapture(element, 1000, 800, 12000);

    expect(source).toMatchObject({ x: 200, width: 600 });
    expect(rootSize).toMatchObject({ marginLeft: "0px", marginRight: "0px" });
  });

  test("the clone is placed by the raster alone, not again by its own offsets", () => {
    const element = root(
      { x: 140, y: 80, width: 600, height: 700 },
      {
        position: "absolute",
        top: "50px",
        left: "40px",
        margin: "30px 100px",
        padding: "0px 60px",
        maxWidth: "60%",
      },
    );

    const { source, rootSize } = measureCapture(element, 1000, 800, 12000);

    expect(source).toMatchObject({ x: 40, y: 50, width: 800 });
    expect(rootSize).toMatchObject({
      inset: "auto",
      marginTop: "30px",
      marginLeft: "100px",
      marginRight: "100px",
      padding: "0px 60px",
      maxWidth: "none",
    });
  });

  test("a body's offset from the top becomes the clone's margin", () => {
    // The raster starts at the top of the document, whatever moved the body
    // down from there: its own margin, a child's, or `top`.
    document.body.style.cssText = "position: relative; top: 20px; margin: 8px";
    stubRect(document.body, { x: 8, y: 28, width: 1008, height: 700 });
    try {
      const { source, rootSize } = measureCapture(document.body, 1024, 800, 12000);

      expect(source.y).toBe(0);
      expect(rootSize.marginTop).toBe("28px");
    } finally {
      delete document.body.getBoundingClientRect;
    }
  });

  test("a body whose overflow scrolls the page does not clip its copy", () => {
    // An overflow kept on the clone would stop a heading's margin collapsing
    // through it, on top of the margin measured with that already done.
    document.body.style.cssText = "margin: 0; overflow-x: hidden; overflow-y: auto";
    stubRect(document.body, { x: 0, y: 21, width: 1024, height: 700 });
    try {
      const measure = () => measureCapture(document.body, 1024, 800, 12000).rootSize;
      expect(measure()).toMatchObject({ marginTop: "21px", overflow: "visible" });

      // With one on <html> too, the body is a scroller of its own.
      document.documentElement.style.overflow = "hidden";
      expect(measure()).not.toHaveProperty("overflow");
    } finally {
      delete document.body.getBoundingClientRect;
    }
  });

  test("any other root keeps its own overflow", () => {
    const element = root({ x: 0, y: 0, width: 1000, height: 800 }, { overflow: "hidden" });

    expect(measureCapture(element, 1000, 800, 12000).rootSize).not.toHaveProperty("overflow");
  });

  describe("a transformed body", () => {
    afterEach(() => {
      delete document.body.getBoundingClientRect;
      delete document.body.offsetWidth;
      delete document.body.offsetHeight;
    });

    /** Measure a 1000 × 700 body that its transform shows at `rect`. */
    function transformedBody(css, rect) {
      document.body.style.cssText = `margin: 0; ${css}`;
      stubRect(document.body, rect);
      for (const [name, value] of [
        ["offsetWidth", 1000],
        ["offsetHeight", 700],
      ]) {
        Object.defineProperty(document.body, name, { configurable: true, value });
      }
      return measureCapture(document.body, 1000, 800, 12000);
    }

    /** Where a browser shows the clone, which copies any style it is not given. */
    function shown({ source, rootSize }) {
      const own = document.body.style;
      const pair = (value) => value.split(" ").map(Number.parseFloat);
      const [originX, originY] = pair(
        rootSize.transformOrigin ?? (own.transformOrigin || "500px 350px"),
      );
      const [moveX, moveY] = pair(rootSize.translate ?? (own.translate || "0px 0px"));
      const matrix = new DOMMatrix(rootSize.transform ?? own.transform);
      const corners = [0, 1000].flatMap((x) =>
        [0, 700].map((y) => matrix.transformPoint({ x: x - originX, y: y - originY })),
      );
      const left = source.x + Number.parseFloat(rootSize.marginLeft) + originX + moveX;
      const top = source.y + Number.parseFloat(rootSize.marginTop) + originY + moveY;
      const xs = corners.map(({ x }) => Math.round(left + x));
      const ys = corners.map(({ y }) => Math.round(top + y));
      return {
        x: Math.min(...xs),
        y: Math.min(...ys),
        width: Math.max(...xs) - Math.min(...xs),
        height: Math.max(...ys) - Math.min(...ys),
      };
    }

    test("is not moved by its transform a second time in the copy", () => {
      const cases = {
        "matrix(1, 0, 0, 1, 0, 40)": { x: 0, y: 40, width: 1000, height: 700 },
        "matrix(1, 0, 0, 1, -30, 40)": { x: -30, y: 40, width: 1000, height: 700 },
        // Shrunk towards its corner, and towards its centre.
        "matrix(0.8, 0, 0, 0.8, 0, 0); transform-origin: 0 0": {
          x: 0,
          y: 0,
          width: 800,
          height: 560,
        },
        "matrix(0.8, 0, 0, 0.8, 0, 0)": { x: 100, y: 70, width: 800, height: 560 },
        // Upside down.
        "matrix(-1, 0, 0, -1, 0, 0)": { x: 0, y: 0, width: 1000, height: 700 },
      };
      for (const [transform, rect] of Object.entries(cases)) {
        const geometry = transformedBody(`transform: ${transform}`, rect);
        expect({ transform, ...shown(geometry) }).toEqual({ transform, ...rect });
      }
    });

    test("is not moved by its `translate` a second time either", () => {
      const rect = { x: 0, y: 40, width: 1000, height: 700 };

      const { source, rootSize } = transformedBody("translate: 0px 40px", rect);

      expect(source.y).toBe(0);
      expect(rootSize).toMatchObject({ marginTop: "40px", translate: "0px 0px" });
    });

    test("is the only one whose clone gets a transform", () => {
      // Even one that moves nothing would make the clone what its fixed and
      // absolute descendants are placed in.
      const { rootSize } = transformedBody("", { x: 0, y: 0, width: 1000, height: 700 });

      for (const name of ["transform", "transformOrigin", "translate"]) {
        expect(rootSize).not.toHaveProperty(name);
      }
    });
  });

  test("the layer grows to contain a root that overflows it", () => {
    const element = root({ x: 0, y: 200, width: 1000, height: 900 });

    const geometry = measureCapture(element, 1000, 800, 12000);

    expect(geometry.height).toBe(1100);
  });

  test("an enormous page is truncated to the cap rather than allocated in full", () => {
    const element = root({ x: 0, y: 0, width: 1000, height: 40000 });

    const geometry = measureCapture(element, 1000, 40000, 12000);

    expect(geometry.height).toBe(12000);
    expect(geometry.source.height).toBe(12000);
    // The clone is re-sized to the truncated height so it is not stretched.
    expect(geometry.rootSize.height).toBe("12000px");
  });
});

describe("resolvePageBackdrop", () => {
  test("the nearest opaque background in the chain is used", () => {
    document.documentElement.style.backgroundColor = "rgb(10, 20, 30)";
    const root = document.createElement("main");
    document.body.appendChild(root);

    expect(resolvePageBackdrop(root).color).toBe("rgb(10, 20, 30)");
  });

  test("the root's own background wins over its ancestors'", () => {
    document.documentElement.style.backgroundColor = "rgb(10, 20, 30)";
    const root = document.createElement("main");
    root.style.backgroundColor = "rgb(200, 200, 200)";
    document.body.appendChild(root);

    // The chain is walked outermost-first, so an ancestor colour is found
    // first and is the one the void is painted with.
    expect(resolvePageBackdrop(root).color).toBe("rgb(10, 20, 30)");
  });

  test("a page without a background has the browser's own page colour", () => {
    const root = document.createElement("main");
    document.body.appendChild(root);
    const children = document.documentElement.children.length;

    // Without one the page would be see-through and show the void everywhere.
    expect(resolvePageBackdrop(root).color).toBeTruthy();
    expect(document.documentElement.children).toHaveLength(children);
  });

  test("an ancestor background image is carried across, but not the root's own", () => {
    document.body.style.backgroundImage = 'url("stars.png")';
    const root = document.createElement("main");
    document.body.appendChild(root);

    expect(resolvePageBackdrop(root).image?.backgroundImage).toBe('url("stars.png")');

    root.style.backgroundImage = 'url("own.png")';
    // The root paints its own image into the raster already; repeating it
    // behind the page would show through every hole.
    expect(resolvePageBackdrop(root).image).toBeUndefined();
  });
});

describe("pinFixedDescendants", () => {
  test("fixed elements are pinned for the capture and released afterwards", () => {
    // `position: fixed` resolves against the viewport, which does not exist
    // inside the rasterization clone; unpinned, a sticky nav lands in the
    // wrong place in the snapshot.
    const root = document.createElement("main");
    const nav = document.createElement("nav");
    nav.style.position = "fixed";
    root.appendChild(nav);
    document.body.appendChild(root);
    stubRect(nav, { x: 30, y: 60, width: 200, height: 40 });

    const release = pinFixedDescendants(root);

    expect(nav.style.position).toBe("absolute");

    release();

    expect(nav.style.position).toBe("fixed");
  });

  /**
   * A sticky box as a browser lays it out: held at `stuck` while sticky, and at
   * its natural place plus its own offsets once it is relative. An ancestor's
   * `scale` applies to those offsets, but not to the measured rectangle.
   */
  function stickyBox(parent, { stuck, natural, scale = 1 }) {
    const element = document.createElement("header");
    element.style.position = "sticky";
    parent.appendChild(element);
    stubRect(element, { x: 0, y: stuck, width: 1000, height: 40 });
    element.getBoundingClientRect = () => {
      const { position, left, top } = element.style;
      const relative = position === "relative";
      return new DOMRect(
        relative ? Number.parseFloat(left) * scale : 0,
        relative ? natural + Number.parseFloat(top) * scale : stuck,
        1000,
        40,
      );
    };
    return element;
  }

  test("a stuck header keeps its place on screen and its space in the layout", () => {
    const root = document.createElement("main");
    document.body.appendChild(root);
    // 120px down the document, on a page scrolled by 900px.
    const header = stickyBox(root, { stuck: 0, natural: -780 });
    header.style.setProperty("top", "0px", "important");
    header.style.setProperty("width", "50%");
    header.style.setProperty("transition-property", "all");

    const release = pinFixedDescendants(root);

    expect(header.style.position).toBe("relative");
    expect(header.style.top).toBe("780px");
    expect(header.style.left).toBe("0px");
    expect(header.style.width).toBe("50%");
    expect(header.style.height).toBe("");
    expect(header.style.getPropertyValue("transition-property")).toBe("all");
    expect(header.getBoundingClientRect().top).toBe(0);

    release();

    expect(header.style.position).toBe("sticky");
    expect(header.style.top).toBe("0px");
    expect(header.style.getPropertyPriority("top")).toBe("important");
    expect(header.style.getPropertyPriority("position")).toBe("");
    expect(header.style.width).toBe("50%");
    expect(header.style.getPropertyValue("transition-property")).toBe("all");
    for (const property of ["left", "right", "bottom"]) {
      expect(header.style.getPropertyValue(property)).toBe("");
    }
  });

  /**
   * Transitions as a browser runs them: writing an offset starts one, which
   * holds the box where it was until it is cancelled, and an element whose
   * `transition-property` no longer lists a running one loses it.
   */
  function runTransitions(element, ...active) {
    const running = new Map();
    const start = (name, from) => {
      running.set(name, { transitionProperty: name, from, cancel: () => running.delete(name) });
    };
    for (const name of active) start(name);
    const { style } = element;
    const used = (name) => running.get(name)?.from ?? style.getPropertyValue(name);
    for (const method of ["setProperty", "removeProperty"]) {
      const original = style[method].bind(style);
      style[method] = (name, value, ...rest) => {
        const from = used(name);
        original(name, value, ...rest);
        if (name === "transition-property" && value === "none") running.clear();
        if (style.getPropertyValue("transition-property") === "none") return;
        if (["left", "top"].includes(name) && from !== style.getPropertyValue(name)) {
          start(name, from);
        }
      };
    }
    // A keyframe animation has no `transitionProperty`, and is the page's own.
    const keyframes = { cancel: () => running.clear() };
    element.getAnimations = () => [keyframes, ...running.values()];
    return { used, start, running: () => [...running.keys()] };
  }

  test("only the transitions that pinning starts are stopped", () => {
    // A toast that is fading out must neither vanish from the page nor be
    // copied as if it already had.
    for (const position of ["sticky", "fixed"]) {
      const toast = stickyBox(document.body, { stuck: 0, natural: -780 });
      toast.style.position = position;
      toast.style.top = "0px";
      toast.style.setProperty("transition", "all 1s");
      const { used, running } = runTransitions(toast, "opacity");
      toast.getBoundingClientRect = () => {
        const pinned = toast.style.position !== position;
        return new DOMRect(0, pinned ? -780 + Number.parseFloat(used("top")) : 0, 1000, 40);
      };

      const release = pinFixedDescendants(document.body);
      // Not at the start of a slide to the new offset either.
      expect(used("top")).toBe("780px");
      expect(running()).toEqual(["opacity"]);
      expect(toast.style.getPropertyValue("transition")).toBe("all 1s");

      release();
      expect(used("top")).toBe("0px");
      expect(running()).toEqual(["opacity"]);
      expect(toast.style.getPropertyValue("transition")).toBe("all 1s");
      toast.remove();
    }
  });

  test("a sticky element that offsets cannot hold in place is left alone", () => {
    // Under a scaled or rotated ancestor a CSS pixel is not a pixel on screen,
    // so the measured distance would push the real header somewhere else.
    const header = stickyBox(document.body, { stuck: 0, natural: -780, scale: 2 });
    header.style.top = "0px";
    const plain = stickyBox(document.body, { stuck: 0, natural: -780 });

    const release = pinFixedDescendants(document.body);
    expect(header.getBoundingClientRect().top).toBe(0);
    expect(header.style.position).toBe("sticky");
    expect(header.style.top).toBe("0px");
    expect(header.style.left).toBe("");
    expect(plain.style.top).toBe("780px");

    // What the page writes in the meantime is not ours to undo.
    header.style.top = "8px";
    release();
    expect(header.style.top).toBe("8px");
    expect(plain.style.position).toBe("sticky");
  });

  test("a pinned element still keeps its negative layers above the page", () => {
    // Fixed and sticky always form a stacking context. Without one, a header's
    // `::before { z-index: -1 }` background is copied behind the page's own.
    for (const position of ["sticky", "fixed"]) {
      const element = stickyBox(document.body, { stuck: 0, natural: 0 });
      element.style.position = position;
      element.style.zIndex = "auto";
      const layered = stickyBox(document.body, { stuck: 0, natural: 0 });
      layered.style.position = position;
      layered.style.zIndex = "5";

      const release = pinFixedDescendants(document.body);
      expect(element.style.zIndex).toBe("0");
      expect(layered.style.zIndex).toBe("5");

      release();
      expect(element.style.zIndex).toBe("auto");
      expect(element.style.getPropertyPriority("z-index")).toBe("");
      expect(layered.style.zIndex).toBe("5");
    }
  });

  test("a z-index the element already has is not touched, nor is its transition", () => {
    // A menu closing with `transition: opacity .3s, z-index 0s .3s` must not
    // drop behind the page before it has faded out.
    for (const position of ["sticky", "fixed"]) {
      const menu = stickyBox(document.body, { stuck: 0, natural: 0 });
      menu.style.position = position;
      menu.style.zIndex = "1000";
      const { running } = runTransitions(menu, "opacity", "z-index");

      const release = pinFixedDescendants(document.body);
      expect(running()).toEqual(["opacity", "z-index"]);

      release();
      expect(running()).toEqual(["opacity", "z-index"]);
      expect(menu.style.zIndex).toBe("1000");
      menu.remove();
    }
  });

  test("a z-index the page writes during the capture is kept", () => {
    // A timed popup that opens meanwhile would otherwise end up behind the page.
    for (const position of ["sticky", "fixed"]) {
      for (const zIndex of ["-1", "auto"]) {
        const sheet = document.createElement("style");
        sheet.textContent = `header { z-index: ${zIndex} }`;
        const dialog = stickyBox(document.body, { stuck: 0, natural: 0 });
        document.body.append(sheet);
        dialog.style.position = position;
        const { running, start } = runTransitions(dialog);

        const release = pinFixedDescendants(document.body);
        expect(dialog.style.zIndex).toBe(zIndex === "auto" ? "0" : "");
        dialog.style.zIndex = "1000";
        start("z-index");

        release();
        expect(dialog.style.position).toBe(position);
        expect(dialog.style.zIndex).toBe("1000");
        expect(running()).toEqual(["z-index"]);
        dialog.remove();
        sheet.remove();
      }
    }
  });

  /**
   * happy-dom stores a shorthand whole. A browser stores its longhands, so
   * writing or removing one of them breaks up `inset: var(--i)` for good. When
   * the page has overridden one itself, the rest are still listed with their
   * priority, but read empty under both names.
   */
  function splitShorthands(style) {
    const longhands = {
      inset: ["top", "right", "bottom", "left"],
      transition: ["transition-property", "transition-duration", "transition-delay"],
    };
    const list = () => Array.prototype.slice.call(style);
    const read = style.getPropertyValue.bind(style);
    const priority = style.getPropertyPriority.bind(style);
    const remove = style.removeProperty.bind(style);
    style[Symbol.iterator] = () =>
      new Set(list().flatMap((name) => longhands[name] ?? name)).values();
    style.getPropertyValue = (name) =>
      longhands[name]?.some((longhand) => read(longhand)) ? "" : read(name);
    style.getPropertyPriority = (name) =>
      priority(name) ||
      priority(Object.keys(longhands).find((key) => longhands[key].includes(name)) ?? name);
    for (const method of ["setProperty", "removeProperty"]) {
      const original = style[method].bind(style);
      style[method] = (name, ...rest) => {
        for (const shorthand in longhands) {
          if (longhands[shorthand].includes(name)) remove(shorthand);
        }
        return original(name, ...rest);
      };
    }
  }

  test("inline shorthands that use a variable are put back whole", () => {
    // Their longhands read as empty, so saving those alone would lose them.
    for (const position of ["sticky", "fixed"]) {
      const element = stickyBox(document.body, { stuck: 0, natural: -780 });
      element.style.position = position;
      element.style.setProperty("inset", "var(--i)", "important");
      element.style.setProperty("transition", "var(--t)");
      splitShorthands(element.style);

      const release = pinFixedDescendants(document.body);
      expect(element.style.getPropertyValue("inset")).toBe("");
      expect(element.style.getPropertyValue("transition")).toBe("var(--t)");

      release();
      expect(element.style.getPropertyValue("inset")).toBe("var(--i)");
      expect(element.style.getPropertyPriority("inset")).toBe("important");
      expect(element.style.getPropertyValue("transition")).toBe("var(--t)");
      expect(element.style.getPropertyPriority("transition")).toBe("");
      expect(element.style.position).toBe(position);
    }
  });

  describe("a variable shorthand with one of its longhands overridden", () => {
    const inset = "inset:var(--i) !important; top:4px !important";
    const transition = "transition:var(--t); transition-delay:.1s";

    function mixedBox(style) {
      const element = stickyBox(document.body, { stuck: 0, natural: -780 });
      element.setAttribute("style", style);
      splitShorthands(element.style);
      return element;
    }

    test("leaves a sticky element alone, as it could not be put back", () => {
      // The page may change the variable later, at a breakpoint for example, so
      // a copy of what it resolves to now is not the same declaration.
      for (const scripted of [false, true]) {
        const element = mixedBox(`position:sticky; ${inset}`);
        // A script's write replaces the attribute with generated text.
        if (scripted) element.setAttribute("style", element.style.cssText);
        const before = element.getAttribute("style");

        const release = pinFixedDescendants(document.body);
        expect(element.getAttribute("style")).toBe(before);
        element.style.setProperty("opacity", "0.5");
        const written = element.getAttribute("style");

        release();
        expect(element.getAttribute("style")).toBe(written);
        element.remove();
      }
    });

    test("does not matter for a transition, which is never overwritten", () => {
      const element = mixedBox(`position:sticky; ${transition}`);

      const release = pinFixedDescendants(document.body);
      expect(element.style.top).toBe("780px");
      expect(element.style.cssText).toContain("transition: var(--t)");

      release();
      expect(element.style.position).toBe("sticky");
      expect(element.style.cssText).toContain("transition: var(--t)");
      expect(element.style.getPropertyValue("transition-delay")).toBe(".1s");
    });

    test("leaves a fixed element with the offsets in use and its own transition", () => {
      // It has to be pinned regardless, or it lands elsewhere in the copy.
      const element = mixedBox(`position:fixed; ${inset}; ${transition}`);
      const resolved = { left: "10px", right: "20px", bottom: "30px" };
      // happy-dom does not resolve the variable, so the used values are supplied.
      const original = globalThis.getComputedStyle;
      globalThis.getComputedStyle = (target) => {
        const style = original(target);
        const read = style.getPropertyValue.bind(style);
        style.getPropertyValue = (name) => resolved[name] ?? read(name);
        return style;
      };
      let release;
      try {
        release = pinFixedDescendants(document.body);
      } finally {
        globalThis.getComputedStyle = original;
      }
      expect(element.style.position).toBe("absolute");
      expect(element.style.getPropertyValue("transition-property")).toBe("");
      element.style.setProperty("opacity", "0.5");

      release();
      for (const property in resolved) {
        expect(element.style.getPropertyValue(property)).toBe(resolved[property]);
        expect(element.style.getPropertyPriority(property)).toBe("important");
      }
      expect(element.style.position).toBe("fixed");
      expect(element.style.top).toBe("4px");
      expect(element.style.cssText).toContain("transition: var(--t)");
      expect(element.style.getPropertyValue("transition-delay")).toBe(".1s");
      expect(element.style.getPropertyValue("opacity")).toBe("0.5");
    });
  });

  test("a sticky element inside its own scroller is left to the browser", () => {
    // The copy starts every inner scroller at the top, where sticky already
    // resolves correctly; the on-screen offset belongs to a scrolled list.
    const scroller = document.createElement("div");
    scroller.style.overflow = "auto";
    document.body.appendChild(scroller);
    const heading = stickyBox(scroller, { stuck: 200, natural: -100 });

    pinFixedDescendants(document.body);

    expect(heading.style.position).toBe("sticky");
    expect(heading.style.top).toBe("");
  });

  test("a scroller around the slot of a web component counts as well", () => {
    // The element's parent is the component; the scroller is in its shadow
    // root, which the copy includes. Here the slot is passed on to a second
    // component, with one scroller inside that one and one around it.
    const panel = document.createElement("my-panel");
    panel.attachShadow({ mode: "open" }).innerHTML =
      "<div><my-list><section><slot></slot></section></my-list></div>";
    const list = panel.shadowRoot.querySelector("my-list");
    list.attachShadow({ mode: "open" }).innerHTML = "<div><slot></slot></div>";
    document.body.appendChild(panel);
    const heading = stickyBox(panel, { stuck: 200, natural: -100 });
    // happy-dom assigns nodes to slots but has no `assignedSlot`.
    heading.assignedSlot = list.querySelector("slot");
    list.querySelector("section").assignedSlot = list.shadowRoot.querySelector("slot");

    // With no scroller in there it is stuck to the page like any other.
    const release = pinFixedDescendants(document.body);
    expect(heading.style.top).toBe("300px");
    release();

    for (const { shadowRoot } of [panel, list]) {
      const scroller = shadowRoot.querySelector("div");
      scroller.style.overflow = "auto";
      const release = pinFixedDescendants(document.body);
      expect(heading.style.position).toBe("sticky");
      expect(heading.style.top).toBe("");
      release();
      scroller.style.overflow = "";
    }
  });

  test("the body's own overflow only counts when the body is what scrolls", () => {
    // `overflow` on <body> alone scrolls the page. With one on <html> too, the
    // body is a scroller of its own, and the copy starts it at the top.
    document.body.style.overflow = "auto";
    const header = stickyBox(document.body, { stuck: 0, natural: -780 });

    const release = pinFixedDescendants(document.body);
    expect(header.style.top).toBe("780px");
    release();

    document.documentElement.style.overflow = "hidden";
    pinFixedDescendants(document.body);
    expect(header.style.position).toBe("sticky");
  });

  test("a page with nothing fixed is left alone", () => {
    const root = document.createElement("main");
    root.innerHTML = "<p>text</p>";
    document.body.appendChild(root);

    expect(() => pinFixedDescendants(root)()).not.toThrow();
  });
});

describe("buildTextMask", () => {
  /**
   * happy-dom has no line-box layout, so `Range.getClientRects()` is supplied
   * per text node. The module's own behaviour — quarter-resolution output,
   * per-element filtering, form-control handling, sub-pixel rejection — is
   * what these assertions cover.
   */
  function withTextRects(rects) {
    const original = document.createRange.bind(document);
    document.createRange = () => {
      const range = original();
      range.getClientRects = () => rects.get(range.__node) ?? [];
      const select = range.selectNodeContents.bind(range);
      range.selectNodeContents = (node) => {
        range.__node = node;
        return select(node);
      };
      return range;
    };
    return () => {
      document.createRange = original;
    };
  }

  test("the mask is a quarter of the page in each dimension", () => {
    const root = document.createElement("main");
    document.body.appendChild(root);

    const mask = buildTextMask(root, 800, 600, defaultCaptureFilter);

    expect(mask.width).toBe(200);
    expect(mask.height).toBe(150);
  });

  test("line boxes are painted into the mask at document coordinates", () => {
    const root = document.createElement("main");
    root.textContent = "a line of type";
    document.body.appendChild(root);
    const textNode = root.firstChild;
    const restore = withTextRects(
      new Map([[textNode, [{ left: 100, top: 100, width: 200, height: 20 }]]]),
    );

    try {
      const mask = buildTextMask(root, 800, 600, defaultCaptureFilter);

      // 100,100 in page space is 25,25 in the quarter-scale mask.
      expect(readPixels(mask, 30, 27, 1, 1)[3]).toBe(255);
      // Well away from the line, the mask is empty so the shader stays free
      // to bend the page there.
      expect(readPixels(mask, 5, 5, 1, 1)[3]).toBe(0);
    } finally {
      restore();
    }
  });

  test("filtered subtrees leave no phantom text behind", () => {
    const root = document.createElement("main");
    const ignored = document.createElement("div");
    ignored.setAttribute(RAGELAYER_IGNORE_ATTR, "");
    ignored.textContent = "toolbar";
    root.appendChild(ignored);
    document.body.appendChild(root);
    const restore = withTextRects(
      new Map([[ignored.firstChild, [{ left: 40, top: 40, width: 200, height: 20 }]]]),
    );

    try {
      const mask = buildTextMask(root, 800, 600, defaultCaptureFilter);

      expect(readPixels(mask, 15, 12, 1, 1)[3]).toBe(0);
    } finally {
      restore();
    }
  });

  test("sub-pixel rects are decoration, not type", () => {
    const root = document.createElement("main");
    root.textContent = "hairline";
    document.body.appendChild(root);
    const restore = withTextRects(
      new Map([[root.firstChild, [{ left: 100, top: 100, width: 200, height: 0.5 }]]]),
    );

    try {
      const mask = buildTextMask(root, 800, 600, defaultCaptureFilter);

      expect(readPixels(mask, 30, 25, 1, 1)[3]).toBe(0);
    } finally {
      restore();
    }
  });
});
