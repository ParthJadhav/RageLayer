import { expect, test } from "bun:test";
import { OpacityMap } from "../src/opacity-map.ts";
import { findDetachedPolygons } from "../src/topology.ts";
import { makeCanvas } from "./support/dom.mjs";

// Independent oracle for the run-based scan. Follow the outside wall from the
// first solid cell, keeping the piece on the right. This ignores interior holes
// without sharing the production edge graph or its polygon simplification.
function outline(labels, { x, y, id, size }, { x0, y0, x1, y1 }, cell) {
  const vertices = [x0 + x * cell, y0 + y * cell];
  const startX = x;
  const startY = y;
  let dx = 1;
  let dy = 0;
  // Look half a step ahead, half a step either side of the next edge.
  const solid = (side) =>
    labels[Math.floor(y + (dy + side * dx) / 2)]?.[Math.floor(x + (dx - side * dy) / 2)] === id;
  for (let steps = 0; steps < size * 4; steps++) {
    x += dx;
    y += dy;
    if (x === startX && y === startY) return vertices;
    if (!solid(1)) [dx, dy] = [-dy, dx];
    else if (solid(-1)) [dx, dy] = [dy, -dx];
    else continue;
    vertices.push(Math.min(x1, x0 + x * cell), Math.min(y1, y0 + y * cell));
  }
  throw new Error("Reference outline did not close");
}

// The test supplies the expected scan window directly. Local edges are
// aligned to 3px, and the adaptive cases cover the full document.
function reference({ width, height, stateAt }, window) {
  const { x0, y0, x1, y1 } = window;
  const cell = Math.max(3, Math.sqrt(((x1 - x0) * (y1 - y0)) / 72000));
  const cols = Math.ceil((x1 - x0) / cell);
  const rows = Math.ceil((y1 - y0) / cell);
  const clamp = (p, size) => Math.max(0, Math.min(size - 0.01, p));
  const labels = Array.from({ length: rows }, (_, r) => {
    const row = new Int32Array(cols);
    for (let c = 0; c < cols; c++) {
      const x = clamp(x0 + (c + 0.5) * cell, width);
      const y = clamp(y0 + (r + 0.5) * cell, height);
      const offset = (c + r) % 2 ? 0.28 * cell : -0.28 * cell;
      const a = stateAt(x, y);
      const b = stateAt(clamp(x + offset, width), clamp(y + offset, height));
      row[c] = a === 2 || b === 2 ? 2 : a === b ? a : 0;
    }
    return row;
  });

  const pieces = [];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (labels[y][x] !== 1) continue;
      const id = -1 - pieces.length;
      const queue = [[x, y]];
      labels[y][x] = id;
      let corners = 0;
      let anchored = false;
      let damaged = false;
      for (const [c, r] of queue) {
        if ((c === 0 || c === cols - 1) && (r === 0 || r === rows - 1)) corners++;
        if ((c === 0 && x0 > 0) || (c === cols - 1 && x1 < width)) anchored = true;
        if ((r === 0 && y0 > 0) || (r === rows - 1 && y1 < height)) anchored = true;
        for (const [i, j] of [
          [c - 1, r],
          [c + 1, r],
          [c, r - 1],
          [c, r + 1],
        ]) {
          const state = labels[j]?.[i];
          if (state === 2) damaged = true;
          if (state !== 1) continue;
          labels[j][i] = id;
          queue.push([i, j]);
        }
      }
      pieces.push({ id, x, y, corners, anchored, damaged, size: queue.length });
    }
  }
  pieces.sort((a, b) => b.size - a.size);
  if (!x0 && !y0 && x1 === width && y1 === height && pieces.length) {
    const support = pieces.reduce((a, b) => (b.corners > a.corners ? b : a));
    pieces.splice(pieces.indexOf(support), 1);
  }
  return pieces
    .filter((p) => p.damaged && !p.anchored && p.size * cell * cell >= 320)
    .slice(0, 8)
    .map((p) => outline(labels, p, window, cell));
}

