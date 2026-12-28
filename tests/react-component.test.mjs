import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act, createElement, StrictMode } from "react";
import * as ReactDOM from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { RageLayer } from "../src/react/RageLayer.tsx";
import { broom, flamethrower, gun, hammer, waterHose } from "../src/tools.ts";
import { setViewport } from "./support/dom.mjs";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;

function buttons() {
  return [...document.querySelectorAll('[role="toolbar"] button')];
}

function buttonNamed(label) {
  return buttons().find((button) => button.getAttribute("aria-label") === label);
}

async function render(props = {}) {
  if (!root) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  await act(async () => {
    const layer = createElement(RageLayer, {
      tools: [hammer],
      engineOptions: { captureContent: false },
      ...props,
    });
    root.render(createElement(StrictMode, null, layer));
  });
}

beforeEach(() => setViewport(1024, 768, 2000));

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
  document.body.replaceChildren();
});

describe("shared toolbar state", () => {
  test("leaves the portal out of server markup", () => {
    expect(renderToString(createElement(RageLayer))).toBe("");
  });

  test("reuses the portal across parent renders and updates it for focus and selection", async () => {
    const renderParent = () =>
      render({
        tools: [hammer, broom],
        engineOptions: { captureContent: false, reducedMotion: true },
        debugGlobal: true,
      });
    const portal = spyOn(ReactDOM, "createPortal");
    try {
      await renderParent();
      const engine = window.__rageLayer;
      const first = buttonNamed(hammer.name);
      const second = buttonNamed(broom.name);
      expect(document.activeElement).toBe(first);
      expect(document.querySelector('[role="toolbar"]').style.animation).toBe("none");
      portal.mockClear();
      await renderParent();
      expect(portal).not.toHaveBeenCalled();
      expect(window.__rageLayer).toBe(engine);

      await act(async () => {
        first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      });
      expect(portal).toHaveBeenCalled();
      expect(document.activeElement).toBe(second);
      expect(second.tabIndex).toBe(0);
      expect(document.querySelector(".rl-hint-pill").textContent).toContain(broom.hint);

      await renderParent();
      await act(async () => second.click());
      expect(second.getAttribute("aria-pressed")).toBe("true");
      expect(engine.tool.id).toBe(broom.id);
    } finally {
      portal.mockRestore();
    }
  });

  test("renders translated labels and a visible tool instruction", async () => {
    await render({ strings: { toolbarLabel: "Outils de destruction" } });

    expect(document.querySelector('[role="toolbar"]').getAttribute("aria-label")).toBe(
      "Outils de destruction",
    );
    expect(document.querySelector(".rl-hint-pill").textContent).toContain(hammer.name);
    expect(document.querySelector(".rl-hint-pill").textContent).toContain(hammer.hint);
  });

  test("touching a tool updates the persistent instruction", async () => {
    await render({ tools: [hammer, broom] });

    await act(async () => {
      buttonNamed(broom.name).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });

    expect(document.querySelector(".rl-hint-pill").textContent).toContain(broom.name);
    expect(document.querySelector(".rl-hint-pill").textContent).toContain(broom.hint);
  });

  test("arrow keys move from the focused button after hovering another", async () => {
    const tools = [hammer, broom, gun, flamethrower, waterHose];
    await render({ tools });
    const [first, second, , fourth] = buttons();
    const hint = () => document.querySelector(".rl-hint-pill").textContent;
    expect(document.activeElement).toBe(first);

    // React derives pointerenter from bubbling pointerover events.
    await act(async () => {
      fourth.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });
    expect(hint()).toContain(flamethrower.hint);
    expect(document.activeElement).toBe(first);

    await act(async () => {
      first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(second);
    expect(buttons().filter((button) => button.tabIndex === 0)).toEqual([second]);
    expect(hint()).toContain(broom.hint);
  });

  test("unmounting disposes the engine and removes the portal", async () => {
    await render({ debugGlobal: true });
    const engine = window.__rageLayer;

    await act(async () => root.unmount());
    root = undefined;

    expect(engine.disposed).toBe(true);
    expect(document.querySelector('[role="toolbar"]')).toBeNull();
    expect(window.__rageLayer).toBeUndefined();
  });
});
