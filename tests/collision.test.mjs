import { expect, test } from "bun:test";
import { collide, createManifold } from "../src/collision.ts";
import { Body, PhysicsWorld } from "../src/physics.ts";

function circle(n, x, y) {
  const points = [];
  for (let i = 0; i < n; i++) {
    const angle = (i * 2 * Math.PI) / n;
    points.push(x + 30 * Math.cos(angle), y + 30 * Math.sin(angle));
  }
  return new Body({ points });
}

function contact(a, b) {
  const out = createManifold(a, b);
  if (!collide(a, b, out)) return null;
  return { nx: out.nx, ny: out.ny, points: out.points.slice(0, out.pointCount) };
}

// Repeating the whole outline leaves the first occurrence of every vertex
// and face intact. Compare these dense queries to the small scalar ones.
function repeat(body, copies) {
  const tiled = (array) => {
    const result = new Float64Array(array.length * copies);
    for (let i = 0; i < copies; i++) result.set(array, i * array.length);
    return result;
  };
  return { ...body, count: body.count * copies, wv: tiled(body.wv), wn: tiled(body.wn) };
}

test("dense contacts match the scalar scan across rotations, partial blocks and misses", () => {
  const a = circle(131, 100, 100);
  const b = circle(137, 100, 100);
  let hits = 0;
  for (let i = 0; i < 32; i++) {
    a.angle = i * 0.37;
    b.angle = i * -0.23;
    b.x = 100 + Math.cos(i) * (45 + i);
    b.y = 100 + Math.sin(i) * (45 + i);
    a.sync();
    b.sync();
    const expected = contact(a, b);
    if (expected) hits++;
    expect(contact(repeat(a, 2), repeat(b, 3))).toStrictEqual(expected);
  }
  expect(hits).toBeGreaterThan(0);
  expect(hits).toBeLessThan(32);
});

test("a rounded support tie across groups keeps the earlier vertex", () => {
  // The first normal picks the last vertex of b. On the diagonal its dot
  // rounds to the same value as vertex zero's, but subtracting a's vertex
  // before projecting gives a positive separation for the last vertex only.
  const x = 2 ** 52;
  const a = new Body({ points: [-1, 0, 0, 0, -1, 1] });
  const b = new Body({ points: [0, 0, ...Array(255).fill([1, 0.125]).flat(), 0, 0.25] });
  a.sync();
  b.sync();
  for (const body of [a, b]) {
    for (let i = 0; i < body.wv.length; i += 2) body.wv[i] += x;
  }
  const expected = contact(a, b);
  expect(expected).not.toBeNull();
  expect(contact(repeat(a, 86), b)).toStrictEqual(expected);
});

test("sleeping dense bodies stay asleep until an awake neighbour touches them", () => {
  const world = new PhysicsWorld({ gravity: 0 });
  world.setBounds(800, 600);
  const a = world.add(circle(512, 100, 100));
  const b = world.add(circle(512, 100, 200));
  for (let i = 0; i < 60; i++) world.step(1 / 60);
  expect(world.active).toBe(false);
  b.y = 159;
  world.step(1 / 60);
  expect(world.active).toBe(false);
  b.wake();
  world.step(1 / 60);
  expect(a.awake).toBe(true);
  expect(world.active).toBe(true);
});

test("a dense overlapping pair skips most support vertex reads", () => {
  const n = 512;
  const a = circle(n, 100, 100);
  const b = circle(n, 100, 159);
  a.sync();
  b.sync();
  let reads = 0;
  const wv = new Proxy(b.wv, {
    get(target, key) {
      reads++;
      return Reflect.get(target, key, target);
    },
  });
  expect(contact(a, { ...b, wv })).not.toBeNull();
  // A full scan reads both coordinates of every vertex for each face of a.
  expect(reads).toBeLessThan((2 * n * n) / 4);
});
