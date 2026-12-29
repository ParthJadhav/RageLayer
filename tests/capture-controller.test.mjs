import { afterEach, describe, expect, test } from "bun:test";
import { defaultCaptureFilter } from "../src/capture.ts";
import { CaptureController } from "../src/capture-controller.ts";
import { ContentLayer } from "../src/content.ts";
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

function makeLayer() {
  const layer = new ContentLayer();
  layer.adopt(makeCanvas(WIDTH, HEIGHT, "#3d6fb5"), WIDTH, HEIGHT);
  return layer;
}

afterEach(() => {
  for (const overlay of overlays) overlay.dispose();
  overlays.length = 0;
  document.body.replaceChildren();
  document.body.style.visibility = "";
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
