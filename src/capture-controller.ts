/**
 * CaptureController — turning the real page into something destructible, and
 * keeping it that way.
 *
 * The whole trick of this package lives here. The live DOM is rasterized into a
 * canvas, the real DOM is hidden (`visibility`, so layout and scrolling
 * survive), and the copy becomes the page — after which destruction removes
 * actual content pixels rather than drawing over them.
 *
 * There are two ways to take that raster, and this owns the choice between
 * them and the fallback between them:
 *
 * - **snapshot** — html-to-image's foreignObject technique. Works everywhere;
 *   the page is frozen at activation.
 * - **live** — Chrome's experimental `drawElementImage`. The page stays live
 *   underneath and is re-captured roughly once a second, wounds preserved.
 *   Failures here always fall back to snapshot rather than breaking the toy.
 *
 * It also owns everything that has to happen *before* the real DOM disappears:
 * harvesting the page's furniture for the demolition tool and mapping where
 * the text is for the surface shader. After `enterContentMode` there is
 * nothing left to measure.
 */

import {
  defaultCaptureFilter,
  MAX_CAPTURE_HEIGHT,
  measureCapture,
  pickPixelRatio,
  RAGELAYER_IGNORE_ATTR,
  resolvePageBackdrop,
} from "./capture";
<<<<<<< HEAD
import { ContentLayer, snapshotMatches, staleLiveSurfaces } from "./content";
import { documentRect, harvestElements, type PageElement } from "./elements";
import { firstRepaint, hideLiveRoot, LiveContentSource, supportsLiveCapture } from "./live";
import { isTransformed, type Overlay } from "./overlay";
||||||| 3f242f7
import { ContentLayer } from "./content";
import { harvestElements, type PageElement } from "./elements";
import { firstRepaint, hideLiveRoot, LiveContentSource, supportsLiveCapture } from "./live";
import type { Overlay } from "./overlay";
=======
import { ContentLayer } from "./content";
import { harvestElements, type PageElement } from "./elements";
import { firstRepaint, hideLiveRoot, LiveContentSource, supportsLiveCapture, twinOf } from "./live";
import type { Overlay } from "./overlay";
>>>>>>> d1ee275c9c0dce46061c9965592478dffcdf470b
import type { PerfCounterSink } from "./perf-counters";
import { makeSelectFilter, mayCopyStyles } from "./snapshot-select";
import { DEFAULT_SURFACE_PARAMS, type SurfaceParams } from "./surface";
import { buildTextMask } from "./textmask";
import type { CaptureMode, CaptureStatus, EngineErrorScope } from "./types";

export interface CaptureSettings {
  root: HTMLElement;
  mode: CaptureMode;
  liveRefreshMs: number;
  /**
   * Record page furniture so demolition can knock real elements loose. Pointless
   * without the physics world to hand the pieces to, so both have to be on.
   */
  harvestElements: boolean;
  physics: boolean;
  /** Map the page's text lines so the shader keeps glyphs crisp along tears. */
  textMask: boolean;
  filter: (node: Node) => boolean;
  /** `false` mounts the raw 2D canvas; an object overrides the shader defaults. */
  surface: Partial<SurfaceParams> | false | undefined;
  /** Engine telemetry sink, attached to every layer this controller owns. */
  perfCounters?: PerfCounterSink;
}

/** What the pipeline needs from the engine around it. */
export interface CaptureHost {
  readonly overlay: Overlay;
  /** Document size, already capped to what a canvas can hold. */
  docSize(): { width: number; height: number };
  /** The document rows a live refresh should cover — what the user can see. */
  refreshBand(): { y0: number; y1: number };
  /** Page furniture measured while the real layout still exists. */
  onElements(elements: PageElement[]): void;
  onStatusChange(): void;
  onError(scope: EngineErrorScope, message: string, cause?: unknown): void;
  /**
   * A fresh capture succeeded. Its geometry may differ from the last one, so
   * old pixel checkpoints describe a page that no longer exists.
   */
  onCaptureLanded(): void;
  hasCheckpoints(): boolean;
  /** A capture attempt finished, successfully or not. */
  onCaptureSettled(durationMs: number): void;
}

/**
 * How often a capture starts over because the page was resized under it. A
 * page that never stops changing size still opens, one resize behind.
 */
const MAX_RESIZE_RETRIES = 3;

function hasPlainContent(box: HTMLElement, summary: HTMLElement | null) {
  // Keep definitions, reference targets, controls and other special elements.
  // Even plain rows can contribute image requests or a font to the snapshot.
  // Named controls on a form can shadow its DOM methods.
  if (Element.prototype.closest.call(box, 'bdi, [dir="auto" i]')) return false;
  const font = getComputedStyle(box).fontFamily;
  for (const child of Element.prototype.querySelectorAll.call(box, "*")) {
    if (child === summary) continue;
    if (
      !(child instanceof HTMLElement) ||
      (!/^(div|section|p|span|b|strong|i|em|small|a|ul|ol|li|br|table|caption|colgroup|col|thead|tbody|tfoot|tr|th|td)$/.test(
        child.localName,
      ) &&
        (summary || !/^(article|h[1-6]|time|code)$/.test(child.localName))) ||
      child.matches("[id], [name], [is]")
    ) {
      return false;
    }
    const style = getComputedStyle(child);
    if (
      style.fontFamily !== font ||
      (style.backgroundImage && style.backgroundImage !== "none") ||
      (style.maskImage && style.maskImage !== "none")
    ) {
      return false;
    }
    // Stay clear of counters, generated content and positioned descendants
    // inside disclosures. These rows are not display:none.
    if (
      summary &&
      (style.position !== "static" ||
        style.display.includes("list-item") ||
        style.counterIncrement !== "none" ||
        style.counterReset !== "none" ||
        style.counterSet !== "none" ||
        getComputedStyle(child, "::before").content !== "none" ||
        getComputedStyle(child, "::after").content !== "none")
    ) {
      return false;
    }
  }
  return true;
}

function closedSummary(details: HTMLElement) {
  const summary = details.firstElementChild;
  const parent = details.parentElement;
  if (
    details.hasAttribute("open") ||
    details.childElementCount < 2 ||
    details.hasAttribute("name") ||
    !parent ||
    parent.closest("details") ||
    !(summary instanceof HTMLElement) ||
    summary.localName !== "summary" ||
    summary.childElementCount ||
    summary.hasAttribute("is") ||
    !defaultCaptureFilter(summary) ||
    !globalThis.CSS?.supports?.("selector(::details-content)")
  ) {
    return null;
  }
  // A closed details can show its contents through author CSS. Only rely on
  // a hidden block with the native summary in ordinary block flow.
  const content = getComputedStyle(details, "::details-content");
  const label = getComputedStyle(summary);
  const box = getComputedStyle(details);
  if (
    content.contentVisibility !== "hidden" ||
    content.display !== "block" ||
    content.height !== "0px" ||
    label.display !== "list-item" ||
    label.position !== "static" ||
    box.display !== "block" ||
    box.position !== "static" ||
    getComputedStyle(parent).display !== "block"
  ) {
    return null;
  }
  return summary;
}

