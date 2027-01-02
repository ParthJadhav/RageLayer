/**
 * OpacityMap — the CPU-side answer to "does the page still exist here?".
 *
 * Every page-aware effect asks that many times a frame (a hammer swung at a
 * hole meets nothing), and reading the visible canvas back would stall the GPU
 * pipeline every time. So coverage is tracked separately from the pixels: a
 * low-resolution snapshot of the pristine alpha, plus the wounds since,
 * retained as spatially indexed `Path2D` ops and queried with
 * `isPointInPath`/`isPointInStroke` — no readback at all. Walking them newest
 * first also models repair exactly: the latest shape containing the point wins.
 *
 * Alongside runs a coarser three-state topology grid (pristine void /
 * surviving material / removed material), which `topology.ts` walks to find
 * pieces the chainsaw has disconnected from the rest of the page.
 */

import { appendPoly, polygonBounds } from "./cutout";
import { TAU } from "./math";
import type { PerfCounterSink } from "./perf-counters";

/** Coarse enough to resolve the chainsaw's 4–7px kerf, compact enough for tall pages. */
const TOPOLOGY_CELL = 3;
const PROBE_OFFSET = TOPOLOGY_CELL * 0.3;
// The center and the four diagonal probes in each topology cell.
const PROBE_OFFSETS = [
  0,
  0,
  PROBE_OFFSET,
  PROBE_OFFSET,
  -PROBE_OFFSET,
  PROBE_OFFSET,
  PROBE_OFFSET,
  -PROBE_OFFSET,
  -PROBE_OFFSET,
  -PROBE_OFFSET,
];

/**
 * Per-cell operation list length that triggers flattening into the resolved
 * wound plane. Bounds both `sample()`'s worst-case walk and total retained
 * `Path2D` state — sustained fire used to grow one cell's list without limit.
 */
const FLATTEN_THRESHOLD = 32;

export interface OpacityBounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Conservative CSS-pixel bounds for a known straight cut, including edge nicks. */
interface CutBand {
  x1: number;
  y1: number;
  dx: number;
  dy: number;
  length: number;
  radius: number;
}

// Allow a pixel for native path rounding (float32 spacing at 2^16 is 1/128 px).
// Outside that coordinate range, keep the full native scan.
const CUT_SLACK = 1;
const CUT_LIMIT = 2 ** 16;

// At a circle's edge the native bounds check can round differently for
// a single arc and the compound path. Within four float32 steps at CUT_LIMIT,
// ask the original path. Distance only selects the path, never the hit.
const NICK_EDGE = 1 / 32;
type CutPart = "stroke" | { x: number; y: number; r: number; full: Path2D };

/** Distance to the infinite line times its length, avoiding division. */
function scaledCutDistance(cut: CutBand, x: number, y: number) {
  return Math.abs((x - cut.x1) * cut.dy - (y - cut.y1) * cut.dx);
}

// Detached outlines follow horizontal and vertical topology grid lines. In
// the identity hit-test context (CSS pixels, independent of capture DPR), a
// tile clear of every edge has constant winding. Remember the native answer
// only there. Keep a pixel of slack for native rounding, as for cuts above.
function tile(offset: number) {
  // Reserve space for the one-pixel guard even at the minimum coordinate.
  return Math.floor((offset + 1) / 32);
}

function islandTiles(p: number[], b: OpacityBounds, budget: number) {
  const { x0, y0, x1, y1 } = b;
  if (
    p.length < 512 ||
    p.length > 4096 ||
    p.length % 2 ||
    !(x0 >= 0 && y0 >= 0 && x1 <= CUT_LIMIT && y1 <= CUT_LIMIT)
  )
    return;
  const cols = tile(x1 - x0 + 1) + 1;
  const rows = tile(y1 - y0 + 1) + 1;
  if (cols < 3 || rows < 3 || cols * rows > Math.min(budget, 4096)) return;

  // -1: edge, 0: unknown, 1: inside, 2: outside. Bound work to at most
  // 2048 edges, each spanning at most eighteen tiles on its long axis.
  const grid = new Int8Array(cols * rows);
  for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
    const x = p[i];
    const y = p[i + 1];
    const u = p[j];
    const v = p[j + 1];
    const length = Math.abs(x - u) + Math.abs(y - v);
    if (
      !(x >= x0 && x <= x1 && y >= y0 && y <= y1) ||
      (x !== u && y !== v) ||
      length < 1 ||
      length > 512
    )
      return;
    const left = tile(Math.min(x, u) - x0 - 1);
    const right = tile(Math.max(x, u) - x0 + 1) + 1;
    const last = tile(Math.max(y, v) - y0 + 1);
    for (let r = tile(Math.min(y, v) - y0 - 1); r <= last; r++)
      grid.fill(-1, r * cols + left, r * cols + right);
  }
  return { grid, cols };
}

