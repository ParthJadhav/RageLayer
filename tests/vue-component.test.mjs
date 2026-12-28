import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ToolbarModel } from "../src/toolbar.ts";
import { broom, flamethrower, gun, hammer, waterHose } from "../src/tools.ts";
import { setViewport } from "./support/dom.mjs";

// Mounted after the DOM harness for the same reason the custom element is:
// these modules read browser globals while they evaluate.
const { createApp, h, nextTick, ref } = await import("vue");
const { RageLayer } = await import("../src/vue/RageLayer.ts");

/**
 * Vue previously got a headless composable and a note to build the toolbar
 * itself. These tests hold the ready-made component to the same contract as
 * the React one: a labelled, keyboard-operable toolbar that disposes its
 * engine when the component unmounts.
 */

let app;
let host;

/**
 * The component renders nothing until it is mounted in a browser (its SSR
 * guard), and Vue applies that state change on the next tick — so every test
 * has to await one before the toolbar exists.
 */
async function mountHost(render) {
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({ render });
  app.mount(host);
  await nextTick();
  return app;
}

function mount(props = {}) {
  return mountHost(() => h(RageLayer, props));
}

function bar() {
  return document.querySelector('[role="toolbar"]');
}

function buttons() {
  return [...(bar()?.querySelectorAll("button") ?? [])];
}

beforeEach(() => setViewport(1024, 768, 2000));

afterEach(() => {
  app?.unmount();
  app = undefined;
  host?.remove();
  host = undefined;
  document.body.replaceChildren();
});

describe("rendering", () => {
  test("a labelled toolbar is teleported into the body", async () => {
    await mount({ tools: [hammer], engineOptions: { captureContent: false } });

    expect(bar()).not.toBeNull();
    expect(bar().getAttribute("aria-label")).toBe("RageLayer tools");
    expect(buttons().length).toBeGreaterThan(1);
  });

  test("the toolbar is excluded from the page it destroys", async () => {
    await mount({ tools: [hammer], engineOptions: { captureContent: false } });

    expect(document.querySelector("[data-ragelayer-ignore]")).not.toBeNull();
  });

  test("the focused control has a visible name and usage hint", async () => {
    await mount({ tools: [hammer], engineOptions: { captureContent: false } });

    const guide = document.querySelector(".rl-guide");
    expect(guide.textContent).toContain(hammer.name);
    expect(guide.textContent).toContain(hammer.hint);
  });

  test("every button has an accessible name and exactly one is tabbable", async () => {
    await mount({ tools: [hammer], engineOptions: { captureContent: false } });

    for (const button of buttons()) {
      expect(button.getAttribute("aria-label")?.length ?? 0).toBeGreaterThan(0);
    }
    expect(buttons().filter((button) => button.getAttribute("tabindex") === "0")).toHaveLength(1);
  });

  test("overridden strings reach the buttons", async () => {
    await mount({
      tools: [hammer],
      engineOptions: { captureContent: false },
      strings: { toolbarLabel: "Outils", close: "Fermer" },
    });

    expect(bar().getAttribute("aria-label")).toBe("Outils");
    expect(buttons().some((button) => button.getAttribute("aria-label") === "Fermer")).toBe(true);
  });
});

describe("interaction", () => {
  test("inline host options skip unchanged buttons but focus and selection still update", async () => {
    // Count reads of the published buttons, independent of Vue's patching strategy.
    let reads = 0;
    const subscribe = ToolbarModel.prototype.subscribe;
    const observed = spyOn(ToolbarModel.prototype, "subscribe").mockImplementation(
      function (notify) {
        return subscribe.call(this, (state) =>
          notify({
            ...state,
            get buttons() {
              reads++;
              return state.buttons;
            },
          }),
        );
      },
    );
    const tick = ref(0);
    const tools = [hammer, broom];
    try {
      await mountHost(() =>
        h("div", [
          String(tick.value),
          h(RageLayer, { tools, engineOptions: { captureContent: false } }),
        ]),
      );
    } finally {
      observed.mockRestore();
    }
    const [first, second] = buttons();
    first.focus();
    await nextTick();
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    tick.value++;
    await nextTick();
    expect(host.textContent).toBe("1");
    expect(reads).toBe(0);
    expect(document.activeElement).toBe(first);

    first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await nextTick();
    expect(document.activeElement).toBe(second);
    expect(second.tabIndex).toBe(0);
    expect(document.querySelector(".rl-guide").textContent).toContain(broom.name);
    second.click();
    await nextTick();
    expect(second.getAttribute("aria-pressed")).toBe("true");
  });

  test("clicking a tool selects it on the engine", async () => {
    let engine;
    await mount({
      tools: [hammer],
      engineOptions: { captureContent: false },
      onReady: (created) => {
        engine = created;
      },
    });

    buttons()
      .find((button) => button.getAttribute("aria-label") === hammer.name)
      .click();

    expect(engine.tool?.id).toBe("hammer");
  });

  test("touching a tool exposes its name and gesture before selection", async () => {
    await mount({ tools: [hammer, broom], engineOptions: { captureContent: false } });
    const broomButton = buttons().find(
      (button) => button.getAttribute("aria-label") === broom.name,
    );

    broomButton.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await nextTick();

    expect(document.querySelector(".rl-guide").textContent).toContain(broom.name);
    expect(document.querySelector(".rl-guide").textContent).toContain(broom.hint);
  });

  test("arrow keys move from the focused button after hovering another", async () => {
    const tools = [hammer, broom, gun, flamethrower, waterHose];
    await mount({ tools, engineOptions: { captureContent: false } });
    const [first, second, , fourth] = buttons();
    const hint = () => document.querySelector(".rl-guide").textContent;
    first.focus();
    await nextTick();

    fourth.dispatchEvent(new PointerEvent("pointerenter"));
    await nextTick();
    expect(hint()).toContain(flamethrower.hint);
    expect(document.activeElement).toBe(first);

    first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await nextTick();
    expect(document.activeElement).toBe(second);
    expect(buttons().filter((button) => button.tabIndex === 0)).toEqual([second]);
    expect(hint()).toContain(broom.hint);
  });

  test("closing emits the close event", async () => {
    let closes = 0;
    await mount({
      tools: [hammer],
      engineOptions: { captureContent: false },
      onClose: () => closes++,
    });

    buttons()
      .find((button) => button.getAttribute("aria-label") === "Close RageLayer")
      .click();

    expect(closes).toBe(1);
  });
});

describe("lifecycle", () => {
  test("unmounting disposes the engine and removes the toolbar", async () => {
    let engine;
    await mount({
      tools: [hammer],
      engineOptions: { captureContent: false },
      onReady: (created) => {
        engine = created;
      },
    });
    expect(engine.disposed).toBe(false);

    app.unmount();
    app = undefined;

    expect(engine.disposed).toBe(true);
    expect(bar()).toBeNull();
    expect(document.body.contains(engine.container)).toBe(false);
  });
});
