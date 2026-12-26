import { afterEach, beforeEach, expect, test } from "bun:test";
import { broom, hammer } from "../src/tools.ts";
import { setViewport } from "./support/dom.mjs";

// Load after the DOM harness so the custom element extends HTMLElement.
const { defineRageLayerElement, TAG_NAME } = await import("../src/element.ts");
defineRageLayerElement();

let host;
let root;
const config = { captureContent: false, tools: [hammer, broom] };
const buttons = () => [...root.querySelectorAll("button")];
const named = (label) => root.querySelector(`button[aria-label="${label}"]`);

beforeEach(() => {
  setViewport(1024, 768, 2000);
  host = document.createElement(TAG_NAME);
  host.configure(config);
  document.body.append(host);
  root = host.shadowRoot;
});

afterEach(() => host.remove());

test("previewing a tool moves the hint and tab stop without replacing or refocusing controls", () => {
  const initial = buttons();
  const [first, second] = initial;
  const icon = second.querySelector("img");
  let focuses = 0;
  root.addEventListener("focus", () => focuses++, true);

  second.dispatchEvent(new PointerEvent("pointerenter"));
  expect(root.activeElement).toBe(first);
  expect(focuses).toBe(0);
  expect(root.querySelector(".guide").textContent).toBe(`${broom.name} — ${broom.hint} (2)`);
  expect(first.tabIndex).toBe(-1);
  expect(second.tabIndex).toBe(0);

  first.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
  expect(root.activeElement).toBe(initial.at(-1));
  expect(focuses).toBe(1);
  expect(root.querySelector(".guide").textContent).toBe(initial.at(-1).title);
  expect(buttons().filter((button) => button.tabIndex === 0)).toHaveLength(1);
  expect(initial.at(-1).tabIndex).toBe(0);
  expect(buttons().every((button, index) => button === initial[index])).toBe(true);
  expect(icon).not.toBeNull();
  expect(second.querySelector("img")).toBe(icon);
});

test("previewed actions follow changes to sound, history and selection", () => {
  const engine = host.rageLayerEngine;
  const sound = named("Enable sound");
  sound.dispatchEvent(new PointerEvent("pointerenter"));
  sound.click();
  expect(named("Mute sound").getAttribute("aria-pressed")).toBe("true");
  expect(root.querySelector(".guide").textContent).toBe("Mute sound (M)");
  named("Mute sound").click();
  expect(engine.sound.enabled).toBe(false);

  expect(named("Undo destruction").getAttribute("aria-disabled")).toBe("true");
  engine.checkpoint("test");
  const undo = named("Undo destruction");
  expect(undo.hasAttribute("aria-disabled")).toBe(false);
  undo.dispatchEvent(new PointerEvent("pointerdown"));
  undo.click();
  expect(engine.historyState.canRedo).toBe(true);
  expect(named("Undo destruction").getAttribute("aria-disabled")).toBe("true");

  window.dispatchEvent(new KeyboardEvent("keydown", { key: "2" }));
  expect(named(broom.name).getAttribute("aria-pressed")).toBe("true");
  named(broom.name).click();
  expect(engine.tool).toBeNull();
});

test("reconnecting identical controls and changing the tool list use the new session", () => {
  const old = buttons()[0];
  host.remove();
  document.body.append(host);
  expect(buttons()[0]).not.toBe(old);
  expect(root.activeElement).toBe(buttons()[0]);
  buttons()[0].click();
  expect(host.rageLayerEngine.tool?.id).toBe(hammer.id);

  host.configure({
    ...config,
    tools: [broom],
    strings: { tools: { broom: { name: "Balai", hint: "Balayer" } } },
  });
  expect(root.querySelector(".guide").textContent).toBe("Balai — Balayer (1)");
  old.click();
  expect(host.rageLayerEngine.tool).toBeNull();
  named("Balai").click();
  expect(host.rageLayerEngine.tool?.id).toBe(broom.id);
});
