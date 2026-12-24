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

import { MAX_CAPTURE_HEIGHT, measureCapture, pickPixelRatio, resolvePageBackdrop } from "./capture";
import { ContentLayer } from "./content";
import { harvestElements, type PageElement } from "./elements";
import { LiveContentSource, supportsLiveCapture, twinOf } from "./live";
import type { Overlay } from "./overlay";
import type { PerfCounterSink } from "./perf-counters";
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
  /** A capture attempt finished, successfully or not. */
  onCaptureSettled(durationMs: number): void;
}

/**
 * How often a capture starts over because the page was resized under it. A
 * page that never stops changing size still opens, one resize behind.
 */
const MAX_RESIZE_RETRIES = 3;

/** Shortest wait between looks at what the page restyled; each goes over all of the page. */
const RESTYLE_WAIT_MS = 250;

/**
 * What the browser puts on top of everything, our copy included. In `:is`, as a
 * selector this browser does not know would otherwise throw.
 */
const TOP_LAYER = ":is(:modal, :fullscreen, :popover-open)";

/**
 * The style of `el` as things stand. Hiding the root, or leaving content mode,
 * starts a visibility transition on anything with `transition: all`, which reads
 * as hidden until its first frame on the way in and as visible until its last on
 * the way out, so that is settled first.
 */
function settledStyle(el: Element): CSSStyleDeclaration {
  for (const animation of el.getAnimations()) {
    if ((animation as CSSTransition).transitionProperty === "visibility") animation.finish();
  }
  return getComputedStyle(el);
}

/**
 * `el[key]` as the element's own type defines it. A form's named fields shadow
 * its built-ins: with `<input name="children">`, `form.children` is that input.
 */
function builtIn<K extends "children" | "offsetParent" | "style">(
  el: HTMLElement,
  key: K,
): HTMLElement[K] {
  return Reflect.get(Object.getPrototypeOf(el), key, el);
}

/**
 * The elements laid out directly inside `el`. What a web component is given shows
 * up where its shadow root has a slot for it, such as in a fixed bar in there.
 */