function makeSnapshotFilter(root: HTMLElement) {
  const include = makeSelectFilter(root);
  const keepOnly = new WeakMap<Element, HTMLElement | null>();
  let canPrune: boolean | undefined;
  return (node: Node) => {
    const onlyChild = node.parentElement ? keepOnly.get(node.parentElement) : undefined;
    if (onlyChild !== undefined && node !== onlyChild) return false;
    if (!include(node)) return false;
    // Keep the container itself. html-to-image asks about each child before
    // descending, so rejecting just the direct children cuts off that walk.
    if (
      canPrune === false ||
      !(node instanceof HTMLElement) ||
      !node.childElementCount ||
      node.hasAttribute("is")
    ) {
      return true;
    }
    let summary: HTMLElement | null = null;
    if (node.localName === "details") {
      summary = closedSummary(node);
      if (!summary) return true;
    } else if (
      !/^(div|section|article|aside|nav|ul|ol|pre|table|dialog|form)$/.test(node.localName) ||
      (node.localName === "dialog" && node.hasAttribute("open")) ||
      getComputedStyle(node).display !== "none"
    ) {
      return true;
    }
    if ((canPrune ??= !mayCopyStyles(root)) && hasPlainContent(node, summary)) {
      keepOnly.set(node, summary);
    }
    return true;
  };
}

<<<<<<< HEAD
/** Elements that draw something of their own, whatever their styles say. */
const PAINTS_ITSELF =
  /^(AUDIO|CANVAS|EMBED|IFRAME|IMG|INPUT|METER|OBJECT|PROGRESS|SELECT|TEXTAREA|VIDEO)$/;

/** A transparent wrapper contributes only its descendants' painted boxes. */
function unpaintedOverlay(node: Element, style: CSSStyleDeclaration): boolean {
  if (!(node instanceof HTMLElement) || PAINTS_ITSELF.test(node.tagName)) return false;
  // So can a custom element, the only kind with a hyphen in its name.
  if (node.tagName.includes("-")) return false;
  // A list item has a marker, and a shadow tree can hold anything.
  if (style.display === "list-item" || node.shadowRoot) return false;
  const color = style.getPropertyValue("background-color");
  return (
    ((!color && style.position !== "fixed") ||
      color === "transparent" ||
      color === "rgba(0, 0, 0, 0)") &&
    (style.backgroundImage === "none" || style.backgroundImage === "initial") &&
    style.boxShadow === "none" &&
    [
      style.borderTopWidth,
      style.borderBottomWidth,
      style.borderLeftWidth,
      style.borderRightWidth,
    ].every((width) => width === "0px") &&
    ["::before", "::after"].every((pseudo) => {
      const { content } = getComputedStyle(node, pseudo);
      return !content || content === "none" || content === "normal";
    }) &&
    Array.from(node.childNodes).every(
      (child) => child instanceof Element || !child.textContent?.trim(),
    )
  );
}

type Box = ReturnType<typeof documentRect>;

function intersect(a: Box, b: Box | null): Box {
  if (!b) return a;
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x);
  const h = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y);
  return { x, y, w, h };
}

/** What a box is laid out in: if that stays with the window, and where it is cut off. */
interface Containing {
  fixed: boolean;
  clip: Box | null;
}

/** Whether `position: fixed` inside this element is relative to it, not the window. */
function containsFixed(style: CSSStyleDeclaration): boolean {
  const { filter, backdropFilter, perspective, willChange, contain } = style;
  return (
    isTransformed(style) ||
    [filter, backdropFilter, perspective].some((value) => !!value && value !== "none") ||
    /transform|translate|rotate|scale|perspective|filter/.test(willChange) ||
    /layout|paint|content|strict/.test(contain)
  );
}

