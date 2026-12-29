import { afterEach, describe, expect, test } from "bun:test";
import { defaultCaptureFilter, MAX_CAPTURE_HEIGHT } from "../src/capture.ts";
import { CaptureController } from "../src/capture-controller.ts";
import { ContentLayer } from "../src/content.ts";
import { LiveContentSource } from "../src/live.ts";
import { Overlay } from "../src/overlay.ts";
import { makeCanvas, setViewport, stubRect } from "./support/dom.mjs";

/**
 * The controller's job is to be the thing that never breaks the toy: whichever
 * way rasterization fails, RageLayer has to keep working in overlay mode
 * and say so. These drive it directly, without an engine around it.
 *
 * The rasterizers themselves are browser-only — html-to-image needs a real SVG
 * image decode, `drawElementImage` needs Chrome behind a flag — so what is
 * asserted here is the surrounding decision-making: status reporting, fallback,
 * content-mode entry and exit, and the reflow guard.
 */

const WIDTH = 400;
const HEIGHT = 600;

const overlays = [];

function makeOverlay() {
  const overlay = new Overlay({ zIndex: 1, reducedMotion: true, desynchronizedFx: true });
  overlay.mount(document.body);
  overlay.resize(WIDTH, HEIGHT, 1);
  overlays.push(overlay);
  return overlay;
}

/** A controller plus a record of everything it told its host. */
function makeController(settings = {}) {
  setViewport(WIDTH, Math.min(HEIGHT, 768), HEIGHT);
  const overlay = makeOverlay();
  const events = { statuses: [], errors: [], elements: [], landed: 0, settled: [] };
  const host = {
    overlay,
    docSize: () => ({ width: WIDTH, height: HEIGHT }),
    refreshBand: () => ({ y0: 0, y1: HEIGHT }),
    onElements: (elements) => events.elements.push(elements),
    onStatusChange: () => events.statuses.push(controller.captureStatus),
    onError: (scope, message, cause) => events.errors.push({ scope, message, cause }),
    hasCheckpoints: () => false,
    onCaptureLanded: () => {
      events.landed++;
    },
    onCaptureSettled: (ms) => events.settled.push(ms),
  };
  const controller = new CaptureController(host, {
    root: document.body,
    mode: "snapshot",
    liveRefreshMs: 0,
    harvestElements: false,
    physics: true,
    textMask: false,
    filter: () => true,
    surface: undefined,
    ...settings,
  });
  return { controller, host, overlay, events };
}

function makeLayer(height = HEIGHT) {
  const layer = new ContentLayer();
  layer.adopt(makeCanvas(WIDTH, height, "#3d6fb5"), WIDTH, height);
  return layer;
}

/** Append a laid-out element to the page, `top` px down the document. */
function addBlock(top, { parent = document.body, height = 100, style = "" } = {}) {
  const block = document.createElement("div");
  block.style.cssText = style;
  stubRect(block, { x: 0, y: top - window.scrollY, width: WIDTH, height });
  parent.append(block);
  return block;
}

/** A controller whose page reaches past the capture cap, ready to enter content mode. */
function makeTallController() {
  const setup = makeController();
  setup.host.docSize = () => ({ width: WIDTH, height: MAX_CAPTURE_HEIGHT });
  setup.controller.install(makeLayer(MAX_CAPTURE_HEIGHT));
  return setup;
}

/**
 * Have an absolute element say that it is placed against the page. happy-dom does not
 * say, and then its parent is taken for it. Read from its type, as a form's fields can
 * shadow what is on the element itself.
 */
function placeInPage(element) {
  const type = Object.create(Object.getPrototypeOf(element), {
    offsetParent: { value: document.body },
  });
  return Object.setPrototypeOf(element, type);
}

/** Run `start` as if this browser had `drawElementImage`. */
function withLiveCapture(start) {
  const real = globalThis.CanvasRenderingContext2D;
  globalThis.CanvasRenderingContext2D = class {
    drawElementImage() {}
  };
  try {
    return start();
  } finally {
    globalThis.CanvasRenderingContext2D = real;
  }
}

const visibilityOf = (element) => getComputedStyle(element).visibility;

/**
 * Long enough for the controller to have seen what the page restyled. On a stalled
 * machine its timers fire together with this one, so give it the next frame as well.
 */
const restyled = () =>
  new Promise((resolve) => setTimeout(() => window.requestAnimationFrame(resolve), 300));

afterEach(() => {
  for (const overlay of overlays) overlay.dispose();
  overlays.length = 0;
  document.body.replaceChildren();
  document.body.style.visibility = "";
  // Test files share the body, where a stub left behind hides the prototype's method.
  delete document.body.getAnimations;
});

