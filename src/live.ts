/**
 * LiveContentSource — page capture via Chrome's experimental HTML-in-Canvas API
 * (`CanvasRenderingContext2D.drawElementImage`, behind
 * `chrome://flags/#canvas-draw-element`).
 *
 * See HTML-IN-CANVAS.md for the research this is built on. The short version:
 *
 * `drawElementImage()` only accepts an element that is an *immediate child of a
 * `<canvas content="drawable">`* and that generated boxes in the previous rendering
 * update. There is no way to point it at the live page, so we mirror a pruned
 * clone of the capture root into a host canvas and draw that. What the API buys
 * us is not live DOM — it is speed: ~6 ms per capture versus 0.5–2 s for the
 * html-to-image path, which is cheap enough to re-capture roughly once a second
 * and keep the page ticking underneath the destruction.
 *
 * Two non-obvious things this file has to do, both measured:
 *
 * - **Freeze animations.** A fresh clone restarts CSS animations from t=0, so
 *   anything mid- or post-animation (a faded-in hero) captures wrong or blank.
 *   `freezeAnimations` copies the live element's current computed values for
 *   every animated property onto its twin with `!important`, which outranks CSS
 *   animations in the cascade.
 * - **Keep the host canvas painted.** Chrome drops the paint record for a
 *   subtree whose canvas isn't being painted, so `opacity: 0`, off-screen
 *   offsets and `clip-path: inset(100%)` all silently capture nothing. The host
 *   sits at `opacity: 0.005` behind every other layer instead.
 */

<<<<<<< HEAD
import { defaultCaptureFilter, type PageBackdrop, RAGELAYER_IGNORE_ATTR } from "./capture";

// The capture controller owns the transition to a hidden page.
export const hideLiveRoot = Symbol();
export const firstRepaint = Symbol();

// Native HTML elements that can host a shadow root. Custom elements always
// take the full capture path, including those not yet upgraded.
const SHADOW_HOST =
  /^(article|aside|blockquote|body|div|footer|h[1-6]|header|main|nav|p|section|span)$/;
||||||| 943ded8
import { type PageBackdrop, RAGELAYER_IGNORE_ATTR } from "./capture";
=======
import { copiedBodyDisplay, type PageBackdrop, RAGELAYER_IGNORE_ATTR } from "./capture";
>>>>>>> 214100d428b342ebc43fdc723fb4559132e67eec

/** Shape of the experimental 2D-context method we depend on. */
type DrawElementImageCtx = CanvasRenderingContext2D & {
  drawElementImage(element: Element, dx: number, dy: number): void;
};

/**
 * The rest of the HTML-in-Canvas surface: Chrome tells a drawable canvas
 * when its element content needs repainting, and `requestPaint()` asks for that
 * callback on the next rendering update. Shipped alongside `drawElementImage`,
 * but detected separately — a build could have one without the other.
 */
type PaintableCanvas = HTMLCanvasElement & {
  requestPaint(): void;
};

/**
 * Does this browser drive canvas repaints by event, as canvasui.dev's
 * components rely on? When true the mirror can be mounted once and redrawn on
 * demand, instead of being re-cloned for every refresh.
 */
export function supportsPaintEvents(): boolean {
  return (
    typeof HTMLCanvasElement !== "undefined" &&
    typeof (HTMLCanvasElement.prototype as Partial<PaintableCanvas>).requestPaint === "function" &&
    "onpaint" in HTMLCanvasElement.prototype
  );
}

/**
 * Is Chrome's HTML-in-Canvas API present?
 *
 * Note the name: the proposal was renamed from `drawElement` to
 * `drawElementImage`, and only the latter exists in shipping Chrome (verified
 * on 149). Detecting `drawElement` would report false on every browser that
 * actually has the feature.
 */
export function supportsLiveCapture(): boolean {
  return (
    typeof CanvasRenderingContext2D !== "undefined" &&
    typeof (CanvasRenderingContext2D.prototype as Partial<DrawElementImageCtx>).drawElementImage ===
      "function"
  );
}

/** Properties that appear in keyframe objects but aren't CSS properties. */
const NON_CSS_KEYFRAME_KEYS = new Set(["offset", "computedOffset", "easing", "composite"]);
const CAMEL = /[A-Z]/g;