function laidOutIn(el: HTMLElement): Iterable<Element> {
  if (el.shadowRoot) return el.shadowRoot.children;
  const slotted = el instanceof HTMLSlotElement ? el.assignedElements() : [];
  return slotted.length > 0 ? slotted : builtIn(el, "children");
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

/**
 * Could this change show or hide something? Animations rewrite inline styles and
 * SVG shapes on every frame, so of the former only the visibility counts, but not
 * `backface-visibility` and the like, and the latter are left out.
 */
function mayRestyle({ target, attributeName, oldValue }: MutationRecord): boolean {
  const [now, before] = [(target as Element).getAttribute(attributeName!), oldValue].map((value) =>
    attributeName === "style" ? value?.match(/(?:^|;)\s*visibility\s*:\s*([^;]*)/i)?.[1] : value,
  );
  return (
    now !== before && (/^(class|style)$/.test(attributeName!) || target instanceof HTMLElement)
  );
}

export class CaptureController {
  /** Non-null once a capture has been attempted; `ready` once one succeeded. */
  private layer: ContentLayer | null = null;
  /** Non-null only while live mode is actually in use. */
  private liveSource: LiveContentSource | null = null;
  /** Shader settings for the destructible surface, applied on every capture. */
  private readonly surfaceParams: SurfaceParams;
  /** False when the host asked for `surface: false` — mount the 2D canvas raw. */
  private readonly shading: boolean;
  private root: HTMLElement | null;
  private previousRootVisibility: string | null = null;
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
    if (records.some(mayRestyle)) this.lookAgainSoon();
  });
  /** Stops listening for popovers, which open without changing an attribute. */
  private readonly toggles = new AbortController();
  private restyleTimer = 0;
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
        geometry = measureCapture(this.root, doc.width, doc.height, MAX_CAPTURE_HEIGHT);
        const backdrop = resolvePageBackdrop(this.root);
        this.harvest();

        live = await this.rasterize(layer, geometry, backdrop);
        if (this.disposed) return;
        // Rotating a phone mid-capture leaves a raster of the old layout, and
        // the resize handler only replaces captures that have landed.
        const now = this.host.docSize();
        const resized = now.width !== doc.width || now.height !== doc.height;
        if (!resized || retries === MAX_RESIZE_RETRIES) break;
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
    try {
      const doc = this.host.docSize();
      // A page shorter than the copy still fits on it. Waiting for the two to
      // match would freeze the picture while an animation moves the page's end.
      const height = Math.max(doc.height, layer.height);
      const geometry = measureCapture(this.root, doc.width, height, MAX_CAPTURE_HEIGHT);
      // A reflow invalidates the whole capture; the resize handler owns that.
      if (geometry.width !== layer.width || geometry.height !== layer.height) return;

      // Fast path: the mirror is already mounted and its animations run in step
      // with the page's, so a refresh is one draw call rather than a clone of
      // the whole DOM. Falls through to the full capture when the browser has
      // no paint events, or when the paint record went stale.
      const raster =
        this.liveSource.repaint() ??
        (await this.liveSource.capture(this.root, geometry.width, geometry.height, layer.dpr, {
          source: geometry.source,
          rootSize: geometry.rootSize,
          backdrop: resolvePageBackdrop(this.root),
          filter: this.settings.filter,
          // Give the clone the page's own visibility back, so it draws as the page would.
          restore: (clone) => {
            for (const edit of this.belowCap ?? []) {
              undoEdit(edit, twinOf(this.root!, clone, edit.el));
            }
          },
        }));
      if (this.disposed) return;
      // Refresh only what the user can see plus a screen either side — the page
      // below the fold keeps last refresh's (still pristine) pixels.
      layer.refreshBase(raster, this.host.refreshBand());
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
      for (const edit of this.belowCap ?? []) undoEdit(edit, edit.el);
      this.belowCap = null;
      this.restyles.disconnect();
      clearTimeout(this.restyleTimer);
      this.restyleTimer = 0;
    }
    this.host.overlay.showVoid(false);
  }

  /**
   * A reflow changed the document's size, which invalidates the whole raster.
   * Tear the current capture down and take a fresh one.
   */
  recaptureAfterReflow() {
    if (this.disposed || !this.layer) return;
    const next = this.host.docSize();
    if (this.layer.width === next.width && this.layer.height === next.height) {
      // The capped size also hides growth below the cap (infinite scroll).
      return this.lookAgain();
    }
    clearTimeout(this.refreshTimer);
    this.exitContentMode();
    this.layer.ready = false;
    void this.capture();
  }

  private lookAgainSoon = () => {
    this.restyleTimer ||= window.setTimeout(() => this.lookAgain(), RESTYLE_WAIT_MS);
  };

  /** Look again for content to keep visible below the cap. The capture itself still stands. */
  private lookAgain() {
    // Also with nothing to look for, as during a capture, or no later look would be set.
    clearTimeout(this.restyleTimer);
    this.restyleTimer = 0;
    if (!this.belowCap) return;
    this.exitContentMode();
    this.enterContentMode();
  }

  dispose() {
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
    await layer.capture(this.root!, geometry.width, geometry.height, this.settings.filter, {
      source: geometry.source,
      rootSize: geometry.rootSize,
      backdrop,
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
      filter: this.settings.filter,
    });
    if (this.disposed) throw new Error("disposed");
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
      this.host.onElements(harvestElements(this.root, this.settings.filter));
    } catch (err) {
      // A hostile layout shouldn't cost the user the whole toy.
      this.host.onError("element-harvest", "element harvest failed, demolition disabled", err);
      this.host.onElements([]);
    }
  }

  /**
   * Map where the page has type on it, so the shader can keep glyphs crisp
   * where a tear runs through them. Measures live line boxes, so it has to run
   * before the real DOM is hidden.
   */
  private applyTextMask(layer: ContentLayer, geometry: ReturnType<typeof measureCapture>) {
    if (!this.settings.textMask || !layer.shaded || !this.root) return;
    try {
      layer.setTextMask(
        buildTextMask(this.root, geometry.width, geometry.height, this.settings.filter),
      );
    } catch (err) {
      // Purely an enhancement; a page that resists measurement still works.
      this.host.onError("text-mask", "text mask failed, shading uniformly", err);
    }
  }

  /** Hide the real DOM but keep its layout (scrollbars, page height). Safe to repeat. */
  enterContentMode() {
    if (!this.root || !this.layer?.ready) return;
    // Our own container un-hides itself — visibility, unlike display, can be
    // re-enabled on descendants. Done first, so as not to be taken for the page's doing.
    this.host.overlay.container.style.visibility = "visible";
    if (this.previousRootVisibility === null) {
      this.previousRootVisibility = this.root.style.visibility;
      if (this.layer.height >= MAX_CAPTURE_HEIGHT) this.keepBelowCap(this.root);
    }
    this.root.style.visibility = "hidden";
    this.host.overlay.showVoid(true);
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
  private keepBelowCap(root: HTMLElement) {
    const found: VisibilityEdit[] = [];
    const ancestors: Element[] = [];
    // All that is looked into is watched, also with nothing to show: that may change.
    const scopes = [document, root.getRootNode()];
    // `clipAt` is where in `ancestors` the outermost box is that settles which side
    // of the cap its content is on, by cutting off what sticks out of it: a kept one,
    // or one that ends above the cap.
    const visit = (el: HTMLElement, inKept: boolean, clipAt: number) => {
      if (el === this.host.overlay.container) return;
      const { visibility, display, position, bottom, overflowY } = settledStyle(el);
      const rect = el.getBoundingClientRect();
      // Plain XML nodes have no inline style, so only what is inside them can be kept.
      const style: CSSStyleDeclaration | undefined = builtIn(el, "style");
      const onTop = el !== root && Element.prototype.matches.call(el, TOP_LAYER);
      // Sticky cannot leave its parent, so inside a kept element it is below the cap as well.
      let floats =
        !onTop &&
        display !== "contents" &&
        (position === "fixed" || (position === "sticky" && !inKept));
      if (floats && position === "sticky" && bottom === "auto" && style) {
        // Only sticks downwards, so scrolling cannot carry it over the copy from a place
        // below the cap. Its rect says where it is stuck, so that is measured without.
        const own = inline(style, "position");
        style.setProperty("position", "static", "important");
        floats = el.getBoundingClientRect().top + window.scrollY < MAX_CAPTURE_HEIGHT;
        style.setProperty("position", ...own);
      }
      // An absolute one may be placed against something outside of what clips here.
      // SVG does not say what it is placed against, so there its parent has to do.
      const holder = position === "absolute" ? builtIn(el, "offsetParent") : null;
      const clipped = ancestors.indexOf(holder ?? ancestors[ancestors.length - 1]) >= clipAt;
      const below = clipped
        ? inKept && clipAt >= 0
        : rect.top + window.scrollY >= MAX_CAPTURE_HEIGHT;
      const keep = onTop || (below && !floats);
      let kept = inKept;
      // A modal can be an empty box around fixed content.
      const sized = onTop || rect.width * rect.height > 0;
      if (style && keep !== inKept && visibility === "visible" && sized) {
        const own = inline(style, "visibility");
        // Shown with the page's own priority, or its stylesheet could win where it
        // did not before. Hidden as important, to tell it from the page hiding it too.
        const written: Inline = keep ? ["visible", own[1]] : ["hidden", "important"];
        found.push({ el, path: [...ancestors, el], written, own });
        kept = keep;
      }
      if (onTop) return;
      if (el.shadowRoot) scopes.push(el.shadowRoot);
      // The overflow of <html> and <body> is the viewport's, so they cut nothing off.
      const clips =
        overflowY !== "visible" &&
        display !== "contents" &&
        !Node.prototype.contains.call(el, document.body) &&
        (kept || rect.bottom + window.scrollY <= MAX_CAPTURE_HEIGHT);
      // Of what floats, only what is on top can be kept: -1 has all the rest cut off. It
      // may still show, in a kept element: a wrapper with no area is not hidden itself.
      const clip = floats ? -1 : clipped ? clipAt : clips ? ancestors.length : Infinity;
      ancestors.push(el);
      for (const child of laidOutIn(el)) visit(child as HTMLElement, kept, clip);
      ancestors.pop();
    };
    // Before hiding the root, while the page's own hiding can be told apart.
    visit(root, false, Infinity);
    root.style.visibility = "hidden";
    // A fixed element that still shows does so by itself, as our own toolbar has
    // to. Read from the root down: a transition on an ancestor is inherited.
    this.belowCap = found.filter(
      ({ path, written }) =>
        written[0] === "visible" || path.map(settledStyle).pop()!.visibility !== "visible",
    );
    for (const { el, written } of this.belowCap) {
      builtIn(el, "style").setProperty("visibility", ...written);
    }
    // Adding a listener again is ignored, so those stay on until dispose.
    const { signal } = this.toggles;
    for (const scope of scopes) {
      this.restyles.observe(scope, { subtree: true, attributeOldValue: true });
      scope.addEventListener("toggle", this.lookAgainSoon, { capture: true, signal });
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
