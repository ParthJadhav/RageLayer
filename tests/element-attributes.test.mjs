import { afterEach, beforeEach, expect, test } from "bun:test";
import { broom, hammer } from "../src/tools.ts";
import { pointerEvent, setViewport } from "./support/dom.mjs";

// Load the element after the DOM harness installs HTMLElement.
const { defineRageLayerElement, TAG_NAME } = await import("../src/element.ts");
defineRageLayerElement();

let element;
const options = { tools: [hammer, broom], captureContent: false };

beforeEach(() => {
  setViewport(640, 480);
  element = document.createElement(TAG_NAME);
  element.configure(options);
  element.setAttribute("initial-tool", "hammer");
});

afterEach(() => {
  element.remove();
  document.body.replaceChildren();
});

test("repeated attributes keep the visitor's tool, mute choice and focused button", () => {
  element.setAttribute("sound", "");
  document.body.append(element);
  const engine = element.rageLayerEngine;
  engine.setTool("broom");
  element.shadowRoot.querySelector('[aria-label="Mute sound"]').click();
  element.shadowRoot.querySelectorAll("button")[1].focus();
  const focused = element.shadowRoot.activeElement;

  element.setAttribute("initial-tool", "hammer");
  element.setAttribute("sound", "");
  element.setAttribute("sound", "sound");

  expect(engine.disposed).toBe(false);
  expect(element.rageLayerEngine).toBe(engine);
  expect(engine.tool.id).toBe("broom");
  expect(engine.sound.enabled).toBe(false);
  expect(element.shadowRoot.activeElement).toBe(focused);
});

test("the sound button reflects host changes and mutes on the next click", () => {
  document.body.append(element);
  const engine = element.rageLayerEngine;
  const root = element.shadowRoot;
  expect(root.querySelector('[aria-label="Enable sound"]').getAttribute("aria-pressed")).toBe(
    "false",
  );

  engine.setSound(true);
  const mute = root.querySelector('[aria-label="Mute sound"]');
  expect(mute?.getAttribute("aria-pressed")).toBe("true");
  mute.click();
  expect(engine.sound.enabled).toBe(false);
  expect(root.querySelector('[aria-label="Enable sound"]').getAttribute("aria-pressed")).toBe(
    "false",
  );
});

test("adding and removing sound updates the toolbar without losing focus or undo", () => {
  document.body.append(element);
  const engine = element.rageLayerEngine;
  engine.setTool("broom");
  expect(engine.checkpoint()).toBe(true);
  const root = element.shadowRoot;
  root.querySelectorAll("button")[1].focus();

  for (const enabled of [true, false]) {
    element.toggleAttribute("sound", enabled);
    expect(engine.disposed).toBe(false);
    expect(engine.sound.enabled).toBe(enabled);
    const label = enabled ? "Mute sound" : "Enable sound";
    expect(root.querySelector(`[aria-label="${label}"]`).getAttribute("aria-pressed")).toBe(
      String(enabled),
    );
    expect(root.activeElement?.getAttribute("aria-label")).toBe(broom.name);
    expect(engine.tool.id).toBe("broom");
    expect(engine.historyState.canUndo).toBe(true);
  }
});

test("configure overrides sound presence until reconfigured", () => {
  document.body.append(element);
  for (const soundEnabled of [true, false, undefined]) {
    element.configure({ ...options, soundEnabled });
    const engine = element.rageLayerEngine;
    element.setAttribute("sound", "");
    expect(element.rageLayerEngine.sound.enabled).toBe(soundEnabled ?? false);
    element.removeAttribute("sound");
    expect(element.rageLayerEngine.sound.enabled).toBe(soundEnabled ?? false);
    expect(engine.disposed).toBe(false);
  }
  element.configure(options);
  element.setAttribute("sound", "");
  expect(element.rageLayerEngine.sound.enabled).toBe(true);
});

test("attribute edits during capture keep the original readiness promise", async () => {
  document.body.append(element);
  const engine = element.rageLayerEngine;
  engine.capture.setStatus("capturing");
  const ready = engine.whenReady();
  element.setAttribute("initial-tool", "hammer");
  element.setAttribute("sound", "");
  engine.capture.setStatus("snapshot");
  expect(await ready).toBe("snapshot");
  expect(element.rageLayerEngine.sound.enabled).toBe(true);
});

test("changing initial-tool still cancels a held gesture without firing its release", () => {
  const events = [];
  const probe = { ...hammer, onDown: () => events.push("down"), onUp: () => events.push("up") };
  element.configure({ ...options, tools: [probe, broom] });
  document.body.append(element);
  const engine = element.rageLayerEngine;
  engine.container.dispatchEvent(pointerEvent("pointerdown", 10, 10));
  element.setAttribute("initial-tool", "hammer");
  element.setAttribute("sound", "");
  expect(engine.disposed).toBe(false);

  element.setAttribute("initial-tool", "broom");
  window.dispatchEvent(pointerEvent("pointerup", 10, 10));
  expect(events).toEqual(["down"]);
  expect(element.rageLayerEngine.tool.id).toBe("broom");
});

test("connection reads current attributes and changed initial tools still select or clear", () => {
  element.setAttribute("sound", "");
  expect(element.rageLayerEngine).toBeNull();
  document.body.append(element);
  expect(element.rageLayerEngine.sound.enabled).toBe(true);
  element.setAttribute("initial-tool", "unknown");
  expect(element.rageLayerEngine.tool).toBeNull();
  element.setAttribute("initial-tool", "broom");
  expect(element.rageLayerEngine.tool.id).toBe("broom");
  element.removeAttribute("initial-tool");
  expect(element.rageLayerEngine.tool).toBeNull();

  element.remove();
  element.removeAttribute("sound");
  element.setAttribute("initial-tool", "hammer");
  expect(element.rageLayerEngine).toBeNull();
  document.body.append(element);
  expect(element.rageLayerEngine.sound.enabled).toBe(false);
  expect(element.rageLayerEngine.tool.id).toBe("hammer");
});