function kebab(prop: string) {
  return prop.replace(CAMEL, (m) => `-${m.toLowerCase()}`);
}

/**
 * Child-index path from `root` down to `el`, or null if `el` isn't a
 * descendant. Indices are into `childNodes` (not `children`) so the path stays
 * valid for a `cloneNode(true)` twin, which preserves text nodes and comments.
 */
function pathTo(root: Node, el: Node): number[] | null {
  const path: number[] = [];
  let node: Node | null = el;
  while (node && node !== root) {
    const parent: Node | null = node.parentNode;
    if (!parent) return null;
    path.push(Array.prototype.indexOf.call(parent.childNodes, node));
    node = parent;
  }
  return node === root ? path.reverse() : null;
}

function nodeAt(root: Node, path: number[]): Node | null {
  let node: Node | null = root;
  for (const i of path) {
    node = node?.childNodes[i] ?? null;
    if (!node) return null;
  }
  return node;
}

/**
 * Pin every animated property to the value the *live* element currently shows.
 *
 * Without this the clone replays each animation from its start, so a page whose
 * content fades in on load captures as a blank page. Written with `!important`
 * because CSS animations outrank ordinary declarations — including inline ones.
 */
function freezeAnimations(root: HTMLElement, clone: HTMLElement) {
  let animations: Animation[];
  try {
    animations = root.getAnimations({ subtree: true });
  } catch {
    return; // getAnimations is well supported, but never break capture over it
  }
  for (const animation of animations) {
    // Only KeyframeEffect carries a target and keyframes; CSSAnimation and
    // CSSTransition both use it, which is everything we care about.
    const effect = animation.effect;
    if (!(effect instanceof KeyframeEffect)) continue;
    const target = effect.target;
    if (!target || target === root || !(target instanceof Element)) continue;
    const path = pathTo(root, target);
    if (!path) continue;
    const twin = nodeAt(clone, path);
    if (!(twin instanceof HTMLElement)) continue;

    const props = new Set<string>();
    for (const frame of effect.getKeyframes()) {
      for (const key of Object.keys(frame)) {
        if (!NON_CSS_KEYFRAME_KEYS.has(key)) props.add(kebab(key));
      }
    }
    if (props.size === 0) continue;

    const computed = getComputedStyle(target);
    for (const prop of props) {
      const value = computed.getPropertyValue(prop);
      if (value) twin.style.setProperty(prop, value, "important");
    }
    // Stop the clone's own copy of the animation from overriding the pin on the
    // next frame, and kill transitions so nothing eases away from it either.
    twin.style.setProperty("animation-name", "none", "important");
    twin.style.setProperty("transition", "none", "important");
  }
}

/** Keep subtree order within each target so clocks still pair by index. */
function animationsByTarget(root: Element, side: "source" | "clone") {
  const groups = new Map<Element, Animation[]>();
  try {
    for (const animation of root.getAnimations({ subtree: true })) {
      const effect = animation.effect;
      if (!(effect instanceof KeyframeEffect) || !(effect.target instanceof Element)) {
        if (side === "clone") return null;
        continue;
      }
      // Only the source used a subtree query before. Match twin.getAnimations()
      // on the clone, falling back if we can't distinguish pseudo-elements.
      if (side === "clone") {
        if (effect.pseudoElement === undefined) return null;
        if (effect.pseudoElement) continue;
      }
      const list = groups.get(effect.target);
      if (list) list.push(animation);
      else groups.set(effect.target, [animation]);
    }
  } catch {
    return null;
  }
  return groups;
}

/**
 * Phase-lock the clone's animations to the live page's, instead of pinning them
 * to a still.
 *
 * `freezeAnimations` is the right answer when the clone is thrown away after one
 * draw — a frozen twin captures the page as it looks *now*. A twin that stays
 * mounted wants the opposite: its animations should keep running, in step with
 * the real ones, so every repaint shows motion rather than the same still frame
 * forever. The cascade builds the same animations on the twin in the same order,
 * so matching them per element by index and copying `currentTime` across is
 * enough to put the two clocks together.
 */