function bodyPosition(): { x: number; y: number } {
  const { x, y } = documentRect(document.body, window.scrollX, window.scrollY);
  return { x, y };
||||||| 3f242f7
=======
// Width changes can affect height through wrapping or aspect-ratio.
const movesSiblings = (property: string) =>
  /^border(?:-[a-z]+)*-width$/.test(property) ||
  /^(line-height|font-size|letter-spacing|word-spacing)$/.test(property) ||
  /^(?:(?:min-|max-)?(?:height|width|block-size|inline-size)|(?:row-|column-)?gap|(?:margin|padding|flex|grid)[-\w]*)$/.test(
    property,
  );

const movesVertically = (property: string) =>
  movesSiblings(property) ||
  /^(transform|translate|scale|rotate|top|bottom|inset[-\w]*)$/.test(property);

// Web Animations exposes CSS properties such as row-gap as rowGap.
function keyframeProperties(effect: KeyframeEffect) {
  return effect
    .getKeyframes()
    .flatMap(Object.keys)
    .map((key) => key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`));
}

function movesProperty(animation: Animation, matches: (property: string) => boolean): boolean {
  if ("transitionProperty" in animation)
    return matches((animation as CSSTransition).transitionProperty);
  // A forwards fill still appears in getAnimations() after motion stops.
  if (animation.playState !== "running") return false;
  const effect = animation.effect as KeyframeEffect | null;
  return effect !== null && keyframeProperties(effect).some(matches);
}

const isMoving = (animation: Animation) => movesProperty(animation, movesVertically);

/**
 * `el[key]` as the element's own type defines it. A form's named fields shadow
 * its built-ins: with `<input name="children">`, `form.children` is that input.
 */
function builtIn<T extends Node, K extends keyof T>(el: T, key: K): T[K] {
  return el instanceof HTMLFormElement && typeof el[key] !== "function"
    ? Reflect.get(Object.getPrototypeOf(el), key, el)
    : el[key];
}

// A custom element can define an unrelated getAnimations, and a form field
// can shadow it. Ask the browser directly in both cases.
function animationsOf(el: Element, options?: GetAnimationsOptions) {
  if (el instanceof HTMLFormElement || el.localName.includes("-") || el.hasAttribute("is"))
    return Element.prototype.getAnimations.call(el, options);
  return el.getAnimations(options);
}

function laidOutChildren(el: Element, shadow = builtIn(el, "shadowRoot")) {
  const slot = el instanceof HTMLSlotElement ? el.assignedElements() : [];
  if (slot.length) return slot;
  // A custom element can expose its own unrelated children getter.
  return shadow
    ? shadow.children
    : (Reflect.get(Element.prototype, "children", el) as HTMLCollection);
}

/** An inline value and its priority, as `setProperty` takes them. */
type Inline = [value: string, priority: string];

function inline(style: CSSStyleDeclaration, property: string): Inline {
  return [style.getPropertyValue(property), style.getPropertyPriority(property)];
}

/** Inline visibility written over the page's own while in content mode. */
interface VisibilityEdit {
  el: HTMLElement;
  /** From the root down to the element, as they are laid out. */
  path: Element[];
  written: Inline;
  own: Inline;
}

/** Undo an edit on `el`, unless the page has written a value of its own since. */
function undoEdit({ written, own }: VisibilityEdit, el: Node | null) {
  const style = el && builtIn(el as HTMLElement, "style");
  if (style && `${inline(style, "visibility")}` === `${written}`) {
    style.setProperty("visibility", ...own);
  }
}

// Layout changes can move controls across the cap without resizing the page.
// Paint-only changes don't move boxes across the cap.
const capStyles = (css: string | null) =>
  (css ?? "")
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => entry && !/^(?:opacity|backface-visibility)\s*:/i.test(entry));

const isHorizontal = (entry: string) => /^transform\s*:\s*translateX\([^)]*\)$/i.test(entry);

type CapBox = { below: boolean; width: number; height: number };

function mayRestyle(
  { type, target, attributeName: name, oldValue, addedNodes, removedNodes }: MutationRecord,
  crossed: (el: Element) => boolean,
  boxes: WeakMap<Element, CapBox>,
): boolean {
  // Counter ticks can replace text nodes or edit them in place. Rewrapping
  // can move a sibling across the cap even inside a fixed-height section.
  if (type === "characterData" || type === "childList") {
    const container = target instanceof Element ? target : target.parentElement;
    if (
      container?.closest(`[${RAGELAYER_IGNORE_ATTR}]`) &&
      [...addedNodes, ...removedNodes].every((node) => node.nodeType === Node.TEXT_NODE)
    ) {
      const rect = builtIn(container, "getBoundingClientRect").call(container);
      const previous = boxes.get(container);
      // A fixed-size container can still reflow its own children.
      return (
        previous?.width !== rect.width || previous.height !== rect.height || crossed(container)
      );
    }
  }
  // Appending a section can grow scrollable overflow without resizing either root box.
  // Rechecking after a live mirror replacement would invalidate that mirror again.
  if (!name) return !(target instanceof HTMLCanvasElement);
  const value = Element.prototype.getAttribute.call(target, name);
  if (name === "style") {
    const next = capStyles(value);
    const previous = capStyles(oldValue);
    if (`${next}` === `${previous}`) return false;
    // A horizontal transform moves boxes vertically inside a rotated parent, and
    // is a containing block for absolute children. Mostly it does neither, so measure.
    const others = (entries: string[]) => `${entries.filter((entry) => !isHorizontal(entry))}`;
    return others(next) !== others(previous) || crossed(target as Element);
  }
  return (
    value !== oldValue &&
    // SVG attributes can drive CSS selectors too. Only skip path animation on the same side.
    (name !== "d" || (target as Element).localName !== "path" || crossed(target as Element))
  );
>>>>>>> d1ee275c9c0dce46061c9965592478dffcdf470b
}

export class CaptureController {
  /** Non-null once a capture has been attempted; `ready` once one succeeded. */
  private layer: ContentLayer | null = null;
  /** Non-null only while live mode is actually in use. */
  private liveSource: LiveContentSource | null = null;
  /** Check once for CSS that reacts to the body's new style attribute. */
  private initialLayout?: string;
  /** Shader settings for the destructible surface, applied on every capture. */
  private readonly surfaceParams: SurfaceParams;
  /** False when the host asked for `surface: false` — mount the 2D canvas raw. */
  private readonly shading: boolean;
  private root: HTMLElement | null;
<<<<<<< HEAD
  private previousRootVisibility: string | null = null;
  private capturedBodyAt: Overlay["bodyAt"] = null;
  private snapshotAt: Overlay["bodyAt"] = null;
  /** How far the saved snapshot is from where it was taken, in device pixels. */
  private movedBy = { x: 0, y: 0 };
  /** The text mask as it was captured. Moves start from it, as from `originalBase`. */
  private textMask: HTMLCanvasElement | null = null;
  private elements: PageElement[] = [];
  private elementSources = new WeakMap<PageElement, HTMLElement>();
  /** Painted boxes of the capture that don't follow the body's margins. */
  private fixedBoxes = new Map<Element, Box>();
  private originalBase: HTMLCanvasElement | null = null;
  /** Checkpoint canvases still reachable through undo or redo. */
  readonly snapshots = new Set<HTMLCanvasElement>();
||||||| 3f242f7
  private previousRootVisibility: string | null = null;
=======
  private previousRootVisibility: Inline | null = null;
  /**
   * What was written to show the content below the cap but nothing over the copy.
   * Non-null only in content mode on a page that is cut off at the cap.
   */
  private belowCap: VisibilityEdit[] | null = null;
  /**
   * Inline visibility outranks the page's stylesheets and what is inherited, so
   * when the page changes either, what it hides has to be looked up again.
   */
  private readonly restyles = new MutationObserver((records) => {
    if (
      records.some(
        (record) =>
          !this.host.overlay.container.contains(record.target) &&
          mayRestyle(record, (el) => this.crossed(el), this.boxes),
      )
    )
      this.lookAgainSoon();
  });
  /** Stops listening for popovers and transitions on disposal. */
  private readonly toggles = new AbortController();
  private readonly pageTransitions = new WeakSet<Animation>();
  /** What the last look at the page went into. Its animations are listed apart. */
  private shadows: ShadowRoot[] = [];
  private readonly boxes = new WeakMap<Element, CapBox>();
  private readonly moving = new Map<Element, Element>();
  private moveFrame = 0;
  private animationTimer = 0;
  private restyleTimer = 0;
>>>>>>> d1ee275c9c0dce46061c9965592478dffcdf470b
  private capturing = false;
  private refreshing = false;
  private refreshTimer = 0;
  /** Extra delay before the next live refresh after a failure; 0 when healthy. */
  private backoffMs = 0;
  private status: CaptureStatus = "idle";
  private unavailable: boolean;
  private disposed = false;

  constructor(
    private readonly host: CaptureHost,
    private readonly settings: CaptureSettings,
  ) {
    this.root = settings.root;
    this.shading = settings.surface !== false;
    // Applied before the first capture, so the very first frame is shaded the
    // way the host asked rather than snapping to it a frame later.
    this.surfaceParams = settings.surface
      ? { ...DEFAULT_SURFACE_PARAMS, ...settings.surface }
      : { ...DEFAULT_SURFACE_PARAMS };
    // Asked for live on a browser without the flag: record it up front so the
    // toolbar can say *why* it is in snapshot mode.
    this.unavailable = settings.mode === "live" && !supportsLiveCapture();
  }

  /** What the pipeline is doing. Changes reach the host as a status event. */
  get captureStatus(): CaptureStatus {
    return this.status;
  }

  /** Live mode was requested but the experimental API isn't available. */
  get liveUnavailable(): boolean {
    return this.unavailable;
  }

  /** The destructible page, or null until a capture has succeeded. */
  get content(): ContentLayer | null {
    return this.layer?.ready ? this.layer : null;
  }

  /** The root being captured. Null after disposal. */
  get contentRoot(): HTMLElement | null {
    return this.root;
  }

  /**
   * Install a ready-made layer, bypassing rasterization: mounts its canvas in
   * the right place in the stack and switches RageLayer onto it. For hosts
   * that pre-render their own page raster, and for tests that need a
   * destructible surface without driving the whole pipeline.
   */
  install(layer: ContentLayer | null) {
    this.layer = layer;
    if (!layer) return;
    layer.setPerfCounters(this.settings.perfCounters ?? null);
    this.host.overlay.damageCanvas.before(layer.canvas);
  }

  /** Rasterize the page and switch RageLayer onto the copy. */
  async capture() {
    if (this.capturing || this.disposed || !this.root) return;
    const startedAt = performance.now();
    this.capturing = true;
    this.releaseOriginalBase();
    this.setStatus("capturing");
    try {
      const layer = (this.layer ??= new ContentLayer());
      // Set before the capture: `adopt` is what brings the renderer up, so this
      // has to be known by then rather than applied to it afterwards.
      layer.shadingEnabled = this.shading;
      layer.setPerfCounters(this.settings.perfCounters ?? null);
      let geometry: ReturnType<typeof measureCapture>;
      let live: boolean;
      for (let retries = 0; ; retries++) {
        // Match the overlay's own geometry so the destructible surface, the void
        // and the fx canvas share one coordinate space.
        const doc = this.host.docSize();
        geometry = measureCapture(
          this.root,
          doc.width,
          doc.height,
          MAX_CAPTURE_HEIGHT,
          !!this.host.overlay.bodyAt,
        );
        const backdrop = resolvePageBackdrop(this.root);
        this.harvest();

        this.capturedBodyAt = this.host.overlay.bodyAt;
        // A static body can become positioned while this picture is saved.
        this.snapshotAt = this.capturedBodyAt ?? (document.body && bodyPosition());
        this.movedBy = { x: 0, y: 0 };
        this.recordFixedBoxes();
        live = await this.rasterize(layer, geometry, backdrop);
        if (this.disposed) return;
        if (!live) this.dropExcludedBoxes();
        // Rotating a phone mid-capture leaves a raster of the old layout, and
        // the resize handler only replaces captures that have landed.
        const now = this.host.docSize();
        const resized = now.width !== doc.width || now.height !== doc.height;
        if ((!resized && !this.bodyMoved()) || retries === MAX_RESIZE_RETRIES) break;
      }

      // The renderer is (re-)created by `adopt`, so its settings are re-applied
      // here rather than once at construction.
      layer.surfaceParams = { ...this.surfaceParams };
      this.applyTextMask(layer, geometry);

      // Content canvas sits between the void backdrop and the damage canvas.
      this.host.overlay.damageCanvas.before(layer.canvas);
      this.enterContentMode();
      this.host.onCaptureLanded();
      this.setStatus(live ? "live" : "snapshot");
      if (live) this.scheduleRefresh();
    } catch (err) {
      // Capture can fail (e.g. CORS-tainted resources). Fall back to
      // overlay-only damage rather than breaking the toy.
      this.host.onError("capture", "page capture failed, using overlay mode", err);
      this.layer?.dispose();
      this.layer = null;
      this.setStatus("idle");
    } finally {
      this.capturing = false;
      this.host.onCaptureSettled(performance.now() - startedAt);
    }
  }

  /**
   * Live mode: re-capture the page now, keeping every wound. No-op in snapshot
   * mode, or while a capture/refresh is already in flight.
   */
  async refresh() {
    const layer = this.layer;
    if (!this.liveSource || !layer?.ready || !layer.live) return;
    if (this.refreshing || this.capturing || this.disposed || !this.root) return;
    // A hidden tab still runs timers but its rAF is throttled to a crawl, and
    // the capture awaits two frames. Skip rather than pile up.
    if (document.hidden) return;
    this.refreshing = true;
    let { bodyAt } = this.host.overlay;
    try {
      // Settle the initial mirror before measuring. A resize or disposal can
      // take over while we wait for its paint record.
      const layout = this.initialLayout;
      let initial: HTMLCanvasElement | null = null;
      if (layout && this.liveSource.canRepaint) {
        // If inspecting the mirror fails, the regular capture can still work.
        initial = await this.liveSource[firstRepaint]().catch(() => null);
        if (this.disposed || this.capturing || !layer.ready || !layer.live) return;
        bodyAt = this.host.overlay.bodyAt;
      }
      const moved = this.bodyMoved();
      const doc = this.host.docSize();
      // A page shorter than the copy still fits on it. Waiting for the two to
      // match would freeze the picture while an animation moves the page's end.
      const height = Math.max(doc.height, layer.height);
      const geometry = measureCapture(this.root, doc.width, height, MAX_CAPTURE_HEIGHT, !!bodyAt);
      // A reflow invalidates the whole capture; the resize handler owns that.
      if (geometry.width !== layer.width || geometry.height !== layer.height) return;

      // On the first refresh, check for CSS reacting to the new body style, and
      // for a body that moved within its margins: the geometry is the same then.
      if (
        initial &&
        (moved ||
          !this.liveSource.canRepaint ||
          layout !== JSON.stringify([geometry, resolvePageBackdrop(this.root)]))
      ) {
        initial = null;
      }

      // Fast path: the mirror is already mounted and its animations run in step
      // with the page's, so a refresh is one draw call rather than a clone of
      // the whole DOM. Falls through to the full capture when the browser has
      // no paint events, or when the paint record went stale.
      const raster =
        (layout ? initial : this.liveSource.repaint(bodyAt)) ??
        (await this.liveSource.capture(this.root, geometry.width, geometry.height, layer.dpr, {
          source: geometry.source,
          rootSize: geometry.rootSize,
          backdrop: resolvePageBackdrop(this.root),
          bodyAt,
          filter: this.settings.filter,
          // Give the clone the page's own visibility back, so it draws as the page would.
          restore: (clone) => {
            for (const edit of this.belowCap ?? []) {
              undoEdit(edit, twinOf(this.root!, clone, edit.el));
            }
          },
        }));
      this.initialLayout = undefined;
      if (this.disposed || this.bodyMoved(bodyAt)) return;
      // After a move even offscreen rows are at the old position, and with
      // timed refreshes disabled scrolling won't replace them.
      layer.refreshBase(raster, moved ? undefined : this.host.refreshBand());
      if (moved) {
        // Keep the same targets and taken flags (undo indexes them by order).
        // A live layout can move individual elements by different amounts.
        for (const element of this.elements) {
          const node = this.elementSources.get(element);
          if (node) Object.assign(element, documentRect(node, window.scrollX, window.scrollY));
        }
        for (const surface of this.snapshots) staleLiveSurfaces.add(surface);
        this.applyTextMask(layer, geometry);
      }
      this.capturedBodyAt = bodyAt;
      // The refresh runs off a timer, not the frame loop — which parks itself
      // whenever nothing is animating. Presenting here pushes the recomposed
      // band through the surface renderer even on an idle page; otherwise the
      // new pixels sit in the texture source until the next tool use.
      layer.present();
      this.backoffMs = 0;
    } catch (err) {
      // A failed refresh just means the base is a little stale — the existing
      // pixels and all the destruction are still on screen. Back off (doubling
      // up to a minute) and keep retrying rather than giving up forever; a
      // success resets the backoff. The configured interval is never mutated.
      this.backoffMs = Math.min(
        60_000,
        Math.max(this.settings.liveRefreshMs * 4, this.backoffMs * 2),
      );
      this.host.onError("live-refresh", "live refresh failed, keeping last capture", err);
    } finally {
      this.refreshing = false;
      // Resize and visibility retries may both have run while awaiting paint.
      // Whoever asked for this refresh gets the page where it is now.
      if (this.bodyMoved(bodyAt)) await this.resumeLiveRefresh();
    }
  }

  /**
   * Put the real DOM's visibility back. Called on disposal, and on `pagehide`
   * so a bfcache-restored document never comes back blank.
   */
  exitContentMode() {
    if (this.root && this.previousRootVisibility !== null) {
      this.root.style.setProperty("visibility", ...this.previousRootVisibility);
      this.previousRootVisibility = null;
      for (const edit of this.belowCap ?? []) undoEdit(edit, edit.el);
      this.belowCap = null;
      window.cancelAnimationFrame(this.moveFrame);
      this.moveFrame = 0;
      this.moving.clear();
      window.clearInterval(this.animationTimer);
      this.animationTimer = 0;
      this.restyles.disconnect();
      clearTimeout(this.restyleTimer);
      this.restyleTimer = 0;
    }
    this.host.overlay.showVoid(false);
  }

  async resumeLiveRefresh() {
    if (this.layer?.live && this.bodyMoved()) await this.refresh();
  }

  private bodyMoved(from = this.capturedBodyAt): boolean {
    const { bodyAt, suspended } = this.host.overlay;
    // On its way somewhere: the overlay is placed again once it gets there.
    if (suspended) return false;
    return from?.x !== bodyAt?.x || from?.y !== bodyAt?.y;
  }

  savedSnapshotPosition(width: number, height: number) {
    const layer = this.content;
    if (!layer || layer.live || layer.width !== width || layer.height !== height) return null;
    return layer.damaged || this.host.hasCheckpoints() ? this.snapshotAt : null;
  }

  /**
   * A reflow changed the document's size or the body's position.
   * Tear the current capture down and take a fresh one.
   */
  recaptureAfterReflow() {
    if (this.disposed || !this.layer) return;
    const next = this.host.docSize();
    if (this.layer.width === next.width && this.layer.height === next.height) {
<<<<<<< HEAD
      if (!this.bodyMoved()) return;
      // A live refresh can move the page without losing the existing wounds.
      if (this.layer.live) {
        void this.refresh();
        return;
      }
      // Adopting a new raster would discard damage and undo history.
      if (this.layer.damaged || this.host.hasCheckpoints()) {
        const { bodyAt } = this.host.overlay;
        // The body can also have moved by no longer being positioned.
        const { x, y } = bodyAt ?? bodyPosition();
        // A page the host installed itself doesn't say where the body was.
        const start = this.snapshotAt ?? { x, y };
        const { dpr } = this.layer;
        this.moveSnapshot(Math.round((x - start.x) * dpr), Math.round((y - start.y) * dpr));
        this.capturedBodyAt = bodyAt;
        return;
      }
||||||| 3f242f7
    if (this.layer.width === next.width && this.layer.height === next.height) return;
=======
      // The capped size also hides growth below the cap (infinite scroll).
      return this.lookAgain();
>>>>>>> d1ee275c9c0dce46061c9965592478dffcdf470b
    }
    clearTimeout(this.refreshTimer);
    this.exitContentMode();
    this.layer.ready = false;
    void this.capture();
  }

<<<<<<< HEAD
  /** Move pristine pixels in the snapshot and its undo entries. Wounds and
   * marks differ from the pristine base and stay in document coordinates. */
  private moveSnapshot(dx: number, dy: number) {
    const layer = this.layer;
    const base = layer?.baseImage;
    if (!layer || !base || !this.root) return;
    if (!dx && !dy && !this.originalBase) return;

    const { width, height } = base;
    const source = base.getContext("2d")!;
    // Always sample the original. A previous move may have clipped either edge.
    if (!this.originalBase) {
      this.originalBase = document.createElement("canvas");
      this.originalBase.width = width;
      this.originalBase.height = height;
      this.originalBase.getContext("2d")!.drawImage(base, 0, 0);
    }
    // A menu before the bar it hangs out of: the bar's edges are the page's, so
    // the pixels behind both have to come from there.
    const fixed = Array.from(this.fixedBoxes.values(), ({ x, y, w, h }) => ({
      x: Math.round(x * layer.dpr),
      y: Math.round(y * layer.dpr),
      w: Math.round(w * layer.dpr),
      h: Math.round(h * layer.dpr),
    })).reverse();
    // A flattened snapshot has no pixels behind a fixed box. Bridge solid
    // backgrounds from matching edges, otherwise use the page backdrop.
    // Sampling the destination instead would duplicate unrelated content.
    const original = this.originalBase.getContext("2d")!;
    const strip = document.createElement("canvas");
    strip.width = width;
    strip.height = Math.min(128, height);
    const ctx = strip.getContext("2d", { willReadFrequently: true })!;
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = resolvePageBackdrop(this.root).color ?? "white";
    const surfaces = [layer.surface, ...this.snapshots].map((canvas) => ({
      canvas,
      previous: snapshotMatches.get(canvas),
      matches: null as Uint8Array | null,
    }));
    for (let top = 0; top < height; top += strip.height) {
      const h = Math.min(strip.height, height - top);
      ctx.clearRect(0, 0, width, h);
      if (dx || dy) ctx.fillRect(0, 0, width, h);
      ctx.drawImage(this.originalBase, dx, dy - top);
      if (dx || dy) {
        for (const box of fixed) {
          const { x, y, w } = box;
          const start = Math.max(y, top - dy, 0);
          const end = Math.min(y + box.h, top + h - dy, height);
          if (start >= end) continue;
          ctx.fillRect(x + dx, start + dy - top, w, end - start);
          if (x <= 0 || x + w >= width) continue;
          const left = original.getImageData(x - 1, start, 1, end - start);
          const right = original.getImageData(x + w, start, 1, end - start);
          const a = new Uint32Array(left.data.buffer);
          const b = new Uint32Array(right.data.buffer);
          for (let row = 0; row < a.length; row++) {
            if (a[row] !== b[row]) continue;
            const dest = start + row + dy - top;
            ctx.clearRect(x + dx, dest, w, 1);
            ctx.drawImage(this.originalBase, x - 1, start + row, 1, 1, x + dx, dest, w, 1);
          }
        }
      }
      for (const { x, y, w, h } of fixed) {
        if (y + h <= top || y >= top + strip.height) continue;
        ctx.clearRect(x, y - top, w, h);
        ctx.drawImage(this.originalBase, x, y, w, h, x, y - top, w, h);
      }
      const before = new Uint32Array(source.getImageData(0, top, width, h).data.buffer);
      const moved = ctx.getImageData(0, 0, width, h);
      const after = new Uint32Array(moved.data.buffer);
      for (const surface of surfaces) {
        const target = surface.canvas.getContext("2d")!;
        const image = target.getImageData(0, top, width, h);
        const pixels = new Uint32Array(image.data.buffer);
        for (let i = 0; i < pixels.length; i++) {
          const index = top * width + i;
          const bit = 1 << (index & 7);
          if (pixels[i] === before[i] && !((surface.previous?.[index >>> 3] ?? 0) & bit)) {
            pixels[i] = after[i];
          } else if (pixels[i] === after[i]) {
            // A decal now matches the page. Remember it for the next move.
            surface.matches ??= new Uint8Array(Math.ceil((width * height) / 8));
            surface.matches[index >>> 3] |= bit;
          }
        }
        target.putImageData(image, 0, top);
      }
      source.putImageData(moved, 0, top);
    }
    for (const { canvas, matches } of surfaces) {
      if (matches) snapshotMatches.set(canvas, matches);
      else snapshotMatches.delete(canvas);
    }
    // Targets inside fixed boxes stay with their pixels.
    // dx and dy are absolute device-pixel offsets from the original capture.
    for (const element of this.elements) {
      const node = this.elementSources.get(element);
      if (node && [...this.fixedBoxes.keys()].some((box) => box.contains(node))) continue;
      element.x += (dx - this.movedBy.x) / layer.dpr;
      element.y += (dy - this.movedBy.y) / layer.dpr;
    }
    this.movedBy = { x: dx, y: dy };
    this.moveTextMask(layer, fixed);
    if (!dx && !dy) this.releaseOriginalBase();
    layer.markSurface(0, 0, Math.max(layer.width, layer.height));
    layer.present();
  }

  /** Keep the text mask over the text that `moveSnapshot` moved. */
  private moveTextMask(layer: ContentLayer, fixed: Box[]) {
    const mask = this.textMask;
    if (!mask || !this.originalBase) return;
    const { width, height } = this.originalBase;
    const moved = document.createElement("canvas");
    moved.width = mask.width;
    moved.height = mask.height;
    const ctx = moved.getContext("2d")!;
    const { x: dx, y: dy } = this.movedBy;
    // In the snapshot's pixels, whatever the mask's own resolution.
    ctx.scale(mask.width / width, mask.height / height);
    ctx.drawImage(mask, dx, dy, width, height);
    for (const { x, y, w, h } of fixed) ctx.clearRect(x + dx, y + dy, w, h);
    ctx.beginPath();
    for (const { x, y, w, h } of fixed) {
      ctx.clearRect(x, y, w, h);
      ctx.rect(x, y, w, h);
    }
    ctx.clip();
    ctx.drawImage(mask, 0, 0, width, height);
    layer.setTextMask(moved);
  }

  /**
   * Note the fixed content that is about to be in the picture, and where. Only
   * now can it be told from what the page hides: later the whole root is hidden.
   */
  private recordFixedBoxes() {
    this.fixedBoxes.clear();
    const page: Containing = { fixed: false, clip: null };
    // `flow`, `absolute` and `fixed` are what a child of that position is laid
    // out in. `kept` are the boxes recorded around it, which keep what is in them.
    const walk = (
      parent: Element,
      flow: Containing,
      absolute: Containing,
      fixed: Containing,
      kept: Box[],
    ) => {
      // Not `children`, which a form control of that name would replace.
      for (let node = parent.firstElementChild; node; node = node.nextElementSibling) {
        const style = getComputedStyle(node);
        if (
          style.display === "none" ||
          style.opacity === "0" ||
          node.hasAttribute(RAGELAYER_IGNORE_ATTR)
        )
          continue;
        const { position, overflow } = style;
        const own = position === "fixed" ? fixed : position === "absolute" ? absolute : flow;
        let inside = own;
        let held = kept;
        if (own.fixed) {
          const box = documentRect(node, window.scrollX, window.scrollY);
          const shown = intersect(box, own.clip);
          if (overflow && overflow !== "visible") inside = { fixed: true, clip: shown };
          if (
            shown.w &&
            shown.h &&
            style.visibility === "visible" &&
            !kept.some((around) => {
              const { w, h } = intersect(shown, around);
              return w === shown.w && h === shown.h;
            }) &&
            !unpaintedOverlay(node, style)
          ) {
            this.fixedBoxes.set(node, shown);
            held = [...kept, shown];
          }
        }
        if (!node.firstElementChild) continue;
        const contains = containsFixed(style);
        walk(
          node,
          inside,
          contains || (position && position !== "static") ? inside : absolute,
          contains ? inside : fixed,
          held,
        );
      }
    };
    // A root inside such a wrapper, or a body that is one, takes them along too.
    let local = false;
    for (let el = this.root; el && el !== document.documentElement; el = el.parentElement) {
      local ||= containsFixed(getComputedStyle(el));
    }
    walk(this.root!, page, page, { fixed: !local, clip: null }, []);
  }

  /** Not while they are recorded: the host's filter may change the page. */
  private dropExcludedBoxes() {
    for (const box of this.fixedBoxes.keys()) {
      for (let el: Element | null = box; el && el !== this.root; el = el.parentElement) {
        if (this.settings.filter(el)) continue;
        this.fixedBoxes.delete(box);
        break;
      }
    }
  }

  private releaseOriginalBase() {
    if (!this.originalBase) return;
    this.originalBase.width = this.originalBase.height = 0;
    this.originalBase = null;
  }
||||||| 3f242f7
=======
  /** Wait at least 250 ms between checks, as each walks the whole page. */
  private lookAgainSoon = () => {
    this.restyleTimer ||= window.setTimeout(this.lookAgain, 250);
  };

  private onPageEvent = (event: Event) => {
    // Loads from a freshly mounted mirror must not invalidate that same mirror.
    if (
      this.liveSource &&
      event
        .composedPath()
        .some(
          (node) => node instanceof HTMLCanvasElement && node.hasAttribute(RAGELAYER_IGNORE_ATTR),
        )
    )
      return;
    this.lookAgainSoon();
  };

  // Inner scrolling and transitions can cross the boundary without changing
  // layout. Only redo the page walk when a box in the moving subtree crosses.
  private crossed(el: Element): boolean {
    const below = this.boxes.get(el)?.below;
    if (below === undefined) return false;
    const rect = builtIn(el, "getBoundingClientRect").call(el);
    const nowBelow = rect.top >= MAX_CAPTURE_HEIGHT - window.scrollY;
    if (below !== nowBelow) return true;
    for (const child of laidOutChildren(el)) {
      if (this.crossed(child)) return true;
    }
    return false;
  }

  private onScroll = ({ target }: Event) => {
    if (this.belowCap && target instanceof Element && this.crossed(target)) this.lookAgain();
  };

  private trackMove(el: Element, layout: boolean) {
    // Layout changes can propagate through any number of auto-sized ancestors.
    // Transforms only move the target and its descendants.
    const scope = (layout && this.root) || this.moving.get(el) || el;
    this.moving.set(el, scope);
    this.moveFrame ||= window.requestAnimationFrame(this.checkMoves);
    return scope;
  }

  private checkMoves = () => {
    this.moveFrame = 0;
    let checkedRoot = false;
    for (const [el, scope] of this.moving) {
      if (!checkedRoot && this.crossed(scope)) return this.lookAgain();
      if (scope === this.root) checkedRoot = true;
      const animations = animationsOf(el);
      if (!animations.some(isMoving)) this.moving.delete(el);
    }
    if (this.moving.size) this.moveFrame = window.requestAnimationFrame(this.checkMoves);
  };

  private onAnimation = ({ target }: Event) => {
    if (!this.belowCap || !(target instanceof Element)) return;
    for (const animation of animationsOf(target)) {
      if (isMoving(animation)) this.trackMove(target, movesProperty(animation, movesSiblings));
    }
  };

  private onMove = (event: Event) => {
    if (!this.belowCap || !movesVertically((event as TransitionEvent).propertyName)) return;
    if (event.type === "transitionstart" && event.target instanceof Element)
      this.trackMove(event.target, movesSiblings((event as TransitionEvent).propertyName));
    else this.lookAgainSoon();
  };

  private animationsIn(root: Element) {
    return [
      ...animationsOf(root, { subtree: true }),
      ...this.shadows.flatMap((shadow) => shadow.getAnimations?.() ?? []),
    ];
  }

  /**
   * Restoring and hiding the root makes everything with `transition: all` show for a
   * while longer. Looks can follow each other faster than that, which would leave the
   * page's controls clickable under the copy.
   */
  private settleVisibility(root: Element) {
    const settled = new Set<Animation>();
    let before: number;
    do {
      before = settled.size;
      for (const animation of this.animationsIn(root)) {
        if (
          (animation as CSSTransition).transitionProperty === "visibility" &&
          !this.pageTransitions.has(animation) &&
          !settled.has(animation)
        ) {
          settled.add(animation);
          animation.finish();
        }
      }
      // What inherits from a settled element can only now start its own transition.
    } while (settled.size > before);
  }

  /** Look again for content to keep visible below the cap. The capture itself still stands. */
  private lookAgain = () => {
    // Also with nothing to look for, as during a capture, or no later look would be set.
    clearTimeout(this.restyleTimer);
    this.restyleTimer = 0;
    if (!this.belowCap || !this.root) return;
    // Snapshot before undoing our edits. The page can start a delayed dismissal
    // at any time, and restoring visibility can itself start new transitions.
    for (const animation of this.animationsIn(this.root)) {
      if ((animation as CSSTransition).transitionProperty === "visibility")
        this.pageTransitions.add(animation);
    }
    this.exitContentMode();
    this.enterContentMode(true);
  };
>>>>>>> d1ee275c9c0dce46061c9965592478dffcdf470b

  dispose() {
    this.releaseOriginalBase();
    this.textMask = null;
    this.fixedBoxes.clear();
    this.disposed = true;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = 0;
    this.exitContentMode();
    this.toggles.abort();
    this.layer?.dispose();
    this.layer = null;
    this.liveSource?.dispose();
    this.liveSource = null;
    this.setStatus("idle");
    this.root = null;
    this.previousRootVisibility = null;
  }

  /**
   * Take the raster, preferring live and falling back to snapshot. Returns
   * whether the live path won.
   */
  private async rasterize(
    layer: ContentLayer,
    geometry: ReturnType<typeof measureCapture>,
    backdrop: ReturnType<typeof resolvePageBackdrop>,
  ): Promise<boolean> {
    if (this.settings.mode !== "snapshot" && supportsLiveCapture()) {
      try {
        await this.captureLive(layer, geometry, backdrop);
        return true;
      } catch (err) {
        // "live" was best-effort or explicit; either way a working toy beats a
        // broken one, so drop to the snapshot path.
        if (this.settings.mode === "live") {
          this.unavailable = true;
          this.host.onError("live-capture", "live capture failed, falling back to snapshot", err);
        }
      }
    }
    if (this.disposed) return false;

    layer.live = false;
    // A use reference can pull styles into the clone, so this tree is
    // ineligible. Preserve the original filter for the SVG capture path.
    const filter =
      this.settings.filter === defaultCaptureFilter &&
      !Element.prototype.querySelector.call(this.root!, "use")
        ? makeSnapshotFilter(this.root!)
        : this.settings.filter;
    await layer.capture(this.root!, geometry.width, geometry.height, filter, {
      source: geometry.source,
      hostFilter: this.settings.filter,
      rootSize: geometry.rootSize,
      backdrop,
      // A host filter may have side effects. Only the built-in filter can
      // safely run a second time during font discovery.
      fontFilter: this.settings.filter === defaultCaptureFilter ? defaultCaptureFilter : undefined,
      bodyAt: this.host.overlay.bodyAt,
    });
    if (!this.disposed) {
      this.liveSource?.dispose();
      this.liveSource = null;
    }
    return false;
  }

  /** First live capture: raster the page through `drawElementImage`. */
  private async captureLive(
    layer: ContentLayer,
    geometry: ReturnType<typeof measureCapture>,
    backdrop: ReturnType<typeof resolvePageBackdrop>,
  ) {
    const source = (this.liveSource ??= new LiveContentSource());
    layer.dpr = pickPixelRatio(geometry.width, geometry.height);
    const raster = await source.capture(this.root!, geometry.width, geometry.height, layer.dpr, {
      source: geometry.source,
      rootSize: geometry.rootSize,
      backdrop,
      bodyAt: this.host.overlay.bodyAt,
      filter: this.settings.filter,
    });
    if (this.disposed) throw new Error("disposed");
    this.initialLayout = JSON.stringify([geometry, backdrop]);
    // Set before adopt: `adopt` resets the wound buffers, and `live` decides
    // whether damage is recorded into them at all.
    layer.live = true;
    layer.adopt(raster, geometry.width, geometry.height);
  }

  /**
   * Map the page's furniture while the real layout still exists — after
   * `enterContentMode` there is nothing left to measure.
   */
  private harvest() {
    if (!this.settings.harvestElements || !this.settings.physics || !this.root) return;
    try {
      this.elements = harvestElements(this.root, this.settings.filter, this.elementSources);
      this.host.onElements(this.elements);
    } catch (err) {
      // A hostile layout shouldn't cost the user the whole toy.
      this.host.onError("element-harvest", "element harvest failed, demolition disabled", err);
      this.elements = [];
      this.host.onElements(this.elements);
    }
  }

  /**
   * Map where the page has type on it, so the shader can keep glyphs crisp
   * where a tear runs through them. Measures live line boxes, so it has to run
   * before the real DOM is hidden.
   */
  private applyTextMask(layer: ContentLayer, geometry: ReturnType<typeof measureCapture>) {
    this.textMask = null;
    if (!this.settings.textMask || !layer.shaded || !this.root) return;
    try {
      const { width, height } = geometry;
      this.textMask = buildTextMask(this.root, width, height, this.settings.filter);
      layer.setTextMask(this.textMask);
    } catch (err) {
      // Purely an enhancement; a page that resists measurement still works.
      this.host.onError("text-mask", "text mask failed, shading uniformly", err);
    }
  }

  /** Hide the real DOM but keep its layout (scrollbars, page height). Safe to repeat. */
  enterContentMode(rechecking = false) {
    if (!this.root || !this.layer?.ready) return;
    // Our own container un-hides itself — visibility, unlike display, can be
    // re-enabled on descendants. Done first, so as not to be taken for the page's doing.
    this.host.overlay.container.style.visibility = "visible";
    this.host.overlay.showVoid(true);
    const entering = this.previousRootVisibility === null;
    if (entering) this.previousRootVisibility = inline(this.root.style, "visibility");
    try {
      if (entering && this.layer.height >= MAX_CAPTURE_HEIGHT)
        this.keepBelowCap(this.root, rechecking);
      else this.hideRoot(this.root);
    } catch (error) {
      this.exitContentMode();
      throw error;
    }
  }

  private hideRoot(root: HTMLElement) {
    if (this.liveSource?.canRepaint && this.initialLayout) this.liveSource[hideLiveRoot](root);
    else root.style.visibility = "hidden";
  }

  /**
   * Hide the root, but not the topmost visible elements that start below the capture
   * cap. The copy does not reach them, so hiding them would leave nothing in their
   * place. Fixed elements stay hidden, inside those too: they follow the viewport, so
   * they would lie under the copy and take the clicks that pass through it. So do
   * those placed or moved above the cap, unless they are clipped there, and what
   * a box ending above the cap cuts off: scrolling in it brings that under the copy.
   * What is in the browser's top layer is over the copy, so that is kept wherever it
   * is in the page. Hidden, an open modal would still make everything else inert.
   * Only on entry: a repeat must not undo what the page has changed since.
   */
  private keepBelowCap(root: HTMLElement, rechecking: boolean) {
    // Only settle visibility transitions caused by hiding or restoring the root.
    // Remember transitions already running on entry across subsequent checks.
    const settledStyle = (el: Element, entering = false) => {
      for (const animation of animationsOf(el)) {
        const property = (animation as CSSTransition).transitionProperty;
        if (isMoving(animation)) this.trackMove(el, movesProperty(animation, movesSiblings));
        if (property !== "visibility") continue;
        if (entering) this.pageTransitions.add(animation);
        if (this.pageTransitions.has(animation)) {
          // The final inherited visibility can change without another mutation.
          // Listen only to the page's transitions so our edits cannot trigger a loop.
          animation.addEventListener?.("finish", this.lookAgainSoon, {
            once: true,
            signal: this.toggles.signal,
          });
        } else animation.finish();
      }
      return getComputedStyle(el);
    };
    const cap = MAX_CAPTURE_HEIGHT - window.scrollY;
    const found: VisibilityEdit[] = [];
    const path: Element[] = [];
    this.shadows = [];
    // `clipAt` is where in `path` the outermost box is that settles which side
    // of the cap its content is on, by cutting off what sticks out of it: a kept one,
    // or one that ends above the cap.
    const visit = (el: HTMLElement, kept: boolean, clipAt: number) => {
      if (el === this.host.overlay.container) return;
      const css = settledStyle(el, !rechecking);
      const measure = builtIn(el, "getBoundingClientRect");
      const rect = measure.call(el);
      this.boxes.set(el, { below: rect.top >= cap, width: rect.width, height: rect.height });
      // Plain XML nodes have no inline style, so only what is inside them can be kept.
      const style: CSSStyleDeclaration | undefined = builtIn(el, "style");
      // :is ignores top-layer selectors that this browser does not support.
      const onTop =
        el !== root &&
        Element.prototype.matches.call(el, ":is(:modal, :fullscreen, :popover-open)");
      // Sticky cannot leave its parent, so inside a kept element it is below the cap as well.
      let floats =
        !onTop &&
        css.display !== "contents" &&
        (css.position === "fixed" || (css.position === "sticky" && !kept));
      if (floats && css.position === "sticky" && css.bottom === "auto" && style) {
        // Only sticks downwards, so scrolling cannot carry it over the copy from a place
        // below the cap. Its rect says where it is stuck, so that is measured without.
        const own = inline(style, "position");
        style.setProperty("position", "static", "important");
        floats = measure.call(el).top < cap;
        style.setProperty("position", ...own);
      }
      // An absolute one may be placed against something outside of what clips here.
      let clipped = path.length - 1 >= clipAt;
      if (clipped && css.position === "absolute") {
        const holder = builtIn(el, "offsetParent");
        if (holder) clipped = path.indexOf(holder) >= clipAt;
        else if (el instanceof SVGElement && clipAt >= 0) {
          // SVG has no offsetParent. A static overflow box alone cannot
          // clip an SVG positioned against the page.
          clipped = path.slice(clipAt).some((ancestor) => {
            const { position, transform } = getComputedStyle(ancestor);
            return (position && position !== "static") || (transform && transform !== "none");
          });
        }
      }
      // What is not rendered, like the options of a closed select, measures as all zero.
      // That is no place on the page, so it stays with what is around it.
      const placed = rect.width || rect.height || builtIn(el, "getClientRects").call(el).length > 0;
      const below = placed ? rect.top >= cap : kept;
      const keep = onTop || (!floats && (clipped ? kept && clipAt >= 0 : below));
      // A modal can be an empty box around fixed content. A fixed control can
      // gain a box on :hover without any mutation or resize to trigger a recheck.
      const dormantFixed = css.position === "fixed" && css.display === "none";
      if (
        style &&
        keep !== kept &&
        css.visibility === "visible" &&
        // Even a zero-height box can paint overflowing text. Element children
        // are measured separately below.
        (onTop ||
          dormantFixed ||
          rect.width * rect.height > 0 ||
          // Generated content can paint outside an empty box.
          ["::before", "::after"].some((pseudo) => {
            const { content } = getComputedStyle(el, pseudo);
            return content && content !== "none" && content !== "normal";
          }) ||
          (css.display !== "contents" &&
            css.display !== "none" &&
            Array.from(builtIn(el, "childNodes")).some(
              (child) => child.nodeType === Node.TEXT_NODE && child.textContent?.trim(),
            )))
      ) {
        const own = inline(style, "visibility");
        // Keep the page's priority where possible so later priority changes are detectable.
        const written: Inline = keep ? ["visible", own[1]] : ["hidden", "important"];
        found.push({ el, path: [...path, el], written, own });
        kept = keep;
      }
      if (onTop) return;
      // Follow the laid-out children, including slotted content in web components.
      const shadow = builtIn(el, "shadowRoot");
      if (shadow) this.shadows.push(shadow);
      // The overflow of <html> and <body> is the viewport's, so they cut nothing off.
      const clips =
        css.overflowY !== "visible" &&
        css.display !== "contents" &&
        // Ordinary inline boxes do not clip overflow, even with overflow: hidden.
        !(el instanceof HTMLElement && css.display === "inline") &&
        !Node.prototype.contains.call(el, document.body) &&
        // With a clip margin, content still shows some way outside of the box.
        !(css.overflowY === "clip" && /[1-9]/.test(css.overflowClipMargin)) &&
        (kept || rect.bottom <= cap);
      // Of what floats, only what is on top can be kept: -1 has all the rest cut off. It
      // may still show, in a kept element: a wrapper with no area is not hidden itself.
      const clip = floats ? -1 : clipped ? clipAt : clips ? path.length : Infinity;
      path.push(el);
      for (const child of laidOutChildren(el, shadow)) visit(child as HTMLElement, kept, clip);
      path.pop();
    };
    // Before hiding the root, while the page's own hiding can be told apart.
    visit(root, false, Infinity);
    this.hideRoot(root);
    // A fixed element that still shows does so by itself, as our own toolbar has
    // to. Read from the root down: a transition on an ancestor is inherited.
    this.belowCap = found.filter(
      ({ path, written }) =>
        written[0] === "visible" ||
        path.map((el) => settledStyle(el)).pop()!.visibility !== "visible",
    );
    for (const { el, written } of this.belowCap) {
      builtIn(el, "style").setProperty("visibility", ...written);
    }
    // A stylesheet's inherit or unset !important can still inherit the hidden root.
    // Batch the reads before raising priority only where the normal override lost.
    const inherited = this.belowCap.filter(
      ({ el, written }) =>
        written[0] === "visible" && !written[1] && settledStyle(el).visibility === "hidden",
    );
    for (const { el, written } of inherited) {
      written[1] = "important";
      builtIn(el, "style").setProperty("visibility", ...written);
    }
    if (rechecking) this.settleVisibility(root);
    const edited = new Set<Element>(this.belowCap.map(({ el }) => el));
    const holdsBelow = (el: Element): boolean =>
      Array.from(laidOutChildren(el)).some(
        (child) => edited.has(child) || this.boxes.get(child)?.below || holdsBelow(child),
      );
    // Element.animate() has no start event. Discover scripted motion without
    // walking the page, then use the same frame checks as for CSS animations.
    // Check the previous targets once more when a fill is cancelled or removed.
    let previous = new Set<Element>();
    let visibility: Map<Animation, string> | undefined;
    const checkAnimations = () => {
      const nextVisibility = new Map<Animation, string>();
      const current = new Set<Element>();
      for (const animation of this.animationsIn(root)) {
        if ("transitionProperty" in animation) continue;
        const effect = animation.effect as KeyframeEffect | null;
        const target = effect?.target;
        if (!target || !this.boxes.has(target)) continue;
        const keys = keyframeProperties(effect);
        // Keyframes, in a stylesheet too, can hide or show the controls inside their
        // target without moving any boxes. Go by how far they are: under the hidden
        // root, a missing first or last keyframe reads as hidden. Remember filled
        // animations too, until the page cancels them.
        if (keys.includes("visibility") && !effect.pseudoElement) {
          const progress = effect.getComputedTiming?.().progress ?? 0;
          const passed = effect
            .getKeyframes()
            .filter((frame) => "visibility" in frame && frame.computedOffset < progress);
          nextVisibility.set(
            animation,
            `${animation.playState} ${holdsBelow(target) && passed.length}`,
          );
        }
        // CSS motion announces itself with animationstart.
        if ("animationName" in animation || !keys.some(movesVertically)) continue;
        const layout = keys.some(movesSiblings);
        current.add(this.trackMove(target, layout));
      }
      if (visibility) {
        if (visibility.size !== nextVisibility.size) return this.lookAgain();
        for (const [animation, value] of nextVisibility) {
          if (visibility.get(animation) !== value) return this.lookAgain();
        }
      }
      visibility = nextVisibility;
      for (const scope of previous) {
        if (!current.has(scope) && this.crossed(scope)) return this.lookAgain();
      }
      previous = current;
    };
    checkAnimations();
    this.animationTimer = window.setInterval(checkAnimations, 200);
    // All that is looked into is watched, also with nothing to show: that may change.
    // Adding a listener again is ignored, so those stay on until dispose.
    for (const scope of [document, root.getRootNode(), ...this.shadows]) {
      this.restyles.observe(scope, {
        subtree: true,
        childList: true,
        characterData: true,
        attributeOldValue: true,
      });
      const options = { capture: true, signal: this.toggles.signal };
      scope.addEventListener("load", this.onPageEvent, options);
      scope.addEventListener("toggle", this.onPageEvent, options);
      scope.addEventListener("input", this.onPageEvent, options);
      scope.addEventListener("change", this.onPageEvent, options);
      scope.addEventListener("focus", this.onPageEvent, options);
      scope.addEventListener("blur", this.onPageEvent, options);
      scope.addEventListener("mouseover", this.onPageEvent, options);
      scope.addEventListener("mouseout", this.onPageEvent, options);
      scope.addEventListener("scroll", this.onScroll, options);
      scope.addEventListener("animationstart", this.onAnimation, options);
      scope.addEventListener("transitionstart", this.onMove, options);
      scope.addEventListener("transitionend", this.onMove, options);
      scope.addEventListener("transitioncancel", this.onMove, options);
    }
  }

  private scheduleRefresh() {
    clearTimeout(this.refreshTimer);
    if (this.settings.liveRefreshMs <= 0 || this.disposed) return;
    this.refreshTimer = window.setTimeout(
      () => {
        void this.refresh().then(() => this.scheduleRefresh());
      },
      Math.max(this.settings.liveRefreshMs, this.backoffMs),
    );
  }

  private setStatus(status: CaptureStatus) {
    if (this.status === status) return;
    this.status = status;
    this.host.onStatusChange();
  }
}
