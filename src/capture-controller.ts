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
import { ContentLayer, snapshotMatches, staleLiveSurfaces } from "./content";
import { documentRect, harvestElements, type PageElement } from "./elements";
import { firstRepaint, hideLiveRoot, LiveContentSource, supportsLiveCapture } from "./live";
import { isTransformed, type Overlay } from "./overlay";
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
      this.root.style.visibility = this.previousRootVisibility;
      this.previousRootVisibility = null;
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
    }
    clearTimeout(this.refreshTimer);
    this.exitContentMode();
    this.layer.ready = false;
    void this.capture();
  }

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

  dispose() {
    this.releaseOriginalBase();
    this.textMask = null;
    this.fixedBoxes.clear();
    this.disposed = true;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = 0;
    this.exitContentMode();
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
  enterContentMode() {
    if (!this.root || !this.layer?.ready) return;
    if (this.previousRootVisibility === null) {
      this.previousRootVisibility = this.root.style.visibility;
    }
    // Our own container un-hides itself — visibility, unlike display, can be
    // re-enabled on descendants.
    if (this.liveSource?.canRepaint && this.initialLayout) this.liveSource[hideLiveRoot](this.root);
    else this.root.style.visibility = "hidden";
    this.host.overlay.container.style.visibility = "visible";
    this.host.overlay.showVoid(true);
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