function syncAnimationClocks(root: HTMLElement, clone: HTMLElement) {
  const byTarget = animationsByTarget(root, "source");
  if (!byTarget?.size) return;
  // Read before writing clocks. Each getAnimations() after a write can force
  // another style recalculation and scan of every animation on the page.
  const byTwin = animationsByTarget(clone, "clone");

  for (const [target, list] of byTarget) {
    const path = target === root ? [] : pathTo(root, target);
    if (!path) continue;
    const twin = path.length === 0 ? clone : nodeAt(clone, path);
    if (!(twin instanceof Element)) continue;
    let twins: Animation[];
    try {
      twins = byTwin ? (byTwin.get(twin) ?? []) : twin.getAnimations();
    } catch {
      continue;
    }
    for (let i = 0; i < list.length && i < twins.length; i++) {
      try {
        twins[i].currentTime = list[i].currentTime;
      } catch {
        // A finished or unresolved animation refuses the write; the twin's own
        // copy is already at the same place in that case.
      }
    }
  }
}

/**
 * Drop from the clone everything `filter` rejects — RageLayer's own overlay
 * and toolbar, framework dev tooling, anything the host excluded. This is the
 * clone-path equivalent of the `filter` option we hand to html-to-image, so
 * both capture modes honour the same `captureFilter`.
 */
function prune(el: Element, filter: (node: HTMLElement) => boolean) {
  for (const child of Array.from(el.children)) {
    if (child instanceof HTMLElement && !filter(child)) child.remove();
    else prune(child, filter);
  }
}

/**
 * Would this mutation change what the mirror shows?
 *
 * The mounted clone is a copy of the page at capture time, so any DOM change
 * inside the captured subtree makes it stale. The exception is a change inside
 * an element `filter` rejects — RageLayer's own toolbar, dev overlays —
 * which `prune` keeps out of the mirror anyway. `characterData` mutations
 * target text nodes, so the walk starts from the owning element.
 */
export function mutationTouchesCapture(
  root: HTMLElement,
  filter: (node: HTMLElement) => boolean,
  record: MutationRecord,
): boolean {
  let node: Node | null =
    record.target.nodeType === 1 ? record.target : record.target.parentElement;
  while (node && node !== root) {
    // Mirror `prune`: only HTMLElements are ever filtered out.
    if (node instanceof HTMLElement && !filter(node)) return false;
    node = node.parentElement;
  }
  return node === root;
}

export interface LiveCaptureOptions {
  /** Where the root's border box sits in the layer, in CSS px. */
  source: { x: number; y: number; width: number; height: number };
  rootSize?: { width: string; height: string };
  backdrop?: PageBackdrop;
  /** Where the overlay has a positioned <body>, if it was moved off its corner. */
  bodyAt?: { x: number; y: number } | null;
  filter: (node: HTMLElement) => boolean;
}

/**
 * Owns the offscreen `<canvas content="drawable">` mirror and turns the live DOM
 * into a fresh raster on demand. Stateless with respect to destruction — the
 * caller composites wounds back on top.
 */
export class LiveContentSource {
  private host: HTMLCanvasElement | null = null;
  private ctx: DrawElementImageCtx | null = null;
  private mounted: HTMLElement | null = null;
  private disposed = false;
<<<<<<< HEAD
  /** Geometry for the next refresh of the mounted mirror. */
  private last: { dx: number; dy: number; backdrop?: PageBackdrop } | null = null;
  /** A successful draw on a browser that can keep the clone's paint record current. */
  private reusable = false;
||||||| 943ded8
  /**
   * Everything a repaint needs to reproduce the last capture's geometry. Set by
   * `capture`, read by the `onpaint` handler — which Chrome may call at any
   * time, including on frames we did not ask for.
   */
  private last: { dx: number; dy: number; backdrop?: PageBackdrop } | null = null;
  /** True once `onpaint` is wired up on the host canvas. */
  private painting = false;
=======
  /**
   * Everything a repaint needs to reproduce the last capture's geometry. Set by
   * `capture`, read by the `onpaint` handler — which Chrome may call at any
   * time, including on frames we did not ask for.
   */
  private last:
    | ({ dx: number; dy: number } & Pick<LiveCaptureOptions, "backdrop" | "bodyAt">)
    | null = null;
  /** True once `onpaint` is wired up on the host canvas. */
  private painting = false;
>>>>>>> 214100d428b342ebc43fdc723fb4559132e67eec
  /**
   * Watches the real page for changes the mounted clone cannot show. A repaint
   * only redraws the clone, so without this a counter ticking in page DOM — or
   * anything inserted after the capture — would never reach the mirror.
   */
  private observer: MutationObserver | null = null;
  /** True once the page has changed in a way only a re-clone can pick up. */
  private stale = false;
  /** What the observer is currently judging mutations against. */
  private watched: { root: HTMLElement; filter: (node: HTMLElement) => boolean } | null = null;
  private cancelFirstPaint: (() => void) | null = null;