interface OpacityOperation {
  restores: boolean;
  bounds: OpacityBounds;
  band?: CutBand;
  tiles?: ReturnType<typeof islandTiles>;
  fill: Path2D;
  stroke?: Path2D;
  lineWidth?: number;
}

/**
 * CPU-readable coverage for page-aware effects.
 *
 * The pristine alpha is captured once at low resolution. Wounds themselves are
 * retained as spatially indexed Path2D operations and queried with
 * isPointInPath/isPointInStroke, which does no pixel readback at all. Reverse
 * operation order also models repair exactly: the latest remove/restore shape
 * that contains the point wins.
 *
 * Recent wounds stay exact. Once a cell's list exceeds `FLATTEN_THRESHOLD`
 * its accumulated ops are rasterized — in order, clipped to the cell — into a
 * map-resolution "removed" plane and the list is cleared, so a long
 * flamethrower session cannot grow either query time or retained geometry
 * without bound. The plane holds a strictly older prefix of the history than
 * any surviving list entry, so the newest-op-wins walk stays correct; only
 * wounds old enough to be flattened trade exact geometry for map-pixel
 * resolution (the same resolution the pristine alpha itself is stored at).
 */
export class OpacityMap {
  /** Query telemetry sink. Null (the default) records nothing. */
  counters: PerfCounterSink | null = null;
  private readonly raster = document.createElement("canvas");
  private readonly rasterCtx = this.raster.getContext("2d", { willReadFrequently: true })!;
  private readonly testCtx = document.createElement("canvas").getContext("2d")!;
  private baseAlpha: Uint8Array | null = null;
  // Store operations directly. A cell releases its references when flattened,
  // so the last cell to drop a wound frees it without a session-long index.
  private cells = new Map<number, OpacityOperation[]>();
  /** Resolved old wounds at map resolution: 255 where material was removed. */
  private removed: Uint8Array | null = null;
  private removedCanvas: HTMLCanvasElement | null = null;
  private removedCtx: CanvasRenderingContext2D | null = null;
  private scaleX = 1;
  private scaleY = 1;
  private tileBytes = 0;
  private mapWidth = 0;
  private mapHeight = 0;
  private cols = 1;
  private width = 0;
  private height = 0;
  /** 0 = pristine void, 1 = material, 2 = removed material. */
  private topology = new Uint8Array(0);
  private topologyCols = 0;
  private topologyRows = 0;
  /**
   * Per-128px-cell "page alpha may be missing here" flags, on the same grid as
   * `cells`. Seeded from pristine transparency at capture, set by every remove
   * op, and deliberately never cleared by restores — a stale flag only costs a
   * masked draw, a missing one would leave effects floating over a hole.
   */
  private maskCells = new Uint8Array(0);
  /** The capture's own transparency, kept so `restoreAll` can reseed. */
  private pristineMask = new Uint8Array(0);
  private maskRows = 0;

  /**
   * Start over from a pristine capture. `opaque` is the caller's promise that
   * every pixel of `source` has full alpha, which leaves nothing to read back.
   */
  reset(source: HTMLCanvasElement, width: number, height: number, opaque = false) {
    const scale = Math.min(1, Math.sqrt(2_000_000 / Math.max(1, width * height)));
    const mapWidth = Math.max(1, Math.ceil(width * scale));
    const mapHeight = Math.max(1, Math.ceil(height * scale));
    this.width = width;
    this.height = height;
    this.mapWidth = mapWidth;
    this.mapHeight = mapHeight;
    this.scaleX = mapWidth / width;
    this.scaleY = mapHeight / height;
    this.cols = Math.max(1, Math.ceil(width / 128));
    this.cells.clear();
    this.dropRemovedPlane();

    const alpha = new Uint8Array(mapWidth * mapHeight);
    if (opaque) alpha.fill(255);
    else this.readAlpha(source, alpha);
    this.baseAlpha = alpha;
    this.maskRows = Math.max(1, Math.ceil(height / 128));
    this.pristineMask = new Uint8Array(this.cols * this.maskRows);
    if (!opaque) this.seedMaskFromAlpha(this.pristineMask, alpha, 250);
    this.maskCells = this.pristineMask.slice();
    this.rebuildTopology(opaque);
  }