describe("CaptureController", () => {
  // html-to-image keeps the root and asks about each child before cloning it.
  // Record that walk at the snapshot boundary without relying on SVG decode.
  async function snapshot(root, filter = defaultCaptureFilter) {
    const { controller, events } = makeController({ root, filter });
    const layer = makeLayer();
    const kept = [];
    layer.capture = async (node, _width, _height, include) => {
      function visit(parent) {
        for (const child of parent.childNodes) {
          if (!include(child)) continue;
          kept.push(child);
          visit(child);
        }
      }
      visit(node);
    };
    controller.install(layer);
    await controller.capture();
    controller.dispose();
    expect(events.errors).toEqual([]);
    return kept;
  }

  test("form controls cannot mask the capture root's selector methods", async () => {
    const root = document.createElement("form");
    root.innerHTML =
      '<input name="querySelector"><input name="querySelectorAll"><div style="display:none"><span>Hidden</span></div>';
    // Simulate the HTMLFormElement named properties in browsers.
    for (const input of root.children) {
      if (input.name) Object.defineProperty(root, input.name, { value: input });
    }
    document.body.append(root);
    expect(await snapshot(root)).toContain(root.firstElementChild);
  });

  test("only the default snapshot skips plain content inside display:none containers", async () => {
    const root = document.createElement("main");
    root.innerHTML = `<section style="display:none">text<div><b>Row</b></div></section><aside data-ragelayer-ignore></aside>`;
    document.body.append(root);
    const box = root.firstElementChild;
    const row = box.firstElementChild;
    expect(await snapshot(root)).toEqual([box]);
    expect(defaultCaptureFilter(row)).toBe(true);
    expect(await snapshot(root, (node) => defaultCaptureFilter(node))).toContain(row);

    box.hidden = true;
    box.style.display = "block";
    expect(await snapshot(root)).toContain(row);
    box.hidden = false;
    box.style.visibility = "hidden";
    row.style.visibility = "visible";
    expect(await snapshot(root)).toContain(row);
  });

  test("snapshot keeps references, resources and special content in hidden branches", async () => {
    const root = document.createElement("main");
    document.body.append(root);
    for (const content of [
      '<span id="target">label</span>',
      '<svg><defs id="symbol"></defs></svg>',
      '<span style="background-image:url(/tile.png)">tile</span>',
      '<span style="font-family:monospace">code</span>',
      "<select><option>choice</option></select>",
      "<slot></slot>",
    ]) {
      root.innerHTML = `<div style="display:none"><b>Row</b>${content}</div>`;
      expect(await snapshot(root)).toContain(root.querySelector("b"));
    }
  });

  test("hidden tables, dialogs and forms keep their containers and recheck display", async () => {
    const root = document.createElement("main");
    document.body.append(root);
    for (const markup of [
      "<table><caption>Sales</caption><colgroup><col></colgroup>" +
        "<thead><tr><th>Price</th></tr></thead><tbody><tr><td>10</td></tr></tbody>" +
        "<tfoot><tr><td>Total</td></tr></tfoot></table>",
      "<dialog><div><b>Pending</b></div></dialog>",
      "<form><span>Pending</span></form>",
    ]) {
      root.innerHTML = markup;
      const box = root.firstElementChild;
      const row = box.firstElementChild;
      box.style.display = "none";
      expect(await snapshot(root)).toEqual([box]);
      expect(await snapshot(root, (node) => defaultCaptureFilter(node))).toContain(row);
      if (box.localName === "dialog") {
        box.setAttribute("open", "");
        expect(await snapshot(root)).toContain(row);
        box.removeAttribute("open");
      }
      box.style.display = "block";
      expect(await snapshot(root)).toContain(row);
    }
  });

  test("hidden forms retain controls, reference targets and copied styles", async () => {
    const root = document.createElement("main");
    document.body.append(root);
    for (const content of [
      '<input type="hidden">',
      '<span id="error">Required</span>',
      '<a name="target">Link</a>',
      "<style>form:empty { color: red }</style>",
    ]) {
      root.innerHTML = `<form style="display:none"><b>Row</b>${content}</form>`;
      expect(await snapshot(root)).toContain(root.querySelector("b"));
    }
  });

  test("hidden article cards and code listings skip only plain content", async () => {
    const root = document.createElement("main");
    document.body.append(root);
    for (const markup of [
      "<section><article><h2>Balance</h2><time>2026</time></article></section>",
      "<pre><code><span>const</span> x = 1;</code></pre>",
    ]) {
      root.innerHTML = markup;
      const box = root.firstElementChild;
      const child = box.firstElementChild;
      box.style.display = "none";
      expect(await snapshot(root)).toEqual([box]);
      expect(await snapshot(root, (node) => defaultCaptureFilter(node))).toContain(child);
      root.dir = "auto";
      expect(await snapshot(root)).toContain(child);
      root.removeAttribute("dir");
      for (const attr of ["id", "name", "is"]) {
        child.setAttribute(attr, "custom-item");
        expect(await snapshot(root)).toContain(child);
        child.removeAttribute(attr);
      }
      box.style.display = "block";
      expect(await snapshot(root)).toContain(child);
    }
  });

  test("unverified closed details and datalists keep their children", async () => {
    const root = document.createElement("main");
    root.innerHTML = `<details><summary>More</summary><div>Expandable</div></details>
      <input type="range" list="ticks"><datalist id="ticks"><option value="20"></option></datalist>`;
    document.body.append(root);
    const kept = await snapshot(root);
    for (const child of root.querySelectorAll("summary, div, option")) {
      expect(kept).toContain(child);
    }
  });

  test("a closed disclosure needs a retained summary and plain, independent rows", async () => {
    const root = document.createElement("main");
    document.body.append(root);
    const original = globalThis.getComputedStyle;
    const css = Object.getOwnPropertyDescriptor(globalThis, "CSS");
    // Supply the native disclosure styles that happy-dom does not implement.
    globalThis.getComputedStyle = (node, pseudo) => {
      if (node !== root && !node.closest("details")) return original(node, pseudo);
      if (pseudo === "::details-content") {
        return { contentVisibility: "hidden", display: "block", height: "0px" };
      }
      if (pseudo) return { content: "none" };
      return {
        display: node.localName === "summary" ? "list-item" : "block",
        position: "static",
        counterIncrement: node.style.counterIncrement || "none",
        counterSet: "none",
        counterReset: "none",
        fontFamily: "sans-serif",
      };
    };
    try {
      const label = "<summary>More</summary>";
      function setup(before, after = "") {
        root.innerHTML = `<details>${before}<div>Row</div>${after}</details>`;
        return root.querySelector("div");
      }
      const row = setup(label);
      expect(await snapshot(root)).not.toContain(row);
      expect(await snapshot(root, (node) => defaultCaptureFilter(node))).toContain(row);
      row.parentElement.open = true;
      expect(await snapshot(root)).toContain(row);

      const table = "<table><tr><td>Row</td></tr></table>";
      setup(label, table);
      const summary = root.querySelector("summary");
      const cell = root.querySelector("td");
      const closed = await snapshot(root);
      expect(closed).not.toContain(cell);
      expect(closed).toContain(summary.firstChild);
      expect(await snapshot(root, (node) => defaultCaptureFilter(node))).toContain(cell);
      root.firstElementChild.open = true;
      expect(await snapshot(root)).toContain(cell);

      for (const fallback of [
        ["<summary data-ragelayer-ignore>More</summary>"],
        ["", label],
        [label, label],
        [label, "<details>Nested</details>"],
        [label, "<input>"],
        [label, `<details>${label}${table}</details>`],
        [label, '<table><tr><td id="target">Row</td></tr></table>'],
        [label, '<table><tr style="counter-increment:row"><td>Row</td></tr></table>'],
        [label, "<table><tr><td><input></td></tr></table>"],
        [label, `<article>${table}</article>`],
        [label, "<table><tr><td><code>Row</code></td></tr></table>"],
        [label, "<article>Card</article>"],
        [label, "<h2>Title</h2>"],
        [label, "<time>2026</time>"],
        [label, "<code>value</code>"],
        [label, "<style></style>"],
        [label, '<span style="counter-increment:chapter"></span>'],
      ]) {
        const kept = setup(...fallback);
        expect(await snapshot(root)).toContain(kept);
      }
      // happy-dom returns a new CSS object on each access.
      Object.defineProperty(globalThis, "CSS", {
        configurable: true,
        value: { supports: () => false },
      });
      const unsupported = setup(label);
      expect(await snapshot(root)).toContain(unsupported);
    } finally {
      globalThis.getComputedStyle = original;
      Object.defineProperty(globalThis, "CSS", css);
    }
  });

  test("copied styles and shadow trees can depend on hidden children elsewhere", async () => {
    const root = document.createElement("main");
    root.innerHTML = `<div style="display:none"><span>Row</span></div><section></section>`;
    document.body.append(root);
    const row = root.querySelector("span");
    const host = root.lastElementChild;
    host.innerHTML = "<style>main:has(div:empty) { color: red !important }</style>";
    expect(await snapshot(root)).toContain(row);
    host.replaceChildren();
    host.attachShadow({ mode: "open" }).innerHTML = "<slot></slot>";
    expect(await snapshot(root)).toContain(row);
  });

  test("starts idle with no content", () => {
    const { controller } = makeController();
    expect(controller.captureStatus).toBe("idle");
    expect(controller.content).toBeNull();
    expect(controller.liveUnavailable).toBe(false);
  });

  test("records up front that live was asked for and is unavailable", () => {
    // happy-dom has no `drawElementImage`, which is the case this reports: the
    // toolbar needs to say *why* it ended up in snapshot mode.
    const { controller } = makeController({ mode: "live" });
    expect(controller.liveUnavailable).toBe(true);
  });

  test("an installed layer becomes the content and sits under the damage canvas", () => {
    const { controller, overlay } = makeController();
    const layer = makeLayer();
    controller.install(layer);

    expect(controller.content).toBe(layer);
    expect(overlay.container.contains(layer.canvas)).toBe(true);
    expect(overlay.damageCanvas.previousElementSibling).toBe(layer.canvas);
    layer.dispose();
  });

  test("installing null clears the content", () => {
    const { controller } = makeController();
    const layer = makeLayer();
    controller.install(layer);
    controller.install(null);
    expect(controller.content).toBeNull();
    layer.dispose();
  });

  test("a layer that never captured is not content", () => {
    const { controller } = makeController();
    // `ready` only goes true once a raster has been adopted.
    controller.install(new ContentLayer());
    expect(controller.content).toBeNull();
  });

  test("a failed capture falls back to overlay mode and reports it", async () => {
    const { controller, events } = makeController();
    // No rasterizer here, so this exercises the failure path the toy is built
    // to survive: report, drop the layer, stay usable.
    await controller.capture();

    expect(controller.captureStatus).toBe("idle");
    expect(controller.content).toBeNull();
    expect(events.statuses[0]).toBe("capturing");
    expect(events.errors.map((e) => e.scope)).toContain("capture");
    // Settled fires either way, so the engine can always stop its spinner.
    expect(events.settled).toHaveLength(1);
    expect(events.settled[0]).toBeGreaterThanOrEqual(0);
    expect(events.landed).toBe(0);
  });

  test("concurrent capture calls collapse into one attempt", async () => {
    const { controller, events } = makeController();
    await Promise.all([controller.capture(), controller.capture()]);
    expect(events.settled).toHaveLength(1);
  });

  test("dispose releases snapshot pins immediately and a late failure leaves host edits alone", async () => {
    const root = document.createElement("main");
    const header = stubRect(document.createElement("header"), { width: WIDTH, height: 40 });
    const button = stubRect(document.createElement("button"), { width: 50, height: 50 });
    header.style.position = "sticky";
    button.style.position = "fixed";
    root.append(header, button);
    document.body.append(root);
    const positions = () => [header.style.position, button.style.position];
    let during;
    let after;
    const { controller } = makeController({
      root,
      // The rasterizer calls the filter while cloning, before its promise settles.
      filter() {
        during = positions();
        button.remove();
        controller.dispose();
        after = positions();
        header.style.top = "9px";
        button.style.bottom = "17px";
        throw new Error("snapshot failed after disposal");
      },
    });

    await controller.capture();
    expect(during).toEqual(["relative", "absolute"]);
    expect(after).toEqual(["sticky", "fixed"]);
    expect(header.style.top).toBe("9px");
    expect(button.style.bottom).toBe("17px");
  });

  test("harvesting is skipped when physics is off", async () => {
    const { controller, events } = makeController({ harvestElements: true, physics: false });
    await controller.capture();
    expect(events.elements).toHaveLength(0);
  });

  test("harvesting reports the page's furniture when both flags are on", async () => {
    const heading = document.createElement("h1");
    heading.textContent = "Destroy me";
    document.body.appendChild(heading);
    const { controller, events } = makeController({ harvestElements: true, physics: true });
    await controller.capture();
    // The harvest runs before rasterization, so it happens even though the
    // capture itself goes on to fail in this environment.
    expect(events.elements).toHaveLength(1);
    expect(Array.isArray(events.elements[0])).toBe(true);
  });

  test("entering content mode hides the root, and exiting puts it back", () => {
    document.body.style.visibility = "visible";
    const { controller, overlay } = makeController();
    controller.install(makeLayer());
    // `capture()` is what normally enters content mode; drive the exit path
    // directly, which is what `pagehide` and `dispose` both use.
    controller.exitContentMode();
    expect(overlay.voidLayer.style.display).toBe("none");
    expect(document.body.style.visibility).toBe("visible");
  });

  test("refresh is a no-op outside live mode", async () => {
    const { controller, events } = makeController();
    controller.install(makeLayer());
    await controller.refresh();
    expect(events.errors).toHaveLength(0);
  });

  test("a reflow to the same size does not re-capture", () => {
    const { controller, events } = makeController();
    controller.install(makeLayer());
    controller.recaptureAfterReflow();
    expect(events.statuses).toHaveLength(0);
  });

  test("a reflow to a different size tears the capture down and starts over", () => {
    const { controller, host, events } = makeController();
    controller.install(makeLayer());
    host.docSize = () => ({ width: WIDTH, height: HEIGHT * 2 });
    controller.recaptureAfterReflow();
    expect(events.statuses[0]).toBe("capturing");
  });

  test("a resize during the capture is captured again before it lands", async () => {
    const { controller, host, events } = makeController();
    const widths = [];
    controller.rasterize = async (layer, geometry) => {
      widths.push(geometry.width);
      if (widths.length === 1) host.docSize = () => ({ width: WIDTH / 2, height: HEIGHT });
      layer.adopt(makeCanvas(geometry.width, HEIGHT, "#3d6fb5"), geometry.width, HEIGHT);
      return false;
    };
    await controller.capture();

    expect(widths).toEqual([WIDTH, WIDTH / 2]);
    expect(controller.content.width).toBe(WIDTH / 2);
    // Anyone awaiting readiness hears about the finished capture only.
    expect(events.statuses).toEqual(["capturing", "snapshot"]);
    expect(events.landed).toBe(1);
  });

  test("a page that never stops resizing still opens", async () => {
    const { controller, host } = makeController();
    let height = HEIGHT;
    host.docSize = () => ({ width: WIDTH, height: height++ });
    controller.rasterize = async (layer, geometry) => {
      layer.adopt(makeCanvas(WIDTH, geometry.height, "#3d6fb5"), WIDTH, geometry.height);
      return false;
    };
    await controller.capture();
    expect(controller.captureStatus).toBe("snapshot");
  });

  describe("the snapshot of a positioned body", () => {
    const RealImage = globalThis.Image;
    const { style } = document.body;
    afterEach(() => {
      globalThis.Image = RealImage;
      document.body.removeAttribute("style");
      document.documentElement.removeAttribute("style");
    });

    test("moving the body at the same document size replaces the snapshot once", async () => {
      const { controller, overlay } = makeController();
      const positions = [];
      controller.rasterize = async (layer) => {
        positions.push(overlay.bodyAt.x);
        layer.adopt(makeCanvas(WIDTH, HEIGHT, "#3d6fb5"), WIDTH, HEIGHT);
        return false;
      };
      overlay.bodyAt = { x: 0, y: 0 };
      await controller.capture();
      overlay.bodyAt = { x: 100, y: 0 };
      controller.recaptureAfterReflow();
      await Promise.resolve();
      overlay.bodyAt = { x: 100, y: 0 };
      controller.recaptureAfterReflow();
      expect(positions).toEqual([0, 100]);
    });

    test("moving the body preserves snapshot damage and checkpoints", async () => {
      const { controller, overlay, events, host } = makeController();
      controller.rasterize = async (layer) => {
        layer.adopt(makeCanvas(WIDTH, HEIGHT, "#3d6fb5"), WIDTH, HEIGHT);
        return false;
      };
      overlay.bodyAt = { x: 0, y: 0 };
      await controller.capture();
      const layer = controller.content;
      layer.ctx.clearRect(0, 0, 20, 20);
      layer.markSurface(10, 10, 10);
      overlay.bodyAt = { x: 100, y: 0 };
      controller.recaptureAfterReflow();
      await Promise.resolve();
      expect(layer.ctx.getImageData(10, 10, 1, 1).data[3]).toBe(0);
      layer.restoreAll();
      host.hasCheckpoints = () => true;
      controller.recaptureAfterReflow();
      await Promise.resolve();
      expect(events.landed).toBe(1);
    });

    /**
     * Red page material at x=220, under a fixed box covering x=200 to x=300.
     * Moves the body right by 100px and says whether the red was left behind,
     * and whether it is where the body took it.
     */
    async function moveUnder(boxes, settings) {
      const { controller, overlay, host } = makeController(settings);
      controller.rasterize = async (layer) => {
        const page = makeCanvas(WIDTH, HEIGHT, "#ffffff");
        const ctx = page.getContext("2d");
        ctx.fillStyle = "#ff0000";
        ctx.fillRect(220, 0, 20, 40);
        layer.adopt(page, WIDTH, HEIGHT);
        return false;
      };
      for (const box of boxes) stubRect(box, { x: 200, y: 0, width: 100, height: 40 });
      host.hasCheckpoints = () => true;
      overlay.bodyAt = { x: 0, y: 0 };
      await controller.capture();
      overlay.bodyAt = { x: 100, y: 0 };
      overlay.originX = 100;
      controller.recaptureAfterReflow();
      const { ctx, dpr } = controller.content;
      const red = (x) => ctx.getImageData(x * dpr, 20 * dpr, 1, 1).data[1] === 0;
      return [red(230), red(330)];
    }

    test.each([
      ["header", "", true],
      ["nav", "<span></span>", true],
      ["x-logo", "", false],
      ["img", "", false],
      ["header", "<svg></svg>", false],
      ["header", "Title", false],
    ])("moves the page under a fixed <%s>%s: %p", async (tag, contents, moves) => {
      const box = document.createElement(tag);
      box.style.cssText = "position:fixed;background-color:rgba(0, 0, 0, 0)";
      box.innerHTML = contents;
      document.body.append(box);
      const boxes = [box, ...box.children].filter(({ tagName }) => tagName !== "SPAN");
      expect(await moveUnder(boxes)).toEqual([!moves, moves]);
    });

    test("moves the page under a fixed box the host left out of the picture", async () => {
      document.body.innerHTML =
        '<div class="out"><div style="position:fixed;background-color:blue"></div></div>';
      const filter = (node) => node.className !== "out";
      const box = document.body.firstElementChild.firstElementChild;
      expect(await moveUnder([box])).toEqual([true, false]);
      expect(await moveUnder([box], { filter })).toEqual([false, true]);
    });

    // By the time the body moves, the whole page is hidden behind its copy.
    test.each([
      ["a hidden dialog", "visibility:hidden", "", true],
      ["a dialog in a faded out wrapper", "opacity:0", "", true],
      ["a visible button in a hidden dialog", "visibility:hidden", "visibility:visible", false],
      ["an open dialog", "", "", false],
    ])("%s covers what the page showed: %p %p %p", async (_, outer, inner, moves) => {
      document.body.innerHTML =
        `<div style="${outer}"><div style="position:fixed;${outer.includes("opacity") ? "" : outer}">` +
        `<button style="background-color:blue;${inner}"></button></div></div>`;
      const [button] = document.body.querySelectorAll("button");
      expect(await moveUnder([button.parentElement, button])).toEqual([!moves, moves]);
    });

    /** The style the copied body has in the picture handed to the browser. */
    async function copied(bodyAt, meanwhile = () => {}) {
      const { controller, overlay } = makeController({ filter: defaultCaptureFilter });
      overlay.bodyAt = bodyAt;
      let svg = "";
      globalThis.Image = class {
        set src(url) {
          svg = decodeURIComponent(url);
          this.onerror(new Error("nothing decodes a picture here"));
        }
      };
      const captured = controller.capture();
      meanwhile();
      await captured;
      const copy = document.createElement("div");
      copy.style.cssText = /<body[^>]* style="([^"]*)"/.exec(svg)[1];
      return copy.style;
    }

    // The body's own box is not what scrolls such a page. Left on the copy, its
    // overflow gives it a scrollbar, which covers the right side of the page.
    test("is not clipped when it hides its overflow", async () => {
      style.overflow = "hidden auto";
      expect((await copied({ x: 0, y: 21 })).overflow).toBe("visible");
      expect((await copied(null)).overflow).toBe("hidden auto");
    });

    test("keeps a heading's margin inside when <html> is a flex container", async () => {
      style.display = "block";
      expect((await copied({ x: 8, y: 8 })).display).toBe("block");
      document.documentElement.style.display = "flex";
      expect((await copied({ x: 8, y: 8 })).display).toBe("flow-root");
      expect((await copied(null)).display).toBe("block");
    });

    // `bodyAt` already has the body's own offset in it. Left on the copy, it would
    // move the page a second time inside its picture.
    test("keeps no offset of its own", async () => {
      Object.assign(style, { position: "relative", left: "250px" });
      stubRect(document.body, { x: 250, y: 0, width: 400, height: HEIGHT });
      try {
        const copy = await copied({ x: 250, y: 0 });
        expect(copy.inset).toBe("auto");
        expect([copy.insetInline, copy.insetBlock]).toEqual(["", ""]);
        // Counted as a margin, so that a menu left of the body is in the picture.
        expect([copy.marginTop, copy.marginLeft]).toEqual(["0px", "250px"]);

        // `top` counts as one too, along with a first heading's 21px.
        Object.assign(style, { left: "0px", top: "50px" });
        stubRect(document.body, { x: 0, y: 71, width: 400, height: HEIGHT });
        expect((await copied({ x: 0, y: 71 })).marginTop).toBe("71px");

        // Anywhere the overlay was not moved, the picture stays as it was.
        expect((await copied(null)).top).toBe("50px");
      } finally {
        for (const property of ["getBoundingClientRect", "offsetWidth", "offsetHeight"]) {
          Reflect.deleteProperty(document.body, property);
        }
      }
    });

    // Chrome reports the `auto` margins of a body with the overlay in it as 0px
    // or as what they are, by which of the two it laid out last.
    test("keeps the margin it was measured with", async () => {
      stubRect(document.body, { x: 100, y: 0, width: 200, height: HEIGHT });
      try {
        for (const [measured, later] of [
          ["0px", "100px"],
          ["100px", "0px"],
        ]) {
          style.marginLeft = measured;
          const copy = await copied({ x: 100, y: 0 }, () => {
            style.marginLeft = later;
          });
          // Written out for the picture, `margin-inline` comes after `margin`.
          expect([copy.marginLeft, copy.marginInline]).toEqual([measured, measured]);
        }
      } finally {
        for (const property of ["getBoundingClientRect", "offsetWidth", "offsetHeight"]) {
          Reflect.deleteProperty(document.body, property);
        }
      }
    });
  });

  test("dispose stops everything and reports idle", async () => {
    const { controller, events } = makeController();
    controller.install(makeLayer());
    controller.dispose();

    expect(controller.content).toBeNull();
    expect(controller.contentRoot).toBeNull();
    expect(controller.captureStatus).toBe("idle");
    // A capture requested after disposal never starts.
    const before = events.settled.length;
    await controller.capture();
    expect(events.settled).toHaveLength(before);
  });
});