  /**
   * Can this source redraw without re-cloning the page?
   *
   * The clone is ~90% of a refresh (≈5 ms of the ≈6 ms); a redraw of an
   * already-mounted mirror is the remaining draw call. It also makes the mirror
   * genuinely live rather than a still: its animations run, phase-locked to the
   * page's, so each repaint shows them further along.
   *
   * What a repaint can *not* show is a DOM mutation — the clone is a copy, and
   * only CSS animations run on it. Once the mutation observer has seen the page
   * change, this reports false and the next refresh re-clones.
   */
  get canRepaint(): boolean {
    return this.reusable && !this.stale && this.mounted !== null && this.last !== null;
  }

  /**
   * Raster `root` at `dpr` into a canvas sized `width`×`height` CSS px.
   * Resolves with the canvas, or rejects if the experimental API refuses.
   */
  async capture(
    root: HTMLElement,
    width: number,
    height: number,
    dpr: number,
    options: LiveCaptureOptions,
  ): Promise<HTMLCanvasElement> {
    if (this.disposed) throw new Error("capture source is disposed");
    if (!supportsLiveCapture()) throw new Error("drawElementImage is unavailable");
    const host = this.ensureHost(width, height, dpr);

    // Clone first, then freeze, then prune: freezing walks child-index paths
    // from the live tree, so it has to run while the clone is still structurally
    // identical to it.
    //
    // Note what is *not* done here: the snapshot path re-anchors `position:
    // fixed` boxes to the document (`pinFixedDescendants`) so they capture where
    // the user sees them, and this path deliberately does not. Measured on
    // Chrome 149: moving a full-page `fixed inset(0)` overlay off the region it
    // used to cover makes `drawElementImage` silently drop the *other* content
    // there — the hero paragraph and every finished fade-in element vanish from
    // the raster while remaining `opacity: 1` in the clone's own DOM. Correcting
    // where a nav sits is not worth losing page content, so live mode keeps the
    // known caveat that viewport-anchored chrome captures at its document
    // position. See HTML-IN-CANVAS.md.
    // Arm the staleness watch before cloning: a mutation that lands while the
    // capture is awaiting its layout frames is not in the clone, and has to
    // mark it stale rather than slip through unseen.
    this.watchForMutations(root, options.filter);
    const clone = root.cloneNode(true) as HTMLElement;
    // A mirror that will stay mounted keeps its animations running and merely
    // syncs their clocks (below, once the cascade has built them); a mirror
    // that is redrawn by re-cloning has to be pinned to the current frame
    // instead, or every refresh restarts every animation from zero.
    const reusable = supportsPaintEvents();
    if (!reusable) freezeAnimations(root, clone);
    prune(clone, options.filter);

    // The engine hides the real root with `visibility: hidden` in content mode,
    // and cloneNode copies that inline style along with everything else.
    clone.style.visibility = "visible";
    if (options.rootSize) {
      clone.style.width = options.rootSize.width;
      clone.style.height = options.rootSize.height;
    } else {
      clone.style.width = `${options.source.width}px`;
    }
    if (options.backdrop?.image) Object.assign(clone.style, options.backdrop.image);

    let drawn = clone;
    let { x, y } = options.source;
    const { bodyAt } = options;
    if (root === document.body && bodyAt) {
      x = 0;
      drawn = boxed(clone, bodyAt.x, bodyAt.y - y, width, height);
    }
    drawn.setAttribute("drawable", "");
    if (this.mounted) host.replaceChild(drawn, this.mounted);
    else host.appendChild(drawn);
    this.mounted = drawn;

    // `drawElementImage` needs the element to have generated boxes in the
    // *previous* rendering update — drawing in the same task throws
    // InvalidStateError ("No cached paint record for element"). Two frames is
    // one to lay the clone out and one to be safely past that update.
    await nextFrame();
    await nextFrame();
    if (this.disposed) throw new Error("disposed during capture");

    // The cascade has now built the clone's own animations, so their clocks can
    // be put in step with the page's. Only meaningful on the repaint path — the
    // re-clone path froze them above instead.
    if (reusable) syncAnimationClocks(root, clone);

    // Everything below is in *device* pixels, under an identity transform.
    this.last = {
      dx: Math.round(x * dpr),
      dy: Math.round(y * dpr),
      backdrop: options.backdrop,
      bodyAt,
    };
    // A missing paint record must not look like a successful blank capture.
    // Allow one extra rendering update before the controller uses snapshot.
    if (!this.paint()) {
      if (reusable) (host as PaintableCanvas).requestPaint();
      await nextFrame();
      if (this.disposed || !this.paint()) throw new Error("Could not draw live capture");
    }
    // An animated clone can fire onpaint every frame. Only a refresh copies
    // the host into the visible layer, so leave those events unhandled.
    this.reusable = reusable;

    // Hand back a detached copy: the host canvas is reused by the next refresh,
    // and the caller keeps this one as its pristine base.
    const out = document.createElement("canvas");
    out.width = host.width;
    out.height = host.height;
    out.getContext("2d")!.drawImage(host, 0, 0);
    return out;
  }