function compare(width, height, state, inset = 0) {
  const stride = Math.ceil(width / 3);
  const states = Uint8Array.from({ length: stride * Math.ceil(height / 3) }, (_, i) =>
    state(i % stride, Math.floor(i / stride)),
  );
  const stateAt = (x, y) => states[Math.floor(y / 3) * stride + Math.floor(x / 3)];
  const source = { width, height, stateAt };
  const window = { x0: inset, y0: inset, x1: width - inset, y1: height - inset };
  const bounds = { x0: inset + 24, y0: inset + 24, x1: window.x1 - 24, y1: window.y1 - 24 };
  const expected = reference(source, window);
  const original = states.slice();
  expect(findDetachedPolygons({ width, height, stride, states, step: 3 }, bounds)).toEqual(
    expected,
  );
  expect(states).toEqual(original);
  expect(findDetachedPolygons(source, bounds)).toEqual(expected);
  return expected;
}

test("fragmented scans preserve individual cells, long combs and the eight-piece cap", () => {
  expect(compare(900, 720, (x, y) => 1 + ((x + y) % 2))).toHaveLength(0);
  expect(compare(900, 720, (x, y) => (y === 0 || x % 2 === 0 ? 1 : 2))).toHaveLength(0);
  expect(compare(900, 720, (x) => 1 + (x % 2))).toHaveLength(8);
});

test("one missing cell breaks a tie for the supporting sheet", () => {
  const pieces = compare(93, 93, (x, y) => {
    if (x === 15) return 2;
    return x === 7 && y === 7 ? 0 : 1;
  });
  expect(pieces).toEqual([[0, 0, 45, 0, 45, 93, 0, 93]]);
});

test("an undamaged corner still supports the page even below the release threshold", () => {
  const pieces = compare(90, 90, (x, y) => {
    if (x === 0 && y === 0) return 1;
    if (x === 9 && y === 10) return 2;
    return x >= 10 && x < 20 && y >= 10 && y < 20 ? 1 : 0;
  });
  expect(pieces).toEqual([[30, 30, 60, 30, 60, 60, 30, 60]]);
});

test("seeded local, clipped and adaptive scans match the cell flood fill", () => {
  let seed = 117;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  for (let i = 0; i < 100; i++) {
    const inset = i % 25 !== 1 && i % 3 === 0 ? 30 : 0;
    const fraction = inset ? 0 : [0.005, 0.5, 1.25, 2.75][i % 4];
    const width = (i % 25 === 1 ? 918 : 180) + fraction;
    const height = (i % 25 === 1 ? 831 : 150) + fraction;
    const density = 0.45 + random() * 0.45;
    compare(width, height, () => (random() < density ? 1 : random() < 0.5 ? 0 : 2), inset);
  }
});

test("real cut and disc scans agree at aligned, clipped and adaptive page edges", () => {
  const map = new OpacityMap();
  const source = makeCanvas(400, 300, "#204080");
  for (const size of [120, 120.5, 930.5]) {
    map.reset(source, size, size);
    const cutX = (size * 2) / 3;
    const cut = new Path2D();
    cut.moveTo(cutX, 0);
    cut.lineTo(cutX, size);
    const bounds = { x0: 0, y0: 0, x1: size, y1: size };
    map.removeCut(cut, new Path2D(), 9, { ...bounds, x0: cutX - 9, x1: cutX + 9 });
    const disc = new Path2D();
    disc.arc(size - 5, size / 3, 4, 0, Math.PI * 2);
    map.removeDisc(disc, bounds, size - 5, size / 3, 4);
    const points = { width: size, height: size, stateAt: (x, y) => map.stateAt(x, y) };
    const expected = reference(points, bounds);
    expect(findDetachedPolygons(points, bounds)).toEqual(expected);
    expect(expected).toHaveLength(1);
    expect(findDetachedPolygons(map.topologyGrid(), bounds)).toEqual(expected);
  }
});

test("adaptive island area keeps the original rounding at the 320px² threshold", () => {
  // Both areas are exactly 320 in real arithmetic. In JS, grouping the two
  // cell factors first would flip both release decisions.
  for (const [cells, expected] of [
    [14, 1],
    [15, 0],
  ]) {
    const width = 1000;
    const height = (72000 * 320) / (width * cells);
    const cell = Math.sqrt((width * height) / 72000);
    const pieces = findDetachedPolygons(
      {
        width,
        height,
        stateAt(x, y) {
          if (x < cells * cell && y < cell) return 1;
          return x < (cells + 1) * cell && y < 2 * cell ? 2 : 1;
        },
      },
      { x0: 0, y0: 0, x1: width, y1: height },
    );
    expect(pieces).toHaveLength(expected);
  }
});