describe("content below the capture cap", () => {
  const BELOW = MAX_CAPTURE_HEIGHT + 500;

  test("stays visible while the copy covers the rest, and is put back on exit", () => {
    const { controller } = makeTallController();
    const article = addBlock(0, { height: MAX_CAPTURE_HEIGHT * 2 });
    const above = addBlock(200, { parent: article });
    const atCap = addBlock(MAX_CAPTURE_HEIGHT, { parent: article });
    const below = addBlock(BELOW, {
      parent: article,
      style: "color: red; visibility: inherit !important",
    });
    const nested = addBlock(BELOW + 10, { parent: below });

    controller.enterContentMode();
    expect(visibilityOf(article)).toBe("hidden");
    expect(visibilityOf(above)).toBe("hidden");
    expect(visibilityOf(atCap)).toBe("visible");
    expect(visibilityOf(below)).toBe("visible");
    // Only the topmost element is touched; the rest inherit from it.
    expect(nested.style.visibility).toBe("");

    controller.exitContentMode();
    expect(atCap.style.visibility).toBe("");
    expect(below.style.getPropertyValue("visibility")).toBe("inherit");
    expect(below.style.getPropertyPriority("visibility")).toBe("important");
    expect(below.style.color).toBe("red");
  });

  test("is found by its place in the document, wherever the page is scrolled", () => {
    const { controller } = makeTallController();
    window.scrollY = BELOW;
    const above = addBlock(BELOW - 1000);
    const below = addBlock(BELOW);
    // Nothing to measure, so its rect says "top of the viewport".
    const unrendered = addBlock(BELOW, { height: 0 });

    controller.enterContentMode();
    expect(above.style.visibility).toBe("");
    expect(below.style.visibility).toBe("visible");
    expect(unrendered.style.visibility).toBe("");
    controller.exitContentMode();
  });

  test("is found inside a web component that starts above the cap", () => {
    const { controller } = makeTallController();
    const app = addBlock(0, { height: MAX_CAPTURE_HEIGHT * 2 });
    const below = addBlock(BELOW, { parent: app.attachShadow({ mode: "open" }) });

    controller.enterContentMode();
    expect(below.style.visibility).toBe("visible");
    controller.exitContentMode();
    expect(below.style.visibility).toBe("");
  });

  test("walks native children even when an ignored widget defines its own children", () => {
    const { controller } = makeTallController();
    const widget = document.createElement("page-widget");
    widget.setAttribute("data-ragelayer-ignore", "");
    widget.style.overflowY = "visible";
    document.body.append(widget);
    const button = addBlock(BELOW, { parent: widget });
    Object.defineProperty(widget, "children", { get: () => null, configurable: true });
    try {
      controller.enterContentMode();
      expect(visibilityOf(button)).toBe("visible");
    } finally {
      delete widget.children;
      controller.dispose();
    }
  });

  test("a failed entry restores the page and removes the opaque backdrop", async () => {
    const { controller, overlay, events } = makeTallController();
    const button = addBlock(BELOW);
    const original = document.body.getAnimations;
    controller.rasterize = async () => false;
    document.body.getAnimations = (options) => {
      if (options?.subtree) throw new Error("animation scan failed");
      return [];
    };
    try {
      await controller.capture();
      expect(events.errors[0].cause.message).toBe("animation scan failed");
      expect(controller.captureStatus).toBe("idle");
      expect(overlay.voidLayer.style.display).toBe("none");
      expect(document.body.style.visibility).toBe("");
      expect(button.style.visibility).toBe("");
    } finally {
      document.body.getAnimations = original;
      controller.dispose();
    }
  });

  test("ignores a custom element's unrelated getAnimations method", () => {
    const { controller } = makeTallController();
    const widget = document.createElement("page-widget");
    widget.setAttribute("data-ragelayer-ignore", "");
    let calls = 0;
    widget.getAnimations = () => {
      calls++;
      return {};
    };
    document.body.append(widget);
    const button = addBlock(BELOW);
    try {
      controller.enterContentMode();
      controller.recaptureAfterReflow();
      expect(calls).toBe(0);
      expect(visibilityOf(button)).toBe("visible");
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
  });

  test("is found in and on a form whose fields shadow its own properties", () => {
    const { controller } = makeTallController();
    // A browser answers `form.children` with the field of that name. happy-dom
    // prefers the built-in, so the shadowing is spelled out.
    const addForm = (top, field, style) => {
      const form = document.createElement("form");
      form.style.cssText = style;
      stubRect(form, { x: 0, y: top, width: WIDTH, height: MAX_CAPTURE_HEIGHT });
      const input = document.createElement("input");
      input.name = field;
      form.append(input);
      document.body.append(form);
      Object.defineProperty(form, field, { value: input });
      expect(form[field]).toBe(input);
      return form;
    };
    addForm(200, "getAnimations", "");
    addForm(200, "getBoundingClientRect", "position: sticky; bottom: auto");
    const booking = addForm(200, "children", "");
    const submit = addBlock(BELOW, { parent: booking });
    const checkout = addForm(200, "shadowRoot", "");
    const pay = addBlock(BELOW, { parent: checkout });
    const below = addForm(BELOW, "style", "color: red; visibility: inherit");
    // Asked what it contains because it clips. It reaches past the cap, so what is there shows.
    const finder = addForm(200, "contains", "overflow: hidden");
    const result = addBlock(BELOW, { parent: finder });

    controller.enterContentMode();
    expect(visibilityOf(submit)).toBe("visible");
    expect(visibilityOf(pay)).toBe("visible");
    expect(visibilityOf(result)).toBe("visible");
    expect(below.getAttribute("style")).toContain("visibility: visible");

    controller.exitContentMode();
    expect(submit.style.visibility).toBe("");
    expect(pay.style.visibility).toBe("");
    expect(result.style.visibility).toBe("");
    expect(below.getAttribute("style")).toContain("visibility: inherit");
    expect(below.getAttribute("style")).toContain("color: red");
  });

  test("rechecks a form when a named field shadows getAttribute", async () => {
    const { controller } = makeTallController();
    const form = document.createElement("form");
    stubRect(form, { x: 0, y: 200, width: WIDTH, height: MAX_CAPTURE_HEIGHT });
    document.body.append(form);
    const button = addBlock(BELOW, { parent: form });
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      form.style.visibility = "hidden";
      // Shadow only during observer delivery. happy-dom itself calls this method for layout.
      Object.defineProperty(form, "getAttribute", {
        configurable: true,
        value: document.createElement("input"),
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      delete form.getAttribute;
      await restyled();
      expect(button.style.visibility).toBe("");
    } finally {
      controller.dispose();
    }
  });

  test("stays hidden where the page itself hides it", () => {
    const { controller } = makeTallController();
    const menu = addBlock(BELOW, { style: "visibility: hidden" });
    const item = addBlock(BELOW + 10, { parent: menu });
    const shown = addBlock(BELOW + 20, { parent: menu, style: "visibility: visible" });

    controller.enterContentMode();
    expect(visibilityOf(menu)).toBe("hidden");
    expect(visibilityOf(item)).toBe("hidden");
    expect(visibilityOf(shown)).toBe("visible");

    controller.exitContentMode();
    expect(menu.style.visibility).toBe("hidden");
    expect(shown.style.visibility).toBe("visible");
  });

  test("keeps an important value of its own ahead of the page's stylesheet", () => {
    const { controller } = makeTallController();
    const sheet = document.createElement("style");
    sheet.textContent = ".invisible { visibility: hidden !important }";
    document.body.append(sheet);
    const block = addBlock(BELOW, { style: "visibility: visible !important" });
    block.className = "invisible";
    expect(visibilityOf(block)).toBe("visible");

    controller.enterContentMode();
    expect(visibilityOf(block)).toBe("visible");
    controller.exitContentMode();
    expect(block.style.getPropertyValue("visibility")).toBe("visible");
    expect(block.style.getPropertyPriority("visibility")).toBe("important");
  });

  test("leaves closed controls to inherit from what is around them", () => {
    const { controller } = makeTallController();
    // Options and what is in a closed menu have no box, so they measure as all zero.
    const addClosed = (parent) => {
      const select = addBlock(0, { parent, style: "overflow-y: visible" });
      select.innerHTML = "<p>English</p><p>Deutsch</p>";
      const menu = addBlock(0, { parent, height: 0, style: "display: none; overflow-y: visible" });
      menu.innerHTML = "<button>Item</button>";
      const inside = [...select.children, ...menu.children];
      for (const el of [menu, ...inside]) el.getClientRects = () => [];
      return { menu, inside };
    };
    const footer = addBlock(BELOW, { style: "overflow-y: visible" });
    const below = addClosed(footer);
    stubRect(below.menu.previousSibling, { y: BELOW, width: WIDTH, height: 30 });
    const above = addClosed(document.body);
    const styles = (els) => els.map((el) => el.style.visibility);

    controller.enterContentMode();
    try {
      expect(styles([below.menu, ...below.inside])).toEqual(["", "", "", ""]);
      expect(below.inside.map(visibilityOf)).toEqual(["visible", "visible", "visible"]);

      // Past the cap, the top of the viewport is below it as well.
      window.scrollY = BELOW;
      stubRect(footer, { width: WIDTH, height: 100 });
      stubRect(below.menu.previousSibling, { width: WIDTH, height: 30 });
      stubRect(above.menu.previousSibling, { y: -BELOW, width: WIDTH, height: 30 });
      controller.recaptureAfterReflow();
      expect(visibilityOf(footer)).toBe("visible");
      expect(styles([...below.inside, ...above.inside])).toEqual(Array(6).fill(""));
      expect(above.inside.map(visibilityOf)).toEqual(["hidden", "hidden", "hidden"]);
    } finally {
      controller.dispose();
    }
  });

  test("does not include what only scrolled there with the viewport", () => {
    const { controller } = makeTallController();
    window.scrollY = BELOW;
    /** A sticky element stuck at the viewport's edge, away from its place in the flow. */
    const addStuck = (flowTop, style) => {
      const stuck = addBlock(BELOW, { style: `position: sticky; ${style}` });
      const atEdge = stuck.getBoundingClientRect();
      const inFlow = { ...atEdge, top: flowTop - window.scrollY };
      stuck.getBoundingClientRect = () => (stuck.style.position === "static" ? inFlow : atEdge);
      return stuck;
    };
    const nav = addBlock(BELOW, { style: "position: fixed" });
    const navLink = addBlock(BELOW, { parent: nav });
    const header = addStuck(0, "top: 0px; bottom: auto");
    const headerLink = addBlock(BELOW, { parent: header });
    // Sticks to the bottom edge, so it rises over the copy from below the cap.
    const buyBar = addStuck(BELOW + 2000, "top: auto; bottom: 0px");
    const heading = addStuck(BELOW - 100, "top: 0px; bottom: auto");

    controller.enterContentMode();
    for (const hidden of [nav, navLink, header, headerLink, buyBar]) {
      expect(visibilityOf(hidden)).toBe("hidden");
    }
    expect(visibilityOf(heading)).toBe("visible");

    controller.exitContentMode();
    for (const block of [nav, header, buyBar, heading]) {
      expect(block.style.visibility).toBe("");
    }
    expect(heading.style.position).toBe("sticky");
    expect(header.style.position).toBe("sticky");
  });

  test("does not bring along a fixed element inside it", () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW);
    const chat = addBlock(200, { parent: footer, style: "position: fixed; visibility: inherit" });
    // Not on screen yet: it has to show up when a click in the footer opens it.
    const dialog = addBlock(0, { parent: footer, height: 0, style: "position: fixed" });
    // Sticky cannot leave the footer.
    const toolbar = addBlock(BELOW + 10, {
      parent: footer,
      style: "position: sticky; bottom: 0px",
    });

    controller.enterContentMode();
    expect(visibilityOf(footer)).toBe("visible");
    expect(visibilityOf(chat)).toBe("hidden");
    expect(visibilityOf(dialog)).toBe("visible");
    expect(visibilityOf(toolbar)).toBe("visible");

    controller.exitContentMode();
    expect(chat.style.visibility).toBe("inherit");
  });

  test("does not bring along what a fixed element with no area of its own holds", () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW);
    const wrap = (parent, style) => addBlock(200, { parent, height: 0, style });
    // Around a button placed against it, as floating buttons often are.
    const corner = wrap(footer, "position: fixed");
    const chat = addBlock(200, { parent: corner, style: "position: absolute" });
    const label = addBlock(210, { parent: chat });
    const help = addBlock(300, { parent: corner, style: "position: fixed" });
    const deep = addBlock(400, { parent: wrap(wrap(corner, "position: fixed"), "") });
    // Follows the viewport as well, though it measures below the cap by now.
    const scrolled = addBlock(BELOW + 10, { parent: corner });
    const toolbar = addBlock(500, { parent: corner, style: "visibility: visible" });
    // Has no box to be fixed, so what is in it is laid out in the footer.
    const contents = wrap(footer, "display: contents; position: fixed");
    const link = addBlock(BELOW + 20, { parent: contents });

    controller.enterContentMode();
    expect([footer, toolbar, link].map(visibilityOf)).toEqual(Array(3).fill("visible"));
    const over = [chat, label, help, deep, scrolled];
    expect(over.map(visibilityOf)).toEqual(Array(5).fill("hidden"));

    controller.exitContentMode();
    for (const block of [footer, corner, ...over, link]) expect(block.style.visibility).toBe("");
    expect(toolbar.style.visibility).toBe("visible");
  });

  test("leaves alone a fixed element inside it that shows itself on a hidden page", () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW);
    // How RageLayer's own toolbars stay up while the page behind them is hidden.
    const style = "position: fixed; visibility: visible";
    const toolbar = addBlock(200, { parent: footer, style });

    controller.enterContentMode();
    expect(visibilityOf(toolbar)).toBe("visible");
    controller.recaptureAfterReflow();
    expect(visibilityOf(toolbar)).toBe("visible");
    controller.exitContentMode();
    expect(toolbar.style.visibility).toBe("visible");
  });

  test("leaves what the browser puts on top of everything visible", async () => {
    const { controller, events } = makeTallController();
    const footer = addBlock(BELOW);
    const header = addBlock(0, { style: "position: fixed" });
    const wrapper = addBlock(0, { height: MAX_CAPTURE_HEIGHT * 2 });
    const shadow = wrapper.attachShadow({ mode: "open" });
    // happy-dom has no top layer, so what is in it is listed here.
    const onTop = new Map();
    const { matches } = Element.prototype;
    Element.prototype.matches = function (selector) {
      return onTop.has(this) ? selector.includes(onTop.get(this)) : matches.call(this, selector);
    };
    const open = (state, parent) => {
      const el = addBlock(200, { parent, style: "position: fixed" });
      const button = addBlock(210, { parent: el, style: "position: absolute" });
      onTop.set(el, state);
      return [el, button];
    };
    try {
      controller.enterContentMode();
      const layer = controller.content;
      const places = [footer, document.body, header, shadow];

      // A hidden modal would still make the rest of the page inert, toolbar included.
      const dialogs = places.flatMap((place) => open(":modal", place));
      for (const dialog of dialogs) dialog.setAttribute("open", "");
      await restyled();
      expect(dialogs.map(visibilityOf)).toEqual(Array(8).fill("visible"));

      // Opening a popover changes no attribute.
      for (const place of places) {
        const popover = open(":popover-open", place);
        popover[0].dispatchEvent(new Event("toggle"));
        await restyled();
        expect(popover.map(visibilityOf)).toEqual(["visible", "visible"]);
      }

      // Going fullscreen resizes the page.
      const videos = places.flatMap((place) => open(":fullscreen", place));
      controller.recaptureAfterReflow();
      expect(videos.map(visibilityOf)).toEqual(Array(8).fill("visible"));

      // Back in the page, they are hidden along with it again.
      onTop.clear();
      controller.recaptureAfterReflow();
      expect([...dialogs, ...videos, header].map(visibilityOf)).toEqual(Array(17).fill("hidden"));
      expect(visibilityOf(footer)).toBe("visible");

      // The page itself going fullscreen puts the copy there too.
      onTop.set(document.body, ":fullscreen");
      controller.recaptureAfterReflow();
      expect([document.body, footer].map(visibilityOf)).toEqual(["hidden", "visible"]);
      expect(controller.content).toBe(layer);
      expect(events.statuses).toHaveLength(0);

      controller.exitContentMode();
      for (const el of [...dialogs, ...videos]) expect(el.style.visibility).toBe("");
      dialogs[0].dispatchEvent(new Event("toggle"));
      await restyled();
      expect(document.body.style.visibility).toBe("");
    } finally {
      controller.dispose();
      Element.prototype.matches = matches;
    }
  });

  test("does not include what a web component slots into a bar", () => {
    const { controller } = makeTallController();
    window.scrollY = BELOW;
    for (const position of ["fixed", "sticky"]) {
      const host = addBlock(BELOW);
      const bar = document.createElement("nav");
      bar.style.cssText = `position: ${position}; top: auto; bottom: 0px`;
      stubRect(bar, { x: 0, y: 0, width: WIDTH, height: 20 });
      bar.append(document.createElement("slot"));
      host.attachShadow({ mode: "open" }).append(bar);
      stubRect(host, { x: 0, y: 200 - window.scrollY, width: WIDTH, height: 20 });
      const link = addBlock(BELOW, { parent: host, height: 20 });

      controller.enterContentMode();
      expect(link.style.visibility).toBe("");
      controller.exitContentMode();
    }
  });

  test("is found where a web component slots it in below the cap", () => {
    const { controller } = makeTallController();
    const host = addBlock(0, { height: MAX_CAPTURE_HEIGHT * 2 });
    host.attachShadow({ mode: "open" }).append(document.createElement("slot"));
    const above = addBlock(200, { parent: host });
    const below = addBlock(BELOW, { parent: host });

    controller.enterContentMode();
    expect(above.style.visibility).toBe("");
    expect(below.style.visibility).toBe("visible");
    controller.exitContentMode();
    expect(below.style.visibility).toBe("");
  });

  test("does not bring along an absolute element placed over the copy", () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW);
    const menu = placeInPage(addBlock(0, { parent: footer, style: "position: absolute" }));
    const nested = addBlock(10, { parent: menu });
    const badge = addBlock(BELOW + 10, { parent: footer, style: "position: absolute" });
    // Scrolled inside the footer: its first rows are clipped, not over the copy.
    const log = addBlock(BELOW + 20, { parent: footer });
    log.scrollTop = 3000;
    const row = addBlock(BELOW + 20 - 3000, { parent: log, style: "position: absolute" });

    controller.enterContentMode();
    expect(visibilityOf(footer)).toBe("visible");
    expect(visibilityOf(menu)).toBe("hidden");
    expect(visibilityOf(nested)).toBe("hidden");
    expect(visibilityOf(badge)).toBe("visible");
    expect(visibilityOf(row)).toBe("visible");

    controller.exitContentMode();
    expect(menu.style.visibility).toBe("");
  });

  test("does not bring along what is moved up over the copy, unless it is clipped", () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW, { style: "overflow-y: visible" });
    const raise = (parent, style) => addBlock(BELOW - 1000, { parent, style });
    const button = raise(footer, "overflow-y: visible; position: relative; top: -1100px");
    const label = raise(button, "overflow-y: visible");
    const card = raise(footer, "overflow-y: visible; transform: translateY(-1100px)");
    // Shows a later slide: the ones before it are cut off, not over the copy.
    const carousel = addBlock(BELOW + 100, { parent: footer, style: "overflow-y: hidden" });
    const slides = raise(carousel, "overflow-y: visible; transform: translateY(-1100px)");
    const slide = raise(slides, "overflow-y: visible; position: relative");
    // Placed against something further out, so the carousel does not cut it off.
    const menu = placeInPage(raise(carousel, "overflow-y: visible; position: absolute"));

    controller.enterContentMode();
    expect([footer, carousel, slides, slide].map(visibilityOf)).toEqual(Array(4).fill("visible"));
    expect([button, label, card, menu].map(visibilityOf)).toEqual(Array(4).fill("hidden"));

    controller.exitContentMode();
    for (const block of [footer, button, card, menu]) expect(block.style.visibility).toBe("");
  });

  test("a clip margin lets a raised button paint over the copy", () => {
    const { controller } = makeTallController();
    const raise = (margin) => {
      const footer = addBlock(BELOW, { style: "overflow-y: clip" });
      footer.style.setProperty("overflow-clip-margin", margin);
      return addBlock(BELOW - 1000, { parent: footer, style: "position: relative" });
    };
    // Chrome names the box as well, unless it is the default one.
    const outside = ["150px", "content-box 150px"].map(raise);
    const cutOff = ["", "0px", "content-box 0px"].map(raise);
    const real = globalThis.getComputedStyle;
    // happy-dom does not compute this property.
    globalThis.getComputedStyle = (el, pseudo) =>
      Object.create(real(el, pseudo), {
        overflowClipMargin: { value: el.style.getPropertyValue("overflow-clip-margin") },
      });
    try {
      controller.enterContentMode();
      expect(outside.map(visibilityOf)).toEqual(Array(2).fill("hidden"));
      expect(cutOff.map(visibilityOf)).toEqual(Array(3).fill("visible"));
    } finally {
      globalThis.getComputedStyle = real;
      controller.dispose();
    }
    expect(outside.map((button) => button.style.visibility)).toEqual(["", ""]);
  });

  test("an absolute SVG can escape a static footer's clipping", () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW, { style: "position:static;overflow-y:hidden" });
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.style.cssText = "position:absolute;top:100px";
    stubRect(svg, { x: 0, y: 100, width: 30, height: 30 });
    footer.append(svg);
    controller.enterContentMode();
    try {
      expect(visibilityOf(footer)).toBe("visible");
      expect(visibilityOf(svg)).toBe("hidden");
    } finally {
      controller.dispose();
    }
    expect(svg.style.visibility).toBe("");
  });

  test("does not include what a box that ends above the cap cuts off", () => {
    const { controller } = makeTallController();
    // happy-dom does not say what an absolute element is placed against.
    const placedIn = new Map();
    Object.defineProperty(HTMLElement.prototype, "offsetParent", {
      configurable: true,
      get() {
        return placedIn.get(this) ?? document.body;
      },
    });
    const log = addBlock(BELOW - 1500, { height: 400, style: "overflow-y: auto" });
    const row = addBlock(BELOW, { parent: log });
    // Reaches past the cap itself, as the rows of a virtual list are placed in it.
    const list = addBlock(BELOW - 1500, {
      parent: log,
      height: 2400,
      style: "overflow-y: visible; position: relative",
    });
    const virtualRow = addBlock(BELOW, { parent: list, style: "position: absolute" });
    placedIn.set(virtualRow, list);
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.style.position = "absolute";
    stubRect(icon, { x: 0, y: BELOW, width: 20, height: 20 });
    virtualRow.append(icon);
    // Placed against the page, so the log does not cut it off.
    const menu = addBlock(BELOW, { parent: log, style: "position: absolute" });

    try {
      controller.enterContentMode();
      expect([row, list, virtualRow, icon].map(visibilityOf)).toEqual(Array(4).fill("hidden"));
      expect(visibilityOf(menu)).toBe("visible");
      controller.exitContentMode();
      for (const block of [row, virtualRow, icon, menu]) expect(block.style.visibility).toBe("");
    } finally {
      delete HTMLElement.prototype.offsetParent;
    }
  });

  test("is found inside a box whose overflow setting cuts nothing off", () => {
    const { controller } = makeTallController();
    // As tall as the screen at most: its overflow is the viewport's.
    document.body.style.overflowY = "auto";
    expect(document.body.getBoundingClientRect().bottom).toBeLessThan(HEIGHT);
    // No box of its own.
    const app = addBlock(0, { height: 0, style: "display: contents; overflow-y: auto" });
    const below = addBlock(BELOW, { parent: app });
    // Reaches past the cap, so there is something of it to see there.
    const main = addBlock(0, { height: MAX_CAPTURE_HEIGHT * 2, style: "overflow-y: auto" });
    const section = addBlock(BELOW, { parent: main });

    controller.enterContentMode();
    expect([below, section].map(visibilityOf)).toEqual(["visible", "visible"]);
    controller.exitContentMode();
    for (const block of [below, section]) expect(block.style.visibility).toBe("");
    document.body.style.overflowY = "";
  });

  test("leaves a fixed element inside it hidden once the page has hidden it", () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW);
    const toast = addBlock(200, { parent: footer, style: "position: fixed" });
    const banner = addBlock(300, { parent: footer, style: "position: fixed" });
    controller.enterContentMode();

    // Both time out while the layer is open, one of them before a reflow.
    toast.style.visibility = "hidden";
    controller.recaptureAfterReflow();
    banner.style.visibility = "hidden";
    controller.exitContentMode();
    expect(toast.style.visibility).toBe("hidden");
    expect(banner.style.visibility).toBe("hidden");
  });

  test("a live refresh copies the page's own visibility, not what was written over it", async () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW, { style: "visibility: inherit" });
    const chat = addBlock(200, { parent: footer, style: "position: fixed" });
    const toast = addBlock(300, { parent: footer, style: "position: fixed" });
    Object.entries({ footer, chat, toast }).forEach(([id, block]) => {
      block.id = id;
    });
    controller.content.live = true;
    controller.liveSource = new LiveContentSource();
    controller.enterContentMode();
    toast.style.visibility = "hidden";

    // The clone is taken right away; drawing it needs a real browser.
    const refreshed = withLiveCapture(() => controller.refresh());
    const twin = (id) => document.querySelector(`canvas > [drawable] #${id}`);
    expect(twin("footer").style.visibility).toBe("inherit");
    expect(twin("chat").style.visibility).toBe("");
    expect(twin("toast").style.visibility).toBe("hidden");
    // The page itself stays as content mode left it.
    expect(visibilityOf(footer)).toBe("visible");
    expect(visibilityOf(chat)).toBe("hidden");
    controller.dispose();
    await refreshed;
  });

  test("does not take a transition around a fixed element for it showing itself", () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW);
    const chat = addBlock(200, { parent: footer, style: "position: fixed" });
    // With `transition: all` the footer still reads as visible right after the
    // page is hidden, and the chat inherits that until the transition is over.
    let settled = false;
    const transition = { transitionProperty: "visibility", finish: () => (settled = true) };
    footer.getAnimations = () => (document.body.style.visibility === "hidden" ? [transition] : []);
    const real = globalThis.getComputedStyle;
    globalThis.getComputedStyle = (el) =>
      el === chat && !settled ? { position: "fixed", visibility: "visible" } : real(el);
    try {
      controller.enterContentMode();
    } finally {
      globalThis.getComputedStyle = real;
    }
    expect(visibilityOf(footer)).toBe("visible");
    expect(visibilityOf(chat)).toBe("hidden");
    controller.exitContentMode();
    expect(chat.style.visibility).toBe("");
  });

  test("keeps what the page writes to it while the layer is open", () => {
    const { controller } = makeTallController();
    const more = addBlock(BELOW, { style: "visibility: visible" });
    const spinner = addBlock(BELOW + 100);
    const pinned = addBlock(BELOW + 200, { style: "visibility: inherit" });
    controller.enterContentMode();

    // The last batch lands: the page hides its button and grows.
    more.style.visibility = "hidden";
    pinned.style.setProperty("visibility", "visible", "important");
    const added = addBlock(BELOW + 300);
    controller.enterContentMode();
    expect(visibilityOf(more)).toBe("hidden");
    controller.recaptureAfterReflow();
    expect(visibilityOf(more)).toBe("hidden");
    expect(visibilityOf(added)).toBe("visible");

    // And on a plain close, with no reflow after the change.
    spinner.style.visibility = "hidden";
    controller.exitContentMode();
    expect(more.style.visibility).toBe("hidden");
    expect(spinner.style.visibility).toBe("hidden");
    expect(pinned.style.getPropertyPriority("visibility")).toBe("important");
    expect(added.style.visibility).toBe("");
  });

  test("follows the page's stylesheet when only an attribute changes", async () => {
    const { controller, events } = makeTallController();
    const sheet = () => {
      const style = document.createElement("style");
      style.textContent = ".done, [data-state=closed] { visibility: hidden }";
      return style;
    };
    document.body.append(sheet());
    const more = addBlock(BELOW);
    const panel = addBlock(BELOW + 100);
    panel.dataset.state = "closed";
    const shadow = addBlock(0, { height: MAX_CAPTURE_HEIGHT * 2 }).attachShadow({ mode: "open" });
    shadow.append(sheet());
    const inside = addBlock(BELOW + 200, { parent: shadow });
    controller.enterContentMode();
    const layer = controller.content;
    expect([more, panel, inside].map(visibilityOf)).toEqual(["visible", "hidden", "visible"]);

    more.className = "done";
    await restyled();
    expect([more, panel, inside].map(visibilityOf)).toEqual(["hidden", "hidden", "visible"]);
    inside.className = "done";
    await restyled();
    expect([more, panel, inside].map(visibilityOf)).toEqual(["hidden", "hidden", "hidden"]);
    more.className = "";
    panel.dataset.state = "open";
    await restyled();
    expect([more, panel, inside].map(visibilityOf)).toEqual(["visible", "visible", "hidden"]);
    // The same layer still up means the damage on it is too.
    expect(controller.content).toBe(layer);
    expect(events.statuses).toHaveLength(0);

    // A change right before closing must not hide the page again afterwards.
    more.className = "done";
    controller.exitContentMode();
    await restyled();
    expect(document.body.style.visibility).toBe("");
    for (const block of [more, panel, inside]) expect(block.style.visibility).toBe("");
  });

  test("follows the page hiding what is around it with an inline style", async () => {
    const { controller, events } = makeTallController();
    const wrapper = addBlock(0, { height: MAX_CAPTURE_HEIGHT * 2 });
    const button = addBlock(BELOW, { parent: wrapper });
    controller.enterContentMode();
    const layer = controller.content;
    expect(visibilityOf(button)).toBe("visible");

    wrapper.style.visibility = "hidden";
    await restyled();
    expect(visibilityOf(button)).toBe("hidden");
    wrapper.style.visibility = "";
    await restyled();
    expect(visibilityOf(button)).toBe("visible");
    // The same layer still up means the damage on it is too.
    expect(controller.content).toBe(layer);
    expect(events.statuses).toHaveLength(0);

    controller.exitContentMode();
    for (const block of [wrapper, button]) expect(block.style.visibility).toBe("");
  });

  test("comes back in a web component that had nothing else to show", async () => {
    const { controller } = makeTallController();
    const shadow = addBlock(0, { height: MAX_CAPTURE_HEIGHT * 2 }).attachShadow({ mode: "open" });
    const sheet = document.createElement("style");
    sheet.textContent = ".done { visibility: hidden }";
    shadow.append(sheet);
    const button = addBlock(BELOW, { parent: shadow });
    controller.enterContentMode();
    expect(visibilityOf(button)).toBe("visible");

    button.className = "done";
    await restyled();
    expect(visibilityOf(button)).toBe("hidden");
    button.className = "";
    await restyled();
    expect(visibilityOf(button)).toBe("visible");

    controller.exitContentMode();
    expect(button.style.visibility).toBe("");
  });

  test("follows the page after an accordion is toggled while a rotation is recaptured", async () => {
    const { controller, host, events } = makeTallController();
    const sheet = document.createElement("style");
    sheet.textContent = ".done { visibility: hidden }";
    const accordion = document.createElement("details");
    document.body.append(sheet, accordion);
    const more = addBlock(BELOW);
    controller.enterContentMode();

    controller.rasterize = async (layer, { width, height }) => {
      accordion.open = true;
      accordion.dispatchEvent(new Event("toggle"));
      // Content mode is off until the capture lands, so this look finds nothing to do.
      await restyled();
      layer.adopt(makeCanvas(width, height, "#3d6fb5"), width, height);
      return false;
    };
    host.docSize = () => ({ width: HEIGHT, height: MAX_CAPTURE_HEIGHT });
    await new Promise((resolve) => {
      host.onCaptureSettled = resolve;
      controller.recaptureAfterReflow();
    });
    expect(events.statuses).toEqual(["capturing", "snapshot"]);
    expect(visibilityOf(more)).toBe("visible");

    more.className = "done";
    await restyled();
    expect(visibilityOf(more)).toBe("hidden");
    more.className = "";
    await restyled();
    expect(visibilityOf(more)).toBe("visible");

    controller.dispose();
    expect(more.style.visibility).toBe("");
  });

  test("moving the overlay on scroll does not rewrite the hidden root", async () => {
    const { controller, overlay } = makeTallController();
    controller.enterContentMode();
    const observer = new MutationObserver(() => changes++);
    let changes = 0;
    observer.observe(document.body, { attributeFilter: ["style"] });
    try {
      overlay.fxCanvas.style.transform = "translate3d(0, 500px, 0)";
      overlay.vignette.style.transform = "translate3d(0, 600px, 0)";
      await restyled();
      expect(changes).toBe(0);
    } finally {
      observer.disconnect();
      controller.dispose();
    }
  });

  test("does not recheck the page when live capture replaces its mirror", async () => {
    const { controller } = makeTallController();
    const card = addBlock(BELOW);
    const live = new LiveContentSource();
    controller.liveSource = live;
    const mirror = live.ensureHost(WIDTH, HEIGHT, 1);
    mirror.append(document.createElement("div"));
    controller.enterContentMode();
    let looks = 0;
    card.getAnimations = () => {
      looks++;
      return [];
    };
    try {
      const image = document.createElement("img");
      mirror.replaceChildren(image);
      image.dispatchEvent(new Event("load"));
      await restyled();
      expect(looks).toBe(0);
    } finally {
      controller.dispose();
    }
  });

  test.each([
    ["top", "-100px"],
    ["marginTop", "-100px"],
    ["transform", "translateY(-100px)"],
  ])("hides a button moved above the cap by inline %s", async (property, value) => {
    const { controller } = makeTallController();
    const footer = addBlock(MAX_CAPTURE_HEIGHT + 50, { style: "overflow-y: visible" });
    const button = document.createElement("button");
    button.style.position = "relative";
    stubRect(button, { x: 0, y: MAX_CAPTURE_HEIGHT + 50, width: WIDTH, height: 30 });
    footer.append(button);
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      stubRect(button, { x: 0, y: MAX_CAPTURE_HEIGHT - 50, width: WIDTH, height: 30 });
      button.style[property] = value;
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
      controller.exitContentMode();
      expect(button.style.visibility).toBe("");
    } finally {
      controller.dispose();
    }
  });

  test("hides a raised button when its footer stops clipping it", async () => {
    const { controller } = makeTallController();
    const footer = addBlock(MAX_CAPTURE_HEIGHT + 50, { style: "overflow-y: hidden" });
    const button = document.createElement("button");
    button.style.cssText = "position: relative; top: -100px";
    stubRect(button, { x: 0, y: MAX_CAPTURE_HEIGHT - 50, width: WIDTH, height: 30 });
    footer.append(button);
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      footer.style.overflowY = "visible";
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
      footer.style.overflowY = "hidden";
      await restyled();
      expect(visibilityOf(button)).toBe("visible");
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
  });

  test("follows a checkbox hiding and revealing a sibling below the cap", async () => {
    const { controller } = makeTallController();
    const article = addBlock(0, { height: BELOW + 100 });
    const sheet = document.createElement("style");
    sheet.textContent = "input:checked + button { visibility: hidden }";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    const button = document.createElement("button");
    stubRect(checkbox, { x: 0, y: BELOW, width: 20, height: 20 });
    stubRect(button, { x: 30, y: BELOW, width: 100, height: 30 });
    article.append(sheet, checkbox, button);
    controller.enterContentMode();
    try {
      expect(button.style.visibility).toBe("visible");
      checkbox.click();
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
      checkbox.click();
      await restyled();
      expect(visibilityOf(button)).toBe("visible");
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
  });

  test("follows validity changes while typing below the cap", async () => {
    const { controller } = makeTallController();
    const article = addBlock(0, { height: BELOW + 100 });
    const sheet = document.createElement("style");
    // happy-dom does not match :valid. Mirror validity with :checked without a mutation.
    const state = document.createElement("input");
    state.type = "checkbox";
    sheet.textContent = "input:checked + button { visibility: hidden }";
    const input = document.createElement("input");
    input.required = true;
    const button = document.createElement("button");
    stubRect(input, { x: 0, y: BELOW, width: 100, height: 30 });
    stubRect(button, { x: 100, y: BELOW, width: 100, height: 30 });
    article.append(sheet, input, state, button);
    controller.enterContentMode();
    try {
      input.focus();
      await restyled();
      expect(visibilityOf(button)).toBe("visible");
      for (const value of ["valid", ""]) {
        input.value = value;
        state.checked = input.validity.valid;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await restyled();
        expect(visibilityOf(button)).toBe(value ? "hidden" : "visible");
      }
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
  });

  test("follows focus hiding and revealing a sibling below the cap", async () => {
    const { controller } = makeTallController();
    const article = addBlock(0, { height: BELOW + 100 });
    const sheet = document.createElement("style");
    sheet.textContent = "input:focus + button { visibility: hidden }";
    const input = document.createElement("input");
    const button = document.createElement("button");
    stubRect(input, { x: 0, y: BELOW, width: 20, height: 20 });
    stubRect(button, { x: 30, y: BELOW, width: 100, height: 30 });
    article.append(sheet, input, button);
    controller.enterContentMode();
    try {
      expect(button.style.visibility).toBe("visible");
      input.focus();
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
      input.blur();
      await restyled();
      expect(visibilityOf(button)).toBe("visible");
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
  });

  test("follows hover hiding and revealing a sibling below the cap", async () => {
    const { controller } = makeTallController();
    const article = addBlock(0, { height: BELOW + 100 });
    const sibling = addBlock(BELOW, { parent: article });
    const button = document.createElement("button");
    stubRect(button, { x: 0, y: BELOW + 50, width: 100, height: 30 });
    const sheet = document.createElement("style");
    // happy-dom has no pointer. Use :checked to switch the rule without a DOM mutation.
    const state = document.createElement("input");
    state.type = "checkbox";
    sheet.textContent = "input:checked + button { visibility: hidden }";
    article.append(sheet, state, button);
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      for (const event of ["mouseover", "mouseout"]) {
        state.checked = event === "mouseover";
        sibling.dispatchEvent(new Event(event, { bubbles: true }));
        await restyled();
        expect(visibilityOf(button)).toBe(state.checked ? "hidden" : "visible");
      }
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
  });

  test("tracks a sibling crossing the cap during a height transition", async () => {
    const { controller } = makeTallController();
    const top = MAX_CAPTURE_HEIGHT - 50;
    const section = addBlock(top, { height: 300 });
    const spacer = addBlock(top, { parent: section, style: "height: 100px" });
    const button = addBlock(top + 100, { parent: section });
    controller.enterContentMode();
    try {
      spacer.getAnimations = () => [{ transitionProperty: "height" }];
      spacer.style.height = "0px";
      spacer.dispatchEvent(Object.assign(new Event("transitionstart"), { propertyName: "height" }));
      await restyled();
      expect(visibilityOf(button)).toBe("visible");
      stubRect(button, { x: 0, y: top + 25, width: WIDTH, height: 30 });
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
      expect(visibilityOf(button)).toBe("hidden");
    } finally {
      controller.dispose();
    }
  });

  test("an inline wrapper with hidden overflow does not clip a raised control", () => {
    const { controller } = makeTallController();
    const top = MAX_CAPTURE_HEIGHT + 50;
    const footer = addBlock(top, { style: "overflow-y: visible" });
    const wrapper = addBlock(top, { parent: footer, style: "display: inline; overflow-y: hidden" });
    const button = addBlock(top - 100, {
      parent: wrapper,
      style: "position: relative; top: -100px",
    });
    controller.enterContentMode();
    try {
      expect(visibilityOf(footer)).toBe("visible");
      expect(visibilityOf(button)).toBe("hidden");
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
  });

  test("hides a zero-size fixed link that paints a pseudo-element", () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW);
    const link = document.createElement("a");
    link.style.position = "fixed";
    footer.append(link);
    const real = globalThis.getComputedStyle;
    globalThis.getComputedStyle = (el, pseudo) =>
      el === link && pseudo === "::before" ? { content: '"Help"' } : real(el, pseudo);
    try {
      controller.enterContentMode();
      expect(visibilityOf(footer)).toBe("visible");
      expect(visibilityOf(link)).toBe("hidden");
    } finally {
      globalThis.getComputedStyle = real;
      controller.dispose();
    }
    expect(link.style.visibility).toBe("");
  });

  test("hides a zero-size relative link painting generated content above the cap", () => {
    const { controller } = makeTallController();
    const footer = addBlock(MAX_CAPTURE_HEIGHT + 50, { style: "overflow-y: visible" });
    const link = document.createElement("a");
    link.href = "#";
    link.style.cssText = "display:block;position:relative;top:-100px;width:0;height:0";
    stubRect(link, { y: MAX_CAPTURE_HEIGHT - 50, width: 0, height: 0 });
    footer.append(link);
    const real = globalThis.getComputedStyle;
    globalThis.getComputedStyle = (el, pseudo) =>
      el === link && pseudo === "::before" ? { content: '"Help"' } : real(el, pseudo);
    try {
      controller.enterContentMode();
      expect(visibilityOf(footer)).toBe("visible");
      expect(visibilityOf(link)).toBe("hidden");
    } finally {
      globalThis.getComputedStyle = real;
      controller.dispose();
    }
    expect(link.style.visibility).toBe("");
  });

  test("hides overflowing link text above the cap even when the link has zero height", () => {
    const { controller } = makeTallController();
    const footer = addBlock(MAX_CAPTURE_HEIGHT + 50, { style: "overflow-y: visible" });
    const link = document.createElement("a");
    link.href = "#";
    link.textContent = "Read more";
    link.style.cssText = "display:block;height:0;overflow:visible;position:relative;top:-100px";
    stubRect(link, { y: MAX_CAPTURE_HEIGHT - 50, width: WIDTH, height: 0 });
    footer.append(link);
    controller.enterContentMode();
    try {
      expect(visibilityOf(footer)).toBe("visible");
      expect(visibilityOf(link)).toBe("hidden");
    } finally {
      controller.dispose();
    }
    expect(link.style.visibility).toBe("");
  });

  for (const change of ["flex order", "flex direction", "text data"]) {
    test(`follows a button across the cap when ${change} changes`, async () => {
      const { controller } = makeTallController();
      const top = MAX_CAPTURE_HEIGHT - 50;
      const section = addBlock(top, {
        height: 300,
        style: "display: flex; flex-direction: column; height: 300px",
      });
      const spacer = addBlock(top, { parent: section });
      const longText = "Wrapped text ".repeat(50);
      spacer.textContent = longText;
      const button = addBlock(top + 100, { parent: section });
      controller.enterContentMode();
      try {
        expect(visibilityOf(button)).toBe("visible");
        for (const moved of [true, false]) {
          if (change === "flex order") spacer.style.order = moved ? "1" : "0";
          else if (change === "flex direction")
            section.style.flexDirection = moved ? "row" : "column";
          else spacer.firstChild.data = moved ? "Short" : longText;
          const offset = moved ? (change === "text data" ? 20 : 0) : 100;
          stubRect(button, { x: 0, y: top + offset, width: WIDTH, height: 30 });
          await restyled();
          expect(visibilityOf(button)).toBe(moved ? "hidden" : "visible");
        }
      } finally {
        controller.dispose();
      }
      expect(button.style.visibility).toBe("");
    });
  }

  test("follows a button across the cap when justify-content changes", async () => {
    const { controller } = makeTallController();
    const top = MAX_CAPTURE_HEIGHT - 50;
    const section = addBlock(top, {
      height: 300,
      style: "display: flex; flex-direction: column; height: 300px; justify-content: flex-end",
    });
    const button = addBlock(top + 270, { parent: section, height: 30 });
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      for (const offset of [0, 270]) {
        section.style.justifyContent = offset ? "flex-end" : "flex-start";
        stubRect(button, { x: 0, y: top + offset, width: WIDTH, height: 30 });
        await restyled();
        expect(visibilityOf(button)).toBe(offset ? "visible" : "hidden");
      }
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
  });

  for (const property of ["gap", "row-gap"]) {
    test(`follows a button across the cap when ${property} changes`, async () => {
      const { controller } = makeTallController();
      const top = MAX_CAPTURE_HEIGHT - 50;
      const section = addBlock(top, {
        height: 300,
        style: `display: flex; flex-direction: column; height: 300px; ${property}: 100px`,
      });
      addBlock(top, { parent: section, height: 10 });
      const button = addBlock(top + 110, { parent: section });
      controller.enterContentMode();
      try {
        expect(visibilityOf(button)).toBe("visible");
        for (const gap of [0, 100]) {
          section.style.setProperty(property, `${gap}px`);
          stubRect(button, { x: 0, y: top + 10 + gap, width: WIDTH, height: 30 });
          await restyled();
          expect(visibilityOf(button)).toBe(gap ? "visible" : "hidden");
        }
      } finally {
        controller.dispose();
      }
      expect(button.style.visibility).toBe("");
    });
  }

  test("follows a button across the cap when padding changes", async () => {
    const { controller } = makeTallController();
    const top = MAX_CAPTURE_HEIGHT - 50;
    const section = addBlock(top, {
      height: 300,
      style: "box-sizing: border-box; height: 300px; padding-top: 100px",
    });
    const button = addBlock(top + 100, { parent: section });
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      for (const padding of [0, 100]) {
        section.style.paddingTop = `${padding}px`;
        stubRect(button, { x: 0, y: top + padding, width: WIDTH, height: 30 });
        await restyled();
        expect(visibilityOf(button)).toBe(padding ? "visible" : "hidden");
      }
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
  });

  test("rechecks a button pushed above the cap by a lazy image load", async () => {
    const { controller } = makeTallController();
    const column = addBlock(MAX_CAPTURE_HEIGHT - 150, {
      height: 300,
      style: "display:flex;flex-direction:column;justify-content:flex-end",
    });
    const button = addBlock(MAX_CAPTURE_HEIGHT + 50, { parent: column, height: 100 });
    const image = document.createElement("img");
    image.loading = "lazy";
    column.append(image);
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      stubRect(button, { x: 0, y: MAX_CAPTURE_HEIGHT - 100, width: WIDTH, height: 100 });
      image.dispatchEvent(new Event("load"));
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
    } finally {
      controller.dispose();
    }
  });

  test("follows a button across the cap when a spacer changes height", async () => {
    const { controller } = makeTallController();
    const top = MAX_CAPTURE_HEIGHT - 50;
    const section = addBlock(top, { height: 300 });
    const spacer = addBlock(top, { parent: section, style: "height: 100px" });
    const button = addBlock(top + 100, { parent: section });
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      for (const height of [0, 100]) {
        spacer.style.height = `${height}px`;
        stubRect(button, { x: 0, y: top + height, width: WIDTH, height: 30 });
        await restyled();
        expect(visibilityOf(button)).toBe(height ? "visible" : "hidden");
      }
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
  });

  test("protects against a fixed footer button before CSS hover reveals it", () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW);
    const sheet = document.createElement("style");
    sheet.textContent =
      "button { position: fixed; display: none } div:hover button { display: block }";
    const button = document.createElement("button");
    footer.append(sheet, button);
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("hidden");
      expect(visibilityOf(footer)).toBe("visible");
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
  });

  test("keeps a newly displayed fixed button in a retained footer off the copy", async () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW);
    const button = document.createElement("button");
    button.style.cssText = "position: fixed; display: none";
    footer.append(button);
    controller.enterContentMode();
    try {
      stubRect(button, { x: 0, y: 10, width: 100, height: 30 });
      button.style.display = "block";
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
      expect(visibilityOf(footer)).toBe("visible");
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
    expect(visibilityOf(button)).toBe("visible");
  });

  test("follows an inherited custom property that hides and reveals a button", async () => {
    const { controller } = makeTallController();
    const wrapper = addBlock(0, { height: BELOW + 100 });
    const sheet = document.createElement("style");
    sheet.textContent = "button { visibility: var(--show, visible) }";
    const button = document.createElement("button");
    stubRect(button, { x: 0, y: BELOW, width: 100, height: 30 });
    wrapper.append(sheet, button);
    controller.enterContentMode();
    try {
      expect(button.style.visibility).toBe("visible");
      wrapper.style.setProperty("--show", "hidden");
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
      wrapper.style.removeProperty("--show");
      await restyled();
      expect(visibilityOf(button)).toBe("visible");
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
  });

  test("leaves a visibility transition already running on the page alone", () => {
    const { controller } = makeTallController();
    const toast = addBlock(200);
    let finished = false;
    const transition = { transitionProperty: "visibility", finish: () => (finished = true) };
    toast.getAnimations = () => [transition];
    try {
      controller.enterContentMode();
      controller.recaptureAfterReflow();
      expect(finished).toBe(false);
    } finally {
      controller.dispose();
    }
  });

  test("preserves visibility transitions started by the page after capture", () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW);
    const child = addBlock(BELOW, { parent: footer, style: "visibility: visible" });
    const original = document.body.getAnimations;
    controller.enterContentMode();
    try {
      let finished = false;
      const fade = { transitionProperty: "visibility", finish: () => (finished = true) };
      child.getAnimations = () => [fade];
      document.body.getAnimations = (options) => (options?.subtree ? [fade] : []);
      controller.recaptureAfterReflow();
      expect(finished).toBe(false);
    } finally {
      document.body.getAnimations = original;
      controller.dispose();
    }
  });

  test("a recheck does not leave transitions showing the page under the copy", () => {
    const { controller } = makeTallController();
    const link = addBlock(200);
    const host = addBlock(400);
    const shadow = host.attachShadow({ mode: "open" });
    const finished = [];
    const running = { page: [], shadow: [] };
    const start = (list, name, next) => {
      const fade = {
        transitionProperty: "visibility",
        finish: () => {
          finished.push(name);
          list.splice(list.indexOf(fade), 1);
          next?.();
        },
      };
      list.push(fade);
    };
    // Reading the restored page commits it as visible, so hiding it again starts a
    // transition. Once that ends, what inherits from the link starts its own.
    let shown = false;
    link.getAnimations = () => {
      shown = document.body.style.visibility !== "hidden";
      return [];
    };
    const original = document.body.getAnimations;
    controller.enterContentMode();
    shown = false;
    document.body.getAnimations = (options) => {
      if (!options?.subtree) return [];
      if (shown && document.body.style.visibility === "hidden") {
        shown = false;
        start(running.page, "link", () => start(running.shadow, "inside"));
      }
      return [...running.page];
    };
    shadow.getAnimations = () => [...running.shadow];
    try {
      start(running.page, "the page's own");
      start(running.shadow, "the component's own");
      for (let look = 0; look < 2; look++) controller.recaptureAfterReflow();
      expect(finished).toEqual(["link", "inside", "link", "inside"]);
    } finally {
      document.body.getAnimations = original;
      controller.dispose();
    }
  });

  test("drops a button override when its wrapper finishes hiding", async () => {
    const { controller } = makeTallController();
    const wrapper = addBlock(MAX_CAPTURE_HEIGHT - 50, {
      height: 200,
      style: "visibility: visible",
    });
    const button = addBlock(MAX_CAPTURE_HEIGHT + 50, { parent: wrapper });
    const original = document.body.getAnimations;
    controller.enterContentMode();
    try {
      const fade = Object.assign(new EventTarget(), { transitionProperty: "visibility" });
      document.body.getAnimations = (options) => (options?.subtree ? [fade] : []);
      wrapper.getAnimations = () => [fade];
      wrapper.className = "closing";
      await restyled();
      expect(button.style.visibility).toBe("visible");
      // Model the computed change without a second style mutation notification.
      document.body.getAnimations = original;
      wrapper.getAnimations = () => [];
      wrapper.style.visibility = "hidden";
      controller.restyles.takeRecords();
      fade.dispatchEvent(new Event("finish"));
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
      expect(button.style.visibility).toBe("");
    } finally {
      document.body.getAnimations = original;
      controller.dispose();
    }
  });

  test("follows an SVG rect moved across the cap by its y attribute", async () => {
    const { controller } = makeTallController();
    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("y", "600");
    stubRect(rect, { x: 0, y: BELOW, width: 30, height: 30 });
    document.body.append(rect);
    controller.enterContentMode();
    try {
      expect(rect.style.visibility).toBe("visible");
      rect.setAttribute("y", "20");
      stubRect(rect, { x: 0, y: MAX_CAPTURE_HEIGHT - 80, width: 30, height: 30 });
      await restyled();
      expect(rect.style.visibility).toBe("");
    } finally {
      controller.dispose();
    }
  });

  test.each([
    ["visibility", "hidden"],
    ["data-state", "closed"],
  ])("drops the inline override when an SVG rect is hidden by %s", async (attribute, value) => {
    const { controller } = makeTallController();
    const sheet = document.createElement("style");
    // Model the presentation attribute in happy-dom.
    sheet.textContent = `rect[${attribute}="${value}"] { visibility: hidden }`;
    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    stubRect(rect, { x: 0, y: BELOW, width: 30, height: 30 });
    document.body.append(sheet, rect);
    controller.enterContentMode();
    try {
      expect(rect.style.visibility).toBe("visible");
      rect.setAttribute(attribute, value);
      await restyled();
      expect(rect.style.visibility).toBe("");
      expect(visibilityOf(rect)).toBe("hidden");
    } finally {
      controller.dispose();
    }
  });

  test("removing a horizontal transform can move an absolute child to the page origin", async () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW, { style: "transform:translateX(0px);overflow-y:visible" });
    const button = addBlock(BELOW, { parent: footer, style: "position:absolute;top:0" });
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      footer.style.transform = "";
      stubRect(button, { x: 0, y: 0, width: WIDTH, height: 30 });
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
    } finally {
      controller.dispose();
    }
  });

  test("a horizontal move inside a rotated parent can cross the cap", async () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW, { style: "transform:rotate(90deg);overflow-y:visible" });
    const button = addBlock(BELOW, { parent: footer, style: "transform:translateX(0px)" });
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      for (const [x, top, visibility] of [
        [-600, BELOW - 600, "hidden"],
        [0, BELOW, "visible"],
      ]) {
        button.style.transform = `translateX(${x}px)`;
        stubRect(button, { x: 0, y: top, width: WIDTH, height: 30 });
        await restyled();
        expect(visibilityOf(button)).toBe(visibility);
      }
    } finally {
      controller.dispose();
    }
  });

  test.each([
    "marginTop",
    "rowGap",
    "scale",
    "flexBasis",
    "height",
    "gap",
    "width",
    "gridTemplateRows",
    "lineHeight",
    "borderTopWidth",
    "borderBlockStartWidth",
  ])("tracks scripted %s motion across the cap", async (key) => {
    const { controller } = makeTallController();
    const column = addBlock(MAX_CAPTURE_HEIGHT - 50, { height: 300 });
    const spacer = addBlock(MAX_CAPTURE_HEIGHT - 50, { parent: column });
    const button = addBlock(MAX_CAPTURE_HEIGHT + 50, { parent: column });
    // An auto-height wrapper passes its child's height change on to the next row.
    const nested = addBlock(MAX_CAPTURE_HEIGHT - 50, { parent: spacer });
    const target =
      {
        width: spacer,
        height: nested,
        lineHeight: spacer,
        borderTopWidth: spacer,
        borderBlockStartWidth: spacer,
        flexBasis: spacer,
        rowGap: column,
        gap: spacer,
        gridTemplateRows: column,
      }[key] ?? button;
    const original = document.body.getAnimations;
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      const motion = {
        playState: "finished",
        effect: {
          target,
          getKeyframes: () =>
            key === "scale"
              ? [{ scale: "1" }, { scale: "3" }]
              : [{ [key]: "100px" }, { [key]: "0px" }],
        },
      };
      document.body.getAnimations = (options) => (options?.subtree ? [motion] : []);
      stubRect(button, { x: 0, y: MAX_CAPTURE_HEIGHT - 50, width: WIDTH, height: 30 });
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
    } finally {
      document.body.getAnimations = original;
      controller.dispose();
    }
  });

  test("follows a scripted visibility fill on a wrapper and its cancellation", async () => {
    const { controller } = makeTallController();
    const wrapper = addBlock(MAX_CAPTURE_HEIGHT - 50, { height: 800 });
    const button = addBlock(BELOW, { parent: wrapper });
    const original = document.body.getAnimations;
    const real = globalThis.getComputedStyle;
    const animation = {
      playState: "running",
      effect: {
        target: wrapper,
        getKeyframes: () => [{ visibility: "visible" }, { visibility: "hidden" }],
      },
    };
    controller.enterContentMode();
    try {
      expect(button.style.visibility).toBe("visible");
      document.body.getAnimations = (options) => (options?.subtree ? [animation] : []);
      globalThis.getComputedStyle = (el, pseudo) => {
        const css = real(el, pseudo);
        if (el === wrapper || (el === button && !button.style.visibility)) {
          return Object.create(css, {
            visibility: { value: animation.playState === "finished" ? "hidden" : "visible" },
          });
        }
        return css;
      };
      await restyled();
      animation.playState = "finished";
      await restyled();
      expect(button.style.visibility).toBe("");
      globalThis.getComputedStyle = real;
      document.body.getAnimations = original;
      await restyled();
      expect(button.style.visibility).toBe("visible");
    } finally {
      globalThis.getComputedStyle = real;
      document.body.getAnimations = original;
      controller.dispose();
    }
  });

  /**
   * A stylesheet animation of `target`'s visibility, as `scope` reports it. The value
   * it gives is left out: under a hidden root an implicit keyframe reads as hidden.
   */
  function animateVisibility(target, scope, keyframes) {
    const animation = {
      animationName: "vanish",
      playState: "running",
      progress: 0,
      effect: {
        target,
        getKeyframes: () => keyframes,
        getComputedTiming: () => ({ progress: animation.progress }),
      },
    };
    scope.getAnimations = () => [animation];
    return animation;
  }

  test.each(["page", "web component"])(
    "drops a button override when keyframes finish hiding its wrapper in a %s",
    async (place) => {
      const { controller } = makeTallController();
      const host = addBlock(0, { height: BELOW + 800 });
      const scope = place === "page" ? document.body : host.attachShadow({ mode: "open" });
      const wrapper = addBlock(MAX_CAPTURE_HEIGHT - 50, {
        parent: place === "page" ? host : scope,
        height: 800,
      });
      const button = addBlock(BELOW, { parent: wrapper });
      controller.enterContentMode();
      try {
        const animation = animateVisibility(wrapper, scope, [
          { visibility: "visible", computedOffset: 0 },
          { visibility: "hidden", computedOffset: 1 },
        ]);
        await restyled();
        expect(button.style.visibility).toBe("visible");
        wrapper.style.setProperty("visibility", "hidden");
        // The page's own write is seen too, so leave only the animation to notice it.
        controller.restyles.takeRecords();
        animation.playState = "finished";
        await restyled();
        expect(button.style.visibility).toBe("");
      } finally {
        delete scope.getAnimations;
        controller.dispose();
      }
    },
  );

  test("follows keyframes that hide a wrapper partway through a loop", async () => {
    const { controller } = makeTallController();
    const wrapper = addBlock(MAX_CAPTURE_HEIGHT - 50, { height: 800 });
    const button = addBlock(BELOW, { parent: wrapper });
    const animation = animateVisibility(wrapper, document.body, [
      { visibility: "visible", computedOffset: 0 },
      { visibility: "hidden", computedOffset: 0.5 },
      { visibility: "hidden", computedOffset: 1 },
    ]);
    animation.progress = 0.2;
    controller.enterContentMode();
    try {
      expect(button.style.visibility).toBe("visible");
      wrapper.style.setProperty("visibility", "hidden");
      controller.restyles.takeRecords();
      animation.progress = 0.6;
      await restyled();
      expect(button.style.visibility).toBe("");
    } finally {
      delete document.body.getAnimations;
      controller.dispose();
    }
  });

  test("a blinking element with nothing below the cap in it does not cause new looks", async () => {
    const { controller } = makeTallController();
    addBlock(BELOW);
    const banner = addBlock(100);
    addBlock(100, { parent: banner });
    const animation = animateVisibility(banner, document.body, [
      { visibility: "visible", computedOffset: 0 },
      { visibility: "hidden", computedOffset: 0.5 },
    ]);
    controller.enterContentMode();
    const writes = [];
    const observer = new MutationObserver((records) => writes.push(...records));
    observer.observe(document.body, { attributeFilter: ["style"], attributes: true });
    try {
      for (const progress of [0.2, 0.7]) {
        animation.progress = progress;
        await restyled();
      }
      expect(writes.length).toBe(0);
    } finally {
      observer.disconnect();
      delete document.body.getAnimations;
      controller.dispose();
    }
  });

  test("tracks motion started by the Web Animations API without a CSS event", async () => {
    const { controller } = makeTallController();
    const footer = addBlock(BELOW, { style: "overflow-y:visible" });
    const button = addBlock(BELOW, { parent: footer });
    const original = document.body.getAnimations;
    controller.enterContentMode();
    try {
      const motion = {
        playState: "running",
        effect: { target: button, getKeyframes: () => [{ transform: "translateY(-600px)" }] },
      };
      document.body.getAnimations = (options) => (options?.subtree ? [motion] : []);
      button.getAnimations = () => [motion];
      stubRect(button, { x: 0, y: BELOW - 600, width: WIDTH, height: 30 });
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
    } finally {
      document.body.getAnimations = original;
      controller.dispose();
    }
  });

  test("follows keyframe motion across the cap after a recheck", async () => {
    const { controller } = makeTallController();
    const footer = addBlock(MAX_CAPTURE_HEIGHT + 50, { style: "overflow-y: visible" });
    const button = addBlock(MAX_CAPTURE_HEIGHT + 50, { parent: footer });
    controller.enterContentMode();
    try {
      const motion = {
        playState: "running",
        effect: { getKeyframes: () => [{ transform: "translateY(-100px)" }] },
      };
      button.getAnimations = () => [motion];
      controller.recaptureAfterReflow();
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
      stubRect(button, { x: 0, y: MAX_CAPTURE_HEIGHT - 50, width: WIDTH, height: 30 });
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
      expect(visibilityOf(button)).toBe("hidden");
    } finally {
      controller.dispose();
    }
  });

  test("tracks a control crossing the cap during a transition", async () => {
    const { controller } = makeTallController();
    const footer = addBlock(MAX_CAPTURE_HEIGHT + 50, { style: "overflow-y: visible" });
    const button = addBlock(MAX_CAPTURE_HEIGHT + 50, { parent: footer });
    controller.enterContentMode();
    try {
      const start = new Event("transitionstart", { bubbles: true });
      Object.assign(start, { propertyName: "transform" });
      button.dispatchEvent(start);
      stubRect(button, { x: 0, y: MAX_CAPTURE_HEIGHT - 50, width: WIDTH, height: 30 });
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
      expect(visibilityOf(button)).toBe("hidden");
    } finally {
      controller.dispose();
    }
  });

  test("tracks a control scrolled across the cap inside a panel", () => {
    const { controller } = makeTallController();
    const panel = addBlock(MAX_CAPTURE_HEIGHT - 200, { height: 600, style: "overflow-y: auto" });
    const button = addBlock(MAX_CAPTURE_HEIGHT + 100, { parent: panel });
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      for (const offset of [-100, 100]) {
        stubRect(button, { x: 0, y: MAX_CAPTURE_HEIGHT + offset, width: WIDTH, height: 30 });
        panel.dispatchEvent(new Event("scroll"));
        expect(visibilityOf(button)).toBe(offset < 0 ? "hidden" : "visible");
      }
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
  });

  test("checks again when a transform finishes crossing the cap", async () => {
    const { controller } = makeTallController();
    const footer = addBlock(MAX_CAPTURE_HEIGHT + 50, { style: "overflow-y: visible" });
    const button = addBlock(MAX_CAPTURE_HEIGHT + 50, { parent: footer });
    controller.enterContentMode();
    try {
      button.className = "raised";
      await restyled();
      expect(visibilityOf(button)).toBe("visible");
      stubRect(button, { x: 0, y: MAX_CAPTURE_HEIGHT - 50, width: WIDTH, height: 30 });
      const end = new Event("transitionend", { bubbles: true });
      Object.assign(end, { propertyName: "transform" });
      button.dispatchEvent(end);
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
    } finally {
      controller.dispose();
    }
    expect(button.style.visibility).toBe("");
  });

  test("a narrower ignored counter lets a button wrap back above the cap", async () => {
    const { controller } = makeTallController();
    const top = MAX_CAPTURE_HEIGHT - 50;
    const row = addBlock(top, { height: 300, style: "display:flex;flex-wrap:wrap;width:300px" });
    const counter = addBlock(top, { parent: row });
    counter.setAttribute("data-ragelayer-ignore", "");
    counter.textContent = "A long counter label";
    stubRect(counter, { y: top, width: 250, height: 100 });
    const button = addBlock(top + 100, { parent: row });
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      counter.textContent = "1";
      stubRect(counter, { y: top, width: 50, height: 100 });
      stubRect(button, { y: top, width: 100, height: 30 });
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
      counter.firstChild.data = "A long counter label";
      stubRect(counter, { y: top, width: 250, height: 100 });
      stubRect(button, { y: top + 100, width: 100, height: 30 });
      await restyled();
      expect(visibilityOf(button)).toBe("visible");
    } finally {
      controller.dispose();
    }
  });

  test("shortening direct text in a fixed-size ignored block moves its child", async () => {
    const { controller } = makeTallController();
    const top = MAX_CAPTURE_HEIGHT - 50;
    const section = addBlock(top, { height: 300 });
    section.setAttribute("data-ragelayer-ignore", "");
    const text = document.createTextNode("Five lines of text");
    section.append(text);
    const button = addBlock(top + 100, { parent: section });
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      text.data = "Short";
      stubRect(button, { y: top + 20, width: WIDTH, height: 30 });
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
    } finally {
      controller.dispose();
    }
  });

  test("rewrapping ignored text moves a sibling across the cap", async () => {
    const { controller } = makeTallController();
    const top = MAX_CAPTURE_HEIGHT - 50;
    const section = addBlock(top, { height: 300 });
    const text = addBlock(top, { parent: section });
    text.setAttribute("data-ragelayer-ignore", "");
    text.textContent = "Five lines of wrapping text";
    const button = addBlock(top + 100, { parent: section });
    controller.enterContentMode();
    try {
      expect(visibilityOf(button)).toBe("visible");
      text.textContent = "Short";
      stubRect(text, { y: top, width: WIDTH, height: 20 });
      stubRect(button, { y: top + 20, width: WIDTH, height: 30 });
      await restyled();
      expect(visibilityOf(button)).toBe("hidden");
      text.firstChild.data = "Five lines of wrapping text";
      stubRect(text, { y: top, width: WIDTH, height: 100 });
      stubRect(button, { y: top + 100, width: WIDTH, height: 30 });
      await restyled();
      expect(visibilityOf(button)).toBe("visible");
    } finally {
      controller.dispose();
    }
  });

  test.each(["data", "textContent"])(
    "ignored counter %s updates leave the hidden root untouched",
    async (property) => {
      const { controller } = makeTallController();
      const decoration = addBlock(100);
      decoration.setAttribute("data-ragelayer-ignore", "");
      const counter = document.createTextNode("0");
      decoration.append(counter);
      controller.enterContentMode();
      const writes = [];
      const observer = new MutationObserver((records) => writes.push(...records));
      observer.observe(document.body, { attributeFilter: ["style"], attributes: true });
      try {
        if (property === "data") counter.data = "1";
        else decoration.textContent = "1";
        await restyled();
        expect(writes.length).toBe(0);
      } finally {
        observer.disconnect();
        controller.dispose();
      }
    },
  );

  test("ignored opacity updates leave the hidden root untouched", async () => {
    const { controller } = makeTallController();
    const decoration = addBlock(100);
    decoration.setAttribute("data-ragelayer-ignore", "");
    controller.enterContentMode();
    const writes = [];
    const observer = new MutationObserver((records) => writes.push(...records));
    observer.observe(document.body, { attributeFilter: ["style"], attributes: true });
    try {
      decoration.style.opacity = "0.5";
      await restyled();
      expect(writes.length).toBe(0);
    } finally {
      observer.disconnect();
      controller.dispose();
    }
  });

  test("is not looked for again when the page only animates", async () => {
    const { controller } = makeTallController();
    const card = addBlock(BELOW);
    card.className = "card";
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "path");
    card.append(icon);
    controller.enterContentMode();
    let looks = 0;
    card.getAnimations = () => {
      looks++;
      return [];
    };

    card.style.transform = "translateX(5px)";
    card.style.backfaceVisibility = "hidden";
    card.className = "card";
    icon.setAttribute("d", "M0 0h5");
    await restyled();
    expect(looks).toBe(0);
    card.className = "card open";
    await restyled();
    expect(looks).toBeGreaterThan(0);
    controller.exitContentMode();
  });

  test("survives repeated entry, and leaving and coming back", () => {
    const { controller, overlay } = makeTallController();
    const below = addBlock(BELOW);

    // A repeat must not take the values content mode wrote for the page's own.
    controller.enterContentMode();
    controller.enterContentMode();
    expect(visibilityOf(below)).toBe("visible");
    controller.exitContentMode();
    expect(below.style.visibility).toBe("");
    expect(document.body.style.visibility).toBe("");

    // `pagehide`, then `pageshow`.
    controller.enterContentMode();
    expect(visibilityOf(below)).toBe("visible");
    expect(overlay.container.style.visibility).toBe("visible");
    controller.dispose();
    expect(below.style.visibility).toBe("");
  });

  test("reveals appended content even when the root does not resize", async () => {
    const { controller, events } = makeTallController();
    controller.enterContentMode();
    const layer = controller.content;
    const added = addBlock(BELOW);
    await restyled();
    expect(visibilityOf(added)).toBe("visible");
    expect(controller.content).toBe(layer);
    expect(events.statuses).toHaveLength(0);
    controller.dispose();
    expect(added.style.visibility).toBe("");
  });

  test("shows up when it is added later, without a fresh capture", () => {
    const { controller, events } = makeTallController();
    const list = addBlock(0, { height: MAX_CAPTURE_HEIGHT * 2 });
    const first = addBlock(BELOW, { parent: list });
    controller.enterContentMode();
    const layer = controller.content;

    const added = addBlock(BELOW + 200, { parent: list });
    expect(visibilityOf(added)).toBe("hidden");
    controller.recaptureAfterReflow();
    expect(visibilityOf(list)).toBe("hidden");
    expect(visibilityOf(first)).toBe("visible");
    expect(visibilityOf(added)).toBe("visible");
    // The same layer still up means the damage on it is too.
    expect(controller.content).toBe(layer);
    expect(events.statuses).toHaveLength(0);

    controller.dispose();
    expect(first.style.visibility).toBe("");
    expect(added.style.visibility).toBe("");
  });

  test.each(["snapshot", "live"])(
    "shows up when the page grows as its positioned body moves, damage kept (%s)",
    (mode) => {
      const { controller, overlay, events } = makeTallController();
      const refreshes = [];
      controller.refresh = async () => refreshes.push(visibilityOf(document.body));
      overlay.bodyAt = { x: 0, y: 0 };
      controller.capturedBodyAt = controller.snapshotAt = overlay.bodyAt;
      const layer = controller.content;
      layer.live = mode === "live";
      layer.markSurface(10, 10, 10);
      controller.enterContentMode();

      const added = addBlock(BELOW);
      const raised = addBlock(BELOW + 200);
      overlay.bodyAt = { x: 40, y: 0 };
      controller.recaptureAfterReflow();
      expect(visibilityOf(added)).toBe("visible");
      expect(visibilityOf(raised)).toBe("visible");
      // The body can carry content back over the copy as well.
      stubRect(raised, { x: 0, y: 200, width: WIDTH, height: 100 });
      overlay.bodyAt = { x: 80, y: 0 };
      controller.recaptureAfterReflow();
      expect(visibilityOf(raised)).toBe("hidden");

      expect(controller.content).toBe(layer);
      expect(layer.damaged).toBe(true);
      expect(events.statuses).toHaveLength(0);
      // The live copy is taken with the page hidden again.
      expect(refreshes).toEqual(mode === "live" ? ["hidden", "hidden"] : []);
      controller.dispose();
      expect(added.style.visibility).toBe("");
    },
  );

  test("shows up when a transition is still holding it hidden", () => {
    const { controller } = makeTallController();
    controller.enterContentMode();
    // `transition: all` answers the root's return with a visibility transition,
    // which reads as hidden until its first frame.
    const card = addBlock(BELOW, { style: "visibility: hidden" });
    card.getAnimations = () => [
      { transitionProperty: "opacity", finish: () => expect.unreachable() },
      { transitionProperty: "visibility", finish: () => card.style.removeProperty("visibility") },
    ];
    controller.recaptureAfterReflow();
    expect(visibilityOf(card)).toBe("visible");
    controller.dispose();
    expect(card.style.visibility).toBe("");
  });

  test("stays hidden when a transition is still holding it visible", () => {
    const { controller } = makeTallController();
    const more = addBlock(BELOW);
    controller.enterContentMode();
    // The last batch lands and the page hides its button with a class. With
    // `transition: all` it reads as visible until that transition is over.
    more.getAnimations = () => [
      {
        transitionProperty: "visibility",
        finish: () => more.style.setProperty("visibility", "hidden"),
      },
    ];
    controller.recaptureAfterReflow();
    expect(visibilityOf(more)).toBe("hidden");
    controller.dispose();
    expect(more.style.visibility).toBe("hidden");
  });

  test("is found around and inside XML nodes, which have no inline style", () => {
    const { controller } = makeTallController();
    const note = document.createElementNS("urn:x", "note");
    expect(note.style).toBeUndefined();
    stubRect(note, { x: 0, y: BELOW, width: WIDTH, height: 100 });
    document.body.append(note);
    const inside = addBlock(BELOW + 10, { parent: note });
    const after = addBlock(BELOW + 200);

    controller.enterContentMode();
    expect(visibilityOf(inside)).toBe("visible");
    expect(visibilityOf(after)).toBe("visible");
    controller.exitContentMode();
    expect(inside.style.visibility).toBe("");
    expect(after.style.visibility).toBe("");
  });

  test("restores the root visibility priority on a short page", () => {
    const { controller } = makeController();
    controller.install(makeLayer());
    document.body.style.setProperty("visibility", "visible", "important");
    controller.enterContentMode();
    expect(document.body.style.visibility).toBe("hidden");
    controller.dispose();
    expect(document.body.style.visibility).toBe("visible");
    expect(document.body.style.getPropertyPriority("visibility")).toBe("important");
  });

  test("is not looked for on a page under the cap", () => {
    const { controller } = makeController();
    controller.install(makeLayer());
    const block = addBlock(BELOW);
    controller.enterContentMode();
    controller.recaptureAfterReflow();
    expect(block.style.visibility).toBe("");
    controller.exitContentMode();
  });

  test("a reflow while content mode is off does not hide the page", () => {
    const { controller } = makeTallController();
    controller.recaptureAfterReflow();
    expect(document.body.style.visibility).toBe("");
  });
});