  /**
   * Redraw the mounted mirror. Cheap — one `drawElementImage` against a clone
   * that is already laid out — and returns the *host* canvas rather than a copy,
   * so a refresh costs no allocation either.
   *
   * Returns null when there is nothing mounted to repaint, or it was drawn for
   * another `bodyAt`, which is the signal for the caller to fall back to
   * `capture`.
   */
<<<<<<< HEAD
  repaint(): HTMLCanvasElement | null {
    this.checkPendingMutations();
    if (!this.canRepaint || this.disposed) return null;
||||||| 943ded8
  repaint(): HTMLCanvasElement | null {
    if (!this.canRepaint || this.disposed) return null;
=======
  repaint(bodyAt?: LiveCaptureOptions["bodyAt"]): HTMLCanvasElement | null {
    if (!this.canRepaint || this.disposed || this.last?.bodyAt !== bodyAt) return null;
>>>>>>> 214100d428b342ebc43fdc723fb4559132e67eec
    const host = this.host!;
    // Draw the latest paint record now and request a fresh one for next time.
    (host as PaintableCanvas).requestPaint();
    return this.paint() ? host : null;
  }

  /**
   * Draw the mounted clone into the host, backdrop first.
   *
   * Everything here is in *device* pixels, under an identity transform.
   *
   * `drawElementImage` does its own device-scaling: it rasterizes the element at
   * the host canvas's backing-store-to-CSS-size ratio, which is already `dpr`
   * here, and only then applies the CTM. Measured in Chrome 149 — a 100x50 CSS
   * element in a 300x200 CSS / 600x400 backing canvas comes out 200x100 device
   * px under an identity transform, and 400x200 under `setTransform(2,…)`. So a
   * dpr transform doesn't scale the raster to the backing store, it
   * double-scales it: exactly `dpr`x too big, which is invisible on a 1x display
   * and a 2x zoom on a retina one.
   *
   * The destination coordinates are in the current user space, so with the
   * transform gone they are device pixels too. They were rounded at capture
   * time, which keeps the raster on the pixel grid and matches the snapshot
   * path's blit.
   */
  private paint(): boolean {
    const ctx = this.ctx;
    const host = this.host;
    const clone = this.mounted;
    const last = this.last;
    if (!ctx || !host || !clone || !last) return false;
    try {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, host.width, host.height);
      // The page backdrop lives on the viewport canvas, not inside the root's
      // own box (CSS background propagation), so a bare draw comes out
      // transparent.
      if (last.backdrop?.color) {
        ctx.fillStyle = last.backdrop.color;
        ctx.fillRect(0, 0, host.width, host.height);
      }
      ctx.drawElementImage(clone, last.dx, last.dy);
      return true;
    } catch {
      // The paint record can go stale (a reflow, a subtree Chrome stopped
      // painting). Losing one frame is fine — the caller keeps the last good
      // pixels — but a mirror that cannot be drawn must stop claiming it can.
      this.reusable = false;
      return false;
    }
  }

  /**
   * Start (or restart) watching `root` for mutations the mounted clone cannot
   * reflect. One relevant mutation flips `stale` and stops the watch — there is
   * nothing more to learn until the next capture re-clones and re-arms it. The
   * mirror's own DOM lives under the host canvas on `<html>`, outside `root`,
   * so painting the clone never trips its own watch.
   */
  private watchForMutations(root: HTMLElement, filter: (node: HTMLElement) => boolean) {
    if (typeof MutationObserver === "undefined") return;
    this.watched = { root, filter };
    this.observer ??= new MutationObserver((records) => this.checkMutations(records));
    this.observer.disconnect();
    this.stale = false;
    this.observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  }

  private checkPendingMutations() {
    // A manual refresh may run before the observer's microtask.
    if (
      this.watched?.filter === defaultCaptureFilter &&
      this.watched.root === document.body &&
      this.observer?.takeRecords
    ) {
      this.checkMutations(this.observer.takeRecords());
    }
  }

  private checkMutations(records: MutationRecord[]) {
    const watched = this.watched;
    if (this.stale || !watched) return;
    if (
      records.some(
        (record) =>
          // Adding the exclusion marker can hide the change from the filter itself.
          (watched.filter === defaultCaptureFilter &&
            record.attributeName === RAGELAYER_IGNORE_ATTR) ||
          mutationTouchesCapture(watched.root, watched.filter, record),
      )
    ) {
      this.stale = true;
      this.observer?.disconnect();
    }
  }

  [hideLiveRoot](root: HTMLElement) {
    const observer = this.observer;
    if (
      !observer?.takeRecords ||
      root !== document.body ||
      this.watched?.root !== root ||
      this.watched.filter !== defaultCaptureFilter ||
      root.hasAttribute("style")
    ) {
      root.style.visibility = "hidden";
      return;
    }

    // The mirror explicitly sets visibility to visible. Only discard our one
    // write, never a queued page edit or a synchronous reaction to the write.
    this.checkMutations(observer.takeRecords());
    root.style.visibility = "hidden";
    if (this.stale) return;
    const records = observer.takeRecords();
    if (
      records.length !== 1 ||
      records[0].type !== "attributes" ||
      records[0].target !== root ||
      records[0].attributeName !== "style" ||
      root.style.cssText !== "visibility: hidden;"
    ) {
      this.stale = true;
      observer.disconnect();
    }
  }

  async [firstRepaint](): Promise<HTMLCanvasElement | null> {
    this.checkPendingMutations();
    const root = this.watched?.root;
    if (!root || !this.canRepaint) return null;
    const clone = this.mounted!;
    // Inspect the pruned mirror: the real body also contains our own canvases.
    // Form state and canvas pixels can change without a DOM mutation.
    if (!customElements.getName || clone.querySelector("input,textarea,select,canvas")) return null;

    // A CSSOM edit or a class change on <html> can precede refresh in the
    // same task. Drawing immediately would read the previous paint record.
    // Bound the wait by the same two layout frames as a fresh capture.
    const host = this.host! as PaintableCanvas;
    const painted = await new Promise<boolean>((resolve) => {
      const finish = (ok: boolean) => {
        cancelAnimationFrame(frame);
        host.removeEventListener("paint", ready);
        this.cancelFirstPaint = null;
        resolve(ok);
      };
      const ready = () => finish(true);
      this.cancelFirstPaint = () => finish(false);
      host.addEventListener("paint", ready);
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(ready);
      });
      try {
        host.requestPaint();
      } catch {
        finish(false);
      }
    });
    if (!painted) return null;
    this.checkPendingMutations();
    // Seeking even a paused animation leaves no mutation. Let capture sync
    // the clocks, and settle transitions, whenever either tree is animated.
    if (
      !this.canRepaint ||
      root.getAnimations({ subtree: true }).length ||
      clone.getAnimations({ subtree: true }).length
    ) {
      return null;
    }
    // Check the page after the wait. Attaching a shadow root to an existing
    // element, or editing inside one, is invisible to the body observer.
    const inert = document.createElement("template").content.ownerDocument;
    const elements = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    do {
      const el = elements.currentNode as Element;
      // A customized built-in created with { is } need not have an is attribute.
      if (
        el.shadowRoot ||
        el.localName.includes("-") ||
        customElements.getName(Object.getPrototypeOf(el).constructor)
      )
        return null;
      if (SHADOW_HOST.test(el.localName)) {
        // A clonable closed root survives a shallow import and refuses an open
        // root. The controller falls back on any exception. Use an inert document
        // so copying shadow children cannot run custom element constructors.
        inert.importNode(el, false).attachShadow({ mode: "open" });
      }
    } while (elements.nextNode());
    // We already requested a fresh record. repaint() would request another.
    return this.paint() ? host : null;
  }

  private ensureHost(width: number, height: number, dpr: number): HTMLCanvasElement {
    let host = this.host;
    if (!host) {
      host = document.createElement("canvas");
      // The mirror sits outside the overlay. Keep cloned controls out of the
      // tab order and accessibility tree without suppressing their paint.
      host.setAttribute("inert", "");
      host.setAttribute("aria-hidden", "true");
      host.setAttribute("content", "drawable");
      // Older experimental builds use layoutsubtree instead of content.
      if (!("content" in host)) host.setAttribute("layoutsubtree", "");
      host.setAttribute(RAGELAYER_IGNORE_ATTR, "");
      Object.assign(host.style, {
        position: "fixed",
        left: "0",
        top: "0",
        pointerEvents: "none",
        // NOT `opacity: 0` / off-screen / clipped: Chrome discards the paint
        // record for a canvas subtree it isn't painting, and every one of those
        // produces a silently empty capture. 0.5% alpha behind every other
        // layer is invisible and keeps the record alive. See HTML-IN-CANVAS.md.
        opacity: "0.005",
        zIndex: "-2147483000",
      } satisfies Partial<CSSStyleDeclaration>);
      // Mounted on <html> rather than <body> so it can't end up inside the
      // subtree we clone (which would recurse a copy of the mirror into itself).
      document.documentElement.appendChild(host);
      this.host = host;
      this.ctx = host.getContext("2d") as DrawElementImageCtx;
    }
    const pw = Math.round(width * dpr);
    const ph = Math.round(height * dpr);
    if (host.width !== pw || host.height !== ph) {
      host.width = pw;
      host.height = ph;
    }
    host.style.width = `${width}px`;
    host.style.height = `${height}px`;
    return host;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    // Removing the enclosing iframe can stop both paint and frame callbacks.
    this.cancelFirstPaint?.();
    if (this.host) {
      this.host.replaceChildren();
      this.host.width = 0;
      this.host.height = 0;
      this.host.remove();
    }
    this.observer?.disconnect();
    this.observer = null;
    this.watched = null;
    this.reusable = false;
    this.host = null;
    this.ctx = null;
    this.mounted = null;
    this.last = null;
  }
}