  /**
   * Preserve transparent areas in unusual captures instead of assuming that
   * every pristine page is opaque. This one downscaled read happens during
   * capture, never in an interaction frame.
   */
  private readAlpha(source: HTMLCanvasElement, alpha: Uint8Array) {
    this.raster.width = this.mapWidth;
    this.raster.height = this.mapHeight;
    const ctx = this.rasterCtx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, 0, 0, this.mapWidth, this.mapHeight);
    try {
      const pixels = ctx.getImageData(0, 0, this.mapWidth, this.mapHeight).data;
      for (let src = 3, dst = 0; dst < alpha.length; src += 4, dst++) alpha[dst] = pixels[src];
    } catch {
      // Cross-origin pixels can taint an otherwise usable capture. Match the
      // old fallback and treat the pristine page as intact.
      alpha.fill(255);
    }
    // Only the Uint8 alpha plane is retained; release the temporary RGBA
    // backing immediately (up to 8 MB at the map budget).
    this.raster.width = 0;
    this.raster.height = 0;
  }

  remove(path: Path2D, bounds: OpacityBounds, topologyPolygons?: number[][]) {
    if (topologyPolygons) {
      for (const polygon of topologyPolygons) this.rasterizeTopologyPolygon(polygon);
    }
    this.add({ restores: false, bounds, fill: path }, !!topologyPolygons);
  }

  /** Only for a detached outline we trace ourselves. A public carveShape
   * path can be mutated or disagree with its optional topology polygons. */
  removeCutout(points: number[], bounds: OpacityBounds) {
    const fill = new Path2D();
    appendPoly(fill, points);
    const tiles = islandTiles(points, bounds, 32768 - this.tileBytes);
    if (tiles) this.tileBytes += tiles.grid.length;
    this.rasterizeTopologyPolygon(points);
    this.add({ restores: false, bounds, fill, tiles }, true);
    // Don't hand a mutable reference to the cached path to the drawing context.
    return tiles ? new Path2D(fill) : fill;
  }

  removeDisc(path: Path2D, bounds: OpacityBounds, x: number, y: number, radius: number) {
    this.rasterizeTopologyDisc(x, y, radius, false);
    this.add({ restores: false, bounds, fill: path }, true);
  }

  removeCut(
    kerf: Path2D,
    nicks: Path2D,
    lineWidth: number,
    bounds: OpacityBounds,
    band?: CutBand,
    // Transient x, y, radius triples in the same order as the nick path.
    circles?: readonly number[],
  ) {
    // Keep the hint only on the operation so it dies with the last cell's paths.
    const cut =
      band &&
      band.length > 0 &&
      Number.isFinite(band.length) &&
      Number.isFinite(band.x1) &&
      Number.isFinite(band.y1) &&
      Number.isFinite(band.dx) &&
      Number.isFinite(band.dy) &&
      Number.isFinite(band.radius) &&
      lineWidth > 0 &&
      band.radius >= lineWidth / 2 &&
      bounds.x0 >= -CUT_LIMIT &&
      bounds.y0 >= -CUT_LIMIT &&
      bounds.x1 <= CUT_LIMIT &&
      bounds.y1 <= CUT_LIMIT
        ? band
        : undefined;
    const operation = { restores: false, bounds, band: cut, fill: nicks, stroke: kerf, lineWidth };
    if (!cut || !circles) {
      this.add(operation);
      return;
    }

    // Each nick is a separate, same-winding circle. Their nonzero fill is
    // the union, so the grid can mark the kerf and then each local path
    // without testing every arc at every probe along the cut.
    this.rasterizeTopology(operation, "stroke");
    for (let i = 0; i < circles.length; i += 3) {
      const x = circles[i];
      const y = circles[i + 1];
      const r = circles[i + 2];
      const d = r + CUT_SLACK + PROBE_OFFSET;
      const fill = new Path2D();
      fill.moveTo(x + r, y);
      fill.arc(x, y, r, 0, TAU);
      this.rasterizeTopology(
        {
          restores: false,
          fill,
          bounds: {
            x0: Math.max(bounds.x0, x - d),
            y0: Math.max(bounds.y0, y - d),
            x1: Math.min(bounds.x1, x + d),
            y1: Math.min(bounds.y1, y + d),
          },
        },
        { x, y, r, full: nicks },
      );
    }
    // Sampling and flattening still see one wound, with its original paths.
    this.add(operation, true);
  }

  restoreDisc(x: number, y: number, r: number) {
    const path = new Path2D();
    path.arc(x, y, r, 0, TAU);
    this.rasterizeTopologyDisc(x, y, r, true);
    this.add(
      {
        restores: true,
        bounds: { x0: x - r, y0: y - r, x1: x + r, y1: y + r },
        fill: path,
      },
      true,
    );
  }

  restoreAll() {
    this.cells.clear();
    this.dropRemovedPlane();
    if (this.maskCells.length === this.pristineMask.length) {
      this.maskCells.set(this.pristineMask);
    }
    this.rebuildTopology();
  }

  /** Rebuild the compact hit-test/topology state from a restored surface snapshot. */
  restoreState(source: HTMLCanvasElement) {
    const base = this.baseAlpha;
    if (!base || this.mapWidth <= 0 || this.mapHeight <= 0) return;
    this.cells.clear();
    this.dropRemovedPlane();

    this.raster.width = this.mapWidth;
    this.raster.height = this.mapHeight;
    const ctx = this.rasterCtx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.mapWidth, this.mapHeight);
    ctx.drawImage(source, 0, 0, this.mapWidth, this.mapHeight);
    try {
      const pixels = ctx.getImageData(0, 0, this.mapWidth, this.mapHeight).data;
      const removed = new Uint8Array(base.length);
      let any = false;
      for (let src = 3, dst = 0; dst < removed.length; src += 4, dst++) {
        if (base[dst] >= 77 && pixels[src] < 77) {
          removed[dst] = 255;
          any = true;
        }
      }
      if (any) {
        const canvas = document.createElement("canvas");
        canvas.width = this.mapWidth;
        canvas.height = this.mapHeight;
        const removedCtx = canvas.getContext("2d", { willReadFrequently: true })!;
        const image = removedCtx.createImageData(this.mapWidth, this.mapHeight);
        for (let src = 0, dst = 3; src < removed.length; src++, dst += 4) {
          image.data[dst] = removed[src];
        }
        removedCtx.putImageData(image, 0, 0);
        this.removed = removed;
        this.removedCanvas = canvas;
        this.removedCtx = removedCtx;
      }
    } catch {
      // A tainted source remains renderable. In that rare case history restores
      // visuals exactly and hit testing conservatively falls back to pristine.
    }
    if (this.maskCells.length === this.pristineMask.length) {
      this.maskCells.set(this.pristineMask);
      if (this.removed) this.seedMaskFromAlpha(this.maskCells, this.removed);
    }
    this.rebuildTopology();
    if (this.removed) {
      for (let row = 0; row < this.topologyRows; row++) {
        const y = Math.min(this.height - 0.01, (row + 0.5) * TOPOLOGY_CELL);
        const py = Math.min(this.mapHeight - 1, Math.floor(y * this.scaleY));
        for (let col = 0; col < this.topologyCols; col++) {
          const x = Math.min(this.width - 0.01, (col + 0.5) * TOPOLOGY_CELL);
          const px = Math.min(this.mapWidth - 1, Math.floor(x * this.scaleX));
          if (this.removed[py * this.mapWidth + px]) {
            this.topology[row * this.topologyCols + col] = 2;
          }
        }
      }
    }
    this.raster.width = 0;
    this.raster.height = 0;
  }

  sample(x: number, y: number): number {
    this.counters?.count("opacitySamples");
    const base = this.baseAlpha;
    if (!base || x < 0 || y < 0 || x >= this.width || y >= this.height) return 0;
    const px = Math.min(this.mapWidth - 1, Math.floor(x * this.scaleX));
    const py = Math.min(this.mapHeight - 1, Math.floor(y * this.scaleY));
    const pristine = base[py * this.mapWidth + px] / 255;
    const cell = this.cells.get(Math.floor(y / 128) * this.cols + Math.floor(x / 128));
    if (cell) {
      let tests = 0;
      for (let i = cell.length - 1; i >= 0; i--) {
        const operation = cell[i];
        const b = operation.bounds;
        if (x < b.x0 || y < b.y0 || x > b.x1 || y > b.y1) continue;
        const cut = operation.band;
        if (cut && scaledCutDistance(cut, x, y) > (cut.radius + CUT_SLACK) * cut.length) continue;
        const tiles = operation.tiles;
        const key = tiles ? tile(y - b.y0) * tiles.cols + tile(x - b.x0) : 0;
        const state = tiles?.grid[key] ?? -1;
        let hit = state === 1;
        if (state <= 0) {
          tests++;
          hit = this.testCtx.isPointInPath(operation.fill, x, y);
          if (tiles && state === 0) tiles.grid[key] = hit ? 1 : 2;
        }
        if (!hit && operation.stroke) {
          tests++;
          this.testCtx.lineCap = "round";
          this.testCtx.lineWidth = operation.lineWidth ?? 1;
          hit = this.testCtx.isPointInStroke(operation.stroke, x, y);
        }
        if (hit) {
          this.counters?.count("opacityPathTests", tests);
          return operation.restores ? pristine : 0;
        }
      }
      if (tests > 0) this.counters?.count("opacityPathTests", tests);
    }
    // No live op decides this point; older, flattened history might.
    if (this.removed?.[py * this.mapWidth + px]) return 0;
    return pristine;
  }

  /**
   * Append the horizontal runs of 128px cells inside the CSS-px rect where
   * page alpha may be missing — pristine transparency or any wound since. Runs
   * land in `out` as x0, y0, x1, y1 quadruples clamped to the rect. Returns
   * false when there is no capture to answer from, in which case the whole
   * rect must be treated as suspect.
   *
   * The flags only ever over-approximate (see `maskCells`), so a caller may
   * skip masking everything outside the returned runs.
   */
  collectMaskRects(x0: number, y0: number, x1: number, y1: number, out: number[]): boolean {
    if (!this.baseAlpha || this.maskCells.length === 0) return false;
    const c0 = Math.max(0, Math.floor(x0 / 128));
    const r0 = Math.max(0, Math.floor(y0 / 128));
    const c1 = Math.min(this.cols - 1, Math.floor((x1 - 0.01) / 128));
    const r1 = Math.min(this.maskRows - 1, Math.floor((y1 - 0.01) / 128));
    for (let r = r0; r <= r1; r++) {
      const rowY0 = Math.max(y0, r * 128);
      const rowY1 = Math.min(y1, (r + 1) * 128);
      let runStart = -1;
      for (let c = c0; c <= c1 + 1; c++) {
        const flagged = c <= c1 && this.maskCells[r * this.cols + c] !== 0;
        if (flagged && runStart < 0) runStart = c;
        if (!flagged && runStart >= 0) {
          out.push(Math.max(x0, runStart * 128), rowY0, Math.min(x1, c * 128), rowY1);
          runStart = -1;
        }
      }
    }
    return true;
  }

  // With no pristine threshold the input is the removed plane instead:
  // every nonzero value marks a possible hole.
  private seedMaskFromAlpha(target: Uint8Array, alpha: Uint8Array, minOpaque?: number) {
    for (let my = 0; my < this.mapHeight; my++) {
      const tileRow = Math.min(this.maskRows - 1, Math.floor(my / this.scaleY / 128));
      for (let mx = 0, src = my * this.mapWidth; mx < this.mapWidth; mx++, src++) {
        if (minOpaque === undefined ? !alpha[src] : alpha[src] >= minOpaque) continue;
        const tileCol = Math.min(this.cols - 1, Math.floor(mx / this.scaleX / 128));
        target[tileRow * this.cols + tileCol] = 1;
      }
    }
  }

  /** Borrow the current grid for a synchronous connectivity scan. */
  topologyGrid() {
    return {
      width: this.width,
      height: this.height,
      states: this.topology,
      stride: this.topologyCols,
      step: TOPOLOGY_CELL,
    };
  }

  /** 0 = pristine void, 1 = surviving material, 2 = structurally removed. */
  stateAt(x: number, y: number): 0 | 1 | 2 {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || this.topology.length === 0)
      return 0;
    const c = Math.min(this.topologyCols - 1, Math.floor(x / TOPOLOGY_CELL));
    const r = Math.min(this.topologyRows - 1, Math.floor(y / TOPOLOGY_CELL));
    return this.topology[r * this.topologyCols + c] as 0 | 1 | 2;
  }

  /**
   * How much of the page that once filled a rect is still there, 0..1. Parts
   * that were always transparent or lie off the page don't count; 0 when
   * nothing was ever there.
   */
  survivingShare(x: number, y: number, w: number, h: number): number {
    // Only cells whose centre is inside, so a neighbour's hole stays out of it.
    const c0 = Math.max(0, Math.ceil(x / TOPOLOGY_CELL - 0.5));
    const r0 = Math.max(0, Math.ceil(y / TOPOLOGY_CELL - 0.5));
    const c1 = Math.min(this.topologyCols, Math.ceil((x + w) / TOPOLOGY_CELL - 0.5));
    const r1 = Math.min(this.topologyRows, Math.ceil((y + h) / TOPOLOGY_CELL - 0.5));
    let surviving = 0;
    let total = 0;
    for (let r = r0; r < r1; r++) {
      for (let c = c0; c < c1; c++) {
        const state = this.topology[r * this.topologyCols + c];
        if (state !== 0) total++;
        if (state === 1) surviving++;
      }
    }
    return total > 0 ? surviving / total : 0;
  }

  dispose() {
    this.baseAlpha = null;
    this.cells.clear();
    this.dropRemovedPlane();
    this.topology = new Uint8Array(0);
    this.topologyCols = this.topologyRows = 0;
    this.maskCells = new Uint8Array(0);
    this.pristineMask = new Uint8Array(0);
    this.maskRows = 0;
    this.raster.width = 0;
    this.raster.height = 0;
    // The hit-test context's backing canvas (browser-default 300×150) holds
    // pixels too; zero it like the raster so a disposed map retains nothing.
    this.testCtx.canvas.width = 0;
    this.testCtx.canvas.height = 0;
    this.mapWidth = this.mapHeight = this.width = this.height = 0;
  }

  private add(operation: OpacityOperation, topologyHandled = false) {
    if (!this.baseAlpha) return;
    if (!topologyHandled) this.rasterizeTopology(operation);
    const b = operation.bounds;
    const x0 = Math.max(0, Math.floor(b.x0 / 128));
    const y0 = Math.max(0, Math.floor(b.y0 / 128));
    const x1 = Math.min(this.cols - 1, Math.floor(b.x1 / 128));
    const y1 = Math.min(Math.ceil(this.height / 128) - 1, Math.floor(b.y1 / 128));
    if (x1 < x0 || y1 < y0) return;
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const key = ty * this.cols + tx;
        if (!operation.restores && key < this.maskCells.length) this.maskCells[key] = 1;
        let list = this.cells.get(key);
        if (!list) {
          list = [];
          this.cells.set(key, list);
        }
        list.push(operation);
        if (list.length > FLATTEN_THRESHOLD) this.flattenCell(key, list);
      }
    }
  }

  /**
   * Rasterize a cell's accumulated ops — in insertion order, clipped to the
   * cell — into the resolved wound plane, then clear the list. Ops no longer
   * referenced by any cell are freed. Runs off the per-query path, at most
   * once per `FLATTEN_THRESHOLD` wounds landing in one 128px cell.
   */
  private flattenCell(key: number, list: OpacityOperation[]) {
    this.counters?.count("opacityFlattens");
    if (!this.removedCanvas) {
      this.removedCanvas = document.createElement("canvas");
      this.removedCanvas.width = this.mapWidth;
      this.removedCanvas.height = this.mapHeight;
      this.removedCtx = this.removedCanvas.getContext("2d", { willReadFrequently: true })!;
      this.removed = new Uint8Array(this.mapWidth * this.mapHeight);
    }
    const ctx = this.removedCtx!;
    const cellX = (key % this.cols) * 128;
    const cellY = Math.floor(key / this.cols) * 128;
    const w = Math.min(128, this.width - cellX);
    const h = Math.min(128, this.height - cellY);
    if (w > 0 && h > 0) {
      ctx.save();
      ctx.setTransform(this.scaleX, 0, 0, this.scaleY, 0, 0);
      ctx.beginPath();
      ctx.rect(cellX, cellY, w, h);
      ctx.clip();
      ctx.fillStyle = "#000";
      ctx.strokeStyle = "#000";
      ctx.lineCap = "round";
      for (const op of list) {
        // Removes accumulate opacity; restores erase it, exactly mirroring the
        // "latest op wins" walk this plane replaces for flattened history.
        ctx.globalCompositeOperation = op.restores ? "destination-out" : "source-over";
        // Retire the cache as soon as any part of this island flattens.
        // Cells still referencing the path simply resume native tests.
        if (op.tiles) {
          this.tileBytes -= op.tiles.grid.length;
          op.tiles = undefined;
        }
        ctx.fill(op.fill);
        if (op.stroke) {
          ctx.lineWidth = op.lineWidth ?? 1;
          ctx.stroke(op.stroke);
        }
      }
      ctx.restore();

      const mx0 = Math.max(0, Math.floor(cellX * this.scaleX));
      const my0 = Math.max(0, Math.floor(cellY * this.scaleY));
      const mx1 = Math.min(this.mapWidth, Math.ceil((cellX + w) * this.scaleX));
      const my1 = Math.min(this.mapHeight, Math.ceil((cellY + h) * this.scaleY));
      if (mx1 > mx0 && my1 > my0) {
        const data = ctx.getImageData(mx0, my0, mx1 - mx0, my1 - my0).data;
        const removed = this.removed!;
        for (let y = my0, src = 3; y < my1; y++) {
          let dst = y * this.mapWidth + mx0;
          for (let x = mx0; x < mx1; x++, src += 4, dst++) {
            removed[dst] = data[src] >= 128 ? 255 : 0;
          }
        }
      }
    }
    list.length = 0;
  }

  private dropRemovedPlane() {
    this.tileBytes = 0;
    this.removed = null;
    if (this.removedCanvas) {
      this.removedCanvas.width = 0;
      this.removedCanvas.height = 0;
    }
    this.removedCanvas = null;
    this.removedCtx = null;
  }

  private pristineStateAt(x: number, y: number): 0 | 1 {
    const base = this.baseAlpha;
    if (!base || x < 0 || y < 0 || x >= this.width || y >= this.height) return 0;
    const px = Math.min(this.mapWidth - 1, Math.floor(x * this.scaleX));
    const py = Math.min(this.mapHeight - 1, Math.floor(y * this.scaleY));
    return base[py * this.mapWidth + px] >= 77 ? 1 : 0;
  }

  // Reset supplies its own hint. On restore, no pristine mask flags means
  // every base alpha is at least 250, well above the material threshold of 77.
  private rebuildTopology(opaque = !this.pristineMask.includes(1)) {
    if (!this.baseAlpha || this.width <= 0 || this.height <= 0) {
      this.topology = new Uint8Array(0);
      this.topologyCols = this.topologyRows = 0;
      return;
    }
    this.topologyCols = Math.max(1, Math.ceil(this.width / TOPOLOGY_CELL));
    this.topologyRows = Math.max(1, Math.ceil(this.height / TOPOLOGY_CELL));
    const size = this.topologyCols * this.topologyRows;
    const topology = this.topology.length === size ? this.topology : new Uint8Array(size);
    this.topology = topology;
    if (opaque) {
      topology.fill(1);
      return;
    }
    for (let r = 0; r < this.topologyRows; r++) {
      const y = Math.min(this.height - 0.01, (r + 0.5) * TOPOLOGY_CELL);
      for (let c = 0; c < this.topologyCols; c++) {
        const x = Math.min(this.width - 0.01, (c + 0.5) * TOPOLOGY_CELL);
        topology[r * this.topologyCols + c] = this.pristineStateAt(x, y);
      }
    }
  }

  private rasterizeTopology(operation: OpacityOperation, part?: CutPart) {
    if (this.topology.length === 0) return;
    const b = operation.bounds;
    const c0 = Math.max(0, Math.floor(b.x0 / TOPOLOGY_CELL));
    const r0 = Math.max(0, Math.floor(b.y0 / TOPOLOGY_CELL));
    const c1 = Math.min(this.topologyCols - 1, Math.floor(b.x1 / TOPOLOGY_CELL));
    const r1 = Math.min(this.topologyRows - 1, Math.floor(b.y1 / TOPOLOGY_CELL));
    const ctx = this.testCtx;
    if (operation.stroke) {
      ctx.lineCap = "round";
      ctx.lineWidth = operation.lineWidth ?? 1;
    }
    const cut = operation.band;
    const radius = part === "stroke" ? ctx.lineWidth / 2 : (cut?.radius ?? 0);
    const reach = cut ? (radius + PROBE_OFFSET * Math.SQRT2 + CUT_SLACK) * cut.length : 0;
    for (let r = r0; r <= r1; r++) {
      const y = Math.min(this.height - 0.01, (r + 0.5) * TOPOLOGY_CELL);
      for (let c = c0; c <= c1; c++) {
        const x = Math.min(this.width - 0.01, (c + 0.5) * TOPOLOGY_CELL);
        if (cut && scaledCutDistance(cut, x, y) > reach) continue;
        if (!operation.restores && this.topology[r * this.topologyCols + c] === 2) continue;
        let hit = false;
        for (let p = 0; p < PROBE_OFFSETS.length; p += 2) {
          const px = x + PROBE_OFFSETS[p];
          const py = y + PROBE_OFFSETS[p + 1];
          if (part !== "stroke") {
            const path =
              part && Math.abs(Math.hypot(px - part.x, py - part.y) - part.r) <= NICK_EDGE
                ? part.full
                : operation.fill;
            hit = ctx.isPointInPath(path, px, py);
          }
          if (!hit && operation.stroke) hit = ctx.isPointInStroke(operation.stroke, px, py);
          if (hit) break;
        }
        if (!hit) continue;
        this.topology[r * this.topologyCols + c] = operation.restores
          ? this.pristineStateAt(x, y)
          : 2;
      }
    }
  }

  /** Scan each edge once per row instead of once per cell for large cutouts. */
  private rasterizeTopologyPolygon(points: number[]) {
    if (this.topology.length === 0 || points.length < 6) return;
    const { minX, minY, maxX, maxY } = polygonBounds(points);
    const c0 = Math.max(0, Math.floor(minX / TOPOLOGY_CELL));
    const r0 = Math.max(0, Math.floor(minY / TOPOLOGY_CELL));
    const c1 = Math.min(this.topologyCols - 1, Math.floor(maxX / TOPOLOGY_CELL));
    const r1 = Math.min(this.topologyRows - 1, Math.floor(maxY / TOPOLOGY_CELL));
    if (c1 < c0 || r1 < r0) return;

    const crossings: number[] = [];
    const n = points.length >> 1;
    for (let r = r0; r <= r1; r++) {
      const y = Math.min(this.height - 0.01, (r + 0.5) * TOPOLOGY_CELL);
      crossings.length = 0;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const yi = points[i * 2 + 1];
        const yj = points[j * 2 + 1];
        if (yi > y === yj > y) continue;
        const xi = points[i * 2];
        const xj = points[j * 2];
        crossings.push(((xj - xi) * (y - yi)) / (yj - yi) + xi);
      }

      // Match pointInPolygon's even-odd rule, including centres exactly on an
      // edge. Sweeping left counts crossings strictly to the right of each x.
      crossings.sort((a, b) => b - a);
      let hits = 0;
      for (let c = c1; c >= c0 && hits < crossings.length; c--) {
        const x = Math.min(this.width - 0.01, (c + 0.5) * TOPOLOGY_CELL);
        while (hits < crossings.length && x < crossings[hits]) hits++;
        if (hits & 1) this.topology[r * this.topologyCols + c] = 2;
      }
    }
  }

  private rasterizeTopologyDisc(x: number, y: number, radius: number, restores: boolean) {
    if (this.topology.length === 0 || radius <= 0) return;
    const c0 = Math.max(0, Math.floor((x - radius) / TOPOLOGY_CELL));
    const r0 = Math.max(0, Math.floor((y - radius) / TOPOLOGY_CELL));
    const c1 = Math.min(this.topologyCols - 1, Math.floor((x + radius) / TOPOLOGY_CELL));
    const r1 = Math.min(this.topologyRows - 1, Math.floor((y + radius) / TOPOLOGY_CELL));
    // A cell touched by the physical disc is empty/whole for connectivity. The
    // half-cell expansion matches the cut grid's conservative kerf treatment.
    const reach = radius + TOPOLOGY_CELL * 0.5;
    const reach2 = reach * reach;
    for (let r = r0; r <= r1; r++) {
      const py = Math.min(this.height - 0.01, (r + 0.5) * TOPOLOGY_CELL);
      for (let c = c0; c <= c1; c++) {
        const px = Math.min(this.width - 0.01, (c + 0.5) * TOPOLOGY_CELL);
        const dx = px - x;
        const dy = py - y;
        if (dx * dx + dy * dy > reach2) continue;
        this.topology[r * this.topologyCols + c] = restores ? this.pristineStateAt(px, py) : 2;
      }
    }
  }
}
