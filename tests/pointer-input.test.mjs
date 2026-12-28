import { afterEach, describe, expect, test } from "bun:test";
import { createPointerInput } from "../src/pointer-input";
import { pointerEvent } from "./support/dom.mjs";

const controllers = new Set();

afterEach(() => {
  for (const controller of controllers) controller.dispose();
  controllers.clear();
  document.body.replaceChildren();
});

function makeInput(tool, overrides = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  let blocked = false;
  let now = 1;
  const host = {
    engine: {},
    container,
    getTool: () => tool,
    isBlocked: () => blocked,
    coordinates: () => ({ scrollX: 0, scrollY: 0, originX: 0, originY: 0 }),
    nowSeconds: () => now,
    checkpoint: () => {},
    requestFrame: () => {},
    silenceToolLoops: () => {},
    markToolReach: () => {},
    ...overrides,
  };
  const input = createPointerInput(host);
  controllers.add(input);
  return {
    container,
    input,
    setBlocked(value) {
      blocked = value;
    },
    setNow(value) {
      now = value;
    },
  };
}

describe("PointerInputController", () => {
  test("buffers a path in order and bounds an event storm", () => {
    const moves = [];
    const { container, input } = makeInput({
      id: "probe",
      name: "Probe",
      icon: "p",
      hint: "move",
      onMove: (_engine, event) => moves.push({ ...event }),
    });

    for (let x = 0; x < 40; x++) {
      container.dispatchEvent(pointerEvent("pointermove", x, 10));
    }
    input.flush();

    expect(moves).toHaveLength(32);
    expect(moves[0]).toMatchObject({ x: 0, y: 10, dx: 0, dy: 0 });
    expect(moves.at(-1).x).toBe(39);
    expect(moves.reduce((total, move) => total + move.dx, 0)).toBe(39);
  });

  test("rejected drags still deliver hover positions without pressed buttons", () => {
    const moves = [];
    const { container, input, setBlocked } = makeInput({
      id: "probe",
      onMove: (_engine, event) => moves.push({ ...event }),
    });

    setBlocked(true);
    container.dispatchEvent(pointerEvent("pointerdown", 10, 10));
    container.dispatchEvent(pointerEvent("pointermove", 20, 10));
    expect(input.pointer).toEqual({ x: 20, y: 10 });
    expect(moves).toEqual([{ x: 20, y: 10, dx: 0, dy: 0, buttons: 0 }]);

    setBlocked(false);
    window.dispatchEvent(pointerEvent("pointerup", 20, 10));
    container.dispatchEvent(pointerEvent("pointerdown", 20, 10, { button: 2, buttons: 2 }));
    container.dispatchEvent(pointerEvent("pointermove", 30, 15, { buttons: 2 }));
    expect(moves).toHaveLength(1);
    input.flush();
    expect(moves[1]).toEqual({ x: 30, y: 15, dx: 10, dy: 5, buttons: 0 });
  });

  test("after cancellation only a fresh press restores the browser button mask", () => {
    const buttons = [];
    const { container, input } = makeInput({
      id: "probe",
      onMove: (_engine, event) => buttons.push(event.buttons),
    });

    container.dispatchEvent(pointerEvent("pointerdown", 10, 10));
    input.cancel();
    container.dispatchEvent(pointerEvent("pointermove", 20, 10));
    container.dispatchEvent(pointerEvent("pointerdown", 30, 10));
    container.dispatchEvent(pointerEvent("pointermove", 40, 10, { buttons: 3 }));
    window.dispatchEvent(pointerEvent("pointerup", 40, 10));

    expect(buttons).toEqual([0, 3]);
  });

  test("an administrative cancel discards movement queued before undo", () => {
    let moves = 0;
    let ups = 0;
    const { container, input } = makeInput({
      id: "probe",
      name: "Probe",
      icon: "p",
      hint: "drag",
      onMove: () => moves++,
      onUp: () => ups++,
    });

    container.dispatchEvent(pointerEvent("pointerdown", 10, 10));
    expect(input.pointer).toEqual({ x: 10, y: 10 });
    container.dispatchEvent(pointerEvent("pointermove", 20, 20));
    input.cancel();
    input.flush();

    expect(input.held).toBe(false);
    expect(moves).toBe(0);
    expect(ups).toBe(0);
  });

  test("scripted strikes share gesture state and a deterministic 60 Hz hold", () => {
    const events = [];
    const held = [];
    const { input, setNow } = makeInput({
      id: "probe",
      name: "Probe",
      icon: "p",
      hint: "hold",
      onDown: (_engine, event) => events.push(["down", event.buttons]),
      tick: (_engine, _dt, isHeld) => held.push(isHeld),
      onUp: (_engine, event) => events.push(["up", event.buttons]),
    });
    setNow(4);

    expect(input.strike(30, 40, 50)).toBe(true);

    expect(events).toEqual([
      ["down", 1],
      ["up", 0],
    ]);
    expect(held).toEqual([true, true, true]);
    expect(input.pointer).toEqual({ x: 30, y: 40 });
    expect(input.artDownAt).toBe(4);
    expect(input.artUpAt).toBe(4);
  });

  test("a strike during a touch hands the pointer back to the mouse", () => {
    const captures = [];
    const moves = [];
    let downs = 0;
    let ups = 0;
    const { container, input } = makeInput({
      id: "probe",
      onDown: () => downs++,
      onMove: (_engine, event) => moves.push({ ...event }),
      onUp: () => ups++,
    });
    container.setPointerCapture = (id) => captures.push(["set", id]);
    container.releasePointerCapture = (id) => captures.push(["release", id]);
    const touch = { pointerId: 7, pointerType: "touch" };
    const mouse = { pointerId: 1, pointerType: "mouse", buttons: 0 };

    container.dispatchEvent(pointerEvent("pointerdown", 10, 10, touch));
    container.dispatchEvent(pointerEvent("pointermove", 90, 90, mouse));
    expect(input.pointer).toEqual({ x: 10, y: 10 });

    expect(input.strike(30, 40)).toBe(true);
    window.dispatchEvent(pointerEvent("pointerup", 10, 10, touch));
    container.dispatchEvent(pointerEvent("pointermove", 50, 60, mouse));
    input.flush();

    expect(input.pointer).toEqual({ x: 50, y: 60 });
    expect(moves).toEqual([{ x: 50, y: 60, dx: 20, dy: 20, buttons: 0 }]);
    expect(captures).toEqual([
      ["set", 7],
      ["release", 7],
    ]);
    // One press each for the touch and the strike; only the strike released.
    expect(downs).toBe(2);
    expect(ups).toBe(1);
  });

  test("a refused strike leaves the real press active", () => {
    const released = [];
    let ups = 0;
    const { container, input, setBlocked } = makeInput({ id: "probe", onUp: () => ups++ });
    container.releasePointerCapture = (id) => released.push(id);
    const touch = { pointerId: 7, pointerType: "touch" };

    container.dispatchEvent(pointerEvent("pointerdown", 10, 10, touch));
    setBlocked(true);
    expect(input.strike(30, 40)).toBe(false);
    setBlocked(false);

    expect(input.held).toBe(true);
    expect(input.pointer).toEqual({ x: 10, y: 10 });
    expect(released).toEqual([]);
    expect(ups).toBe(0);

    window.dispatchEvent(pointerEvent("pointerup", 10, 10, touch));
    expect(input.held).toBe(false);
    expect(released).toEqual([7]);
    expect(ups).toBe(1);
  });

  test("a gesture marks the page where it was pressed and where it was released", () => {
    const log = [];
    const { container } = makeInput(
      {
        id: "probe",
        name: "Probe",
        icon: "p",
        hint: "flick",
        onDown: () => log.push("down"),
        onUp: () => log.push("up"),
      },
      {
        markToolReach: (x, y) => log.push([x, y]),
        requestFrame: () => log.push("frame"),
      },
    );

    container.dispatchEvent(pointerEvent("pointerdown", 10, 20));
    window.dispatchEvent(pointerEvent("pointerup", 300, 40));

    // Marked after the tool painted, and before the frame that shows it.
    expect(log).toEqual(["down", [10, 20], "frame", "up", [300, 40], "frame"]);
  });

  test("a scripted strike marks the page where it landed", () => {
    const log = [];
    const { input } = makeInput(
      {
        id: "probe",
        name: "Probe",
        icon: "p",
        hint: "strike",
        onDown: () => log.push("down"),
        onUp: () => log.push("up"),
      },
      {
        markToolReach: (x, y) => log.push([x, y]),
        requestFrame: () => log.push("frame"),
      },
    );

    input.strike(30, 40);

    expect(log).toEqual(["down", "up", [30, 40], "frame"]);
  });

  test("an administrative cancel marks nothing", () => {
    const marks = [];
    const { container, input } = makeInput(
      { id: "probe", name: "Probe", icon: "p", hint: "drag" },
      { markToolReach: (x, y) => marks.push([x, y]) },
    );
    container.dispatchEvent(pointerEvent("pointerdown", 10, 10));
    marks.length = 0;

    input.cancel();

    expect(input.held).toBe(false);
    expect(marks).toEqual([]);
  });
});