/**
 * Put a positioned body's clone in a box of the document's size, `left` and `top`
 * from its corner. `drawElementImage` ignores the margins of the element it is
 * given, and only in a box do they collapse with the first child's as on the
 * page. `position: fixed` content is laid out against the box, so it has to span
 * the document from its left edge.
 */
function boxed(
  clone: HTMLElement,
  left: number,
  top: number,
  width: number,
  height: number,
): HTMLElement {
  const box = document.createElement("div");
  box.style.cssText = `all:unset;display:block;contain:layout;width:${width}px;height:${height}px`;
  // `auto`, as a right-to-left page would give up the left margin for a set one.
  clone.style.setProperty("margin", `${top}px auto 0 ${left}px`, "important");
  // `left` and `top` already have these in them. The 0 is for a fixed or absolute
  // body, which would start from the right edge of a right-to-left page.
  clone.style.setProperty("inset", "auto auto auto 0", "important");
  clone.style.setProperty("display", copiedBodyDisplay(), "important");
  // The canvas makes only the box a stacking context. Without its own, the clone
  // would paint its background over content on a negative z-index.
  clone.style.setProperty("isolation", "isolate", "important");
  // These move the overlay, which is inside the body, and so the copy with it.
  for (const property of ["transform", "translate", "rotate", "scale"]) {
    clone.style.setProperty(property, "none", "important");
  }
  // The page's own scrolling, unless <html> sets an overflow too. Kept on the
  // clone, it would stop the margins collapsing.
  if (getComputedStyle(document.documentElement).overflow === "visible") {
    clone.style.setProperty("overflow", "visible", "important");
  }
  box.appendChild(clone);
  return box;
}

function nextFrame() {
  return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}
