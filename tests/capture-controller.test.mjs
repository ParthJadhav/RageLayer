import { afterEach, describe, expect, test } from "bun:test";
import { MAX_CAPTURE_HEIGHT } from "../src/capture.ts";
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

/** Long enough for the controller to have seen what the page restyled. */
const restyled = () => new Promise((resolve) => setTimeout(resolve, 300));

afterEach(() => {
  for (const overlay of overlays) overlay.dispose();
  overlays.length = 0;
  document.body.replaceChildren();
  document.body.style.visibility = "";
});

describe("CaptureController", () => {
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
    const booking = addForm(200, "children", "");
    const submit = addBlock(BELOW, { parent: booking });
    const below = addForm(BELOW, "style", "color: red; visibility: inherit");
    // Asked what it contains because it clips. It reaches past the cap, so what is there shows.
    const finder = addForm(200, "contains", "overflow: hidden");
    const result = addBlock(BELOW, { parent: finder });

    controller.enterContentMode();
    expect(visibilityOf(submit)).toBe("visible");
    expect(visibilityOf(result)).toBe("visible");
    expect(below.getAttribute("style")).toContain("visibility: visible");

    controller.exitContentMode();
    expect(submit.style.visibility).toBe("");
    expect(result.style.visibility).toBe("");
    expect(below.getAttribute("style")).toContain("visibility: inherit");
    expect(below.getAttribute("style")).toContain("color: red");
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
