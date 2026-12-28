import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_STRINGS, formatString, resolveStrings, toolStrings } from "../src/strings.ts";
import { ToolbarModel } from "../src/toolbar.ts";
import { openToolbarSession, rovingFocusTarget } from "../src/toolbar-session.ts";
import { baseTools, broom, hammer } from "../src/tools.ts";
import { createTestEngine, disposeTestEngines } from "./support/engine.mjs";

/**
 * The toolbar model is what the React component, the Vue component and the
 * custom element all render. Everything worth getting right about a toolbar —
 * which buttons exist, when they are disabled, which shortcuts fire and, more
 * importantly, which ones must not — lives here rather than in three views.
 */

afterEach(disposeTestEngines);

function makeToolbar(options = {}, engineOptions = {}) {
  const engine = createTestEngine({ tools: baseTools, history: true, ...engineOptions });
  const model = new ToolbarModel(engine, { tools: baseTools, ...options });
  return { engine, model };
}

function keyEvent(key, init = {}) {
  return new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
}

describe("button list", () => {
  test("one button per tool, then the actions", () => {
    const { model } = makeToolbar();
    const { buttons } = model.state;

    const tools = buttons.filter((button) => button.kind === "tool");
    expect(tools.map((button) => button.id)).toEqual(baseTools.map((tool) => tool.id));
    // Actions always follow the tools, never interleave.
    const firstAction = buttons.findIndex((button) => button.kind === "action");
    expect(buttons.slice(firstAction).every((button) => button.kind === "action")).toBe(true);
  });

  test("every button has an accessible name", () => {
    // The buttons are glyphs and drawn icons; without a name they are unusable
    // with a screen reader.
    for (const button of makeToolbar().model.state.buttons) {
      expect(button.label.length).toBeGreaterThan(0);
      expect(button.title.length).toBeGreaterThan(0);
    }
  });

  test("translated toolbar label is part of shared view state", () => {
    const { model } = makeToolbar({ strings: { toolbarLabel: "Outils de destruction" } });

    expect(model.state.toolbarLabel).toBe("Outils de destruction");
  });

  test("emoji mode does not bake drawn-art icons", () => {
    const { model } = makeToolbar({ toolStyle: "emoji" });
    const toolButtons = model.state.buttons.filter((button) => button.kind === "tool");

    expect(toolButtons.every((button) => button.icon === null)).toBe(true);
    expect(toolButtons.every((button) => button.toolIcon)).toBe(true);
  });

  test("the focused control exposes a visible instruction", () => {
    const { model } = makeToolbar();

    expect(model.state.hint).toContain(baseTools[0].name);
    model.setFocusIndex(1);
    expect(model.state.hint).toContain(baseTools[1].name);
  });

  test("undo and redo appear only when history is enabled", () => {
    const withHistory = makeToolbar({}, { history: true }).model.state.buttons;
    const without = makeToolbar({}, { history: false }).model.state.buttons;

    expect(withHistory.some((button) => button.id === "undo")).toBe(true);
    expect(without.some((button) => button.id === "undo")).toBe(false);
  });

  test("undo is present but disabled before anything has been destroyed", () => {
    // Showing it only after the first blow would make the toolbar jump.
    const undo = makeToolbar().model.state.buttons.find((button) => button.id === "undo");

    expect(undo).toBeDefined();
    expect(undo.disabled).toBe(true);
  });

  test("selecting a tool marks exactly that button as pressed", () => {
    const { model } = makeToolbar();

    model.selectTool("hammer");

    const pressed = model.state.buttons.filter((button) => button.pressed);
    expect(pressed.map((button) => button.id)).toEqual(["hammer"]);
  });

  test("pressing the active tool again puts it away", () => {
    const { engine, model } = makeToolbar();
    model.selectTool("hammer");

    model.selectTool("hammer");

    expect(engine.tool).toBeNull();
  });
});

describe("subscriptions", () => {
  test("a cached sound action recovers after a direct sound.enabled write", () => {
    const { engine, model } = makeToolbar();
    const seen = [];
    model.subscribe(({ soundEnabled }) => seen.push(soundEnabled));
    const sound = () => model.state.buttons.find((button) => button.id === "sound");

    engine.sound.enabled = true;
    sound().run();
    expect(sound().label).toBe("Mute sound");
    expect(sound().pressed).toBe(true);
    sound().run();
    expect(engine.sound.enabled).toBe(false);
    expect(seen).toEqual([false, true, false]);
  });

  test("host sound changes refresh cached state and the next action exactly once", () => {
    const { engine, model } = makeToolbar({ strings: { muteSound: "Couper le son" } });
    const seen = [];
    model.subscribe(({ soundEnabled }) => seen.push(soundEnabled));
    const initial = model.state;

    engine.setSound(true);
    expect(model.state).not.toBe(initial);
    const sound = model.state.buttons.find((button) => button.id === "sound");
    expect(sound.label).toBe("Couper le son");
    expect(sound.pressed).toBe(true);
    sound.run();
    expect(engine.sound.enabled).toBe(false);
    expect(seen).toEqual([false, true, false]);
  });

  test("registry changes keep cached buttons and digit shortcuts in sync", () => {
    const engine = createTestEngine({ tools: [hammer] });
    const model = new ToolbarModel(engine);
    const seen = [];
    model.subscribe(({ buttons }) => {
      seen.push(buttons.filter((button) => button.kind === "tool").map((button) => button.id));
    });
    expect(seen).toEqual([["hammer"]]);

    engine.registerTool(broom);
    expect(seen.at(-1)).toEqual(["hammer", "broom"]);
    expect(model.state.buttons[1].title).toEndWith("(2)");
    engine.unregisterTool("hammer");
    expect(seen.at(-1)).toEqual(["broom"]);
    expect(model.state.buttons[0].title).toEndWith("(1)");
    expect(model.handleKeyDown(keyEvent("2"))).toBe(false);
    expect(model.handleKeyDown(keyEvent("1"))).toBe(true);
    expect(engine.tool).toBe(broom);

    engine.unregisterTool("broom");
    expect(seen.at(-1)).toEqual([]);
    expect(model.state.activeToolId).toBeNull();
    expect(model.handleKeyDown(keyEvent("1"))).toBe(false);
    model.destroy();
    engine.registerTool(hammer);
    expect(seen.at(-1)).toEqual([]);
  });

  test("replacing a tool refreshes its label and artwork in place", () => {
    const engine = createTestEngine({ tools: [hammer, broom] });
    const model = new ToolbarModel(engine);
    const [original, other] = model.state.buttons;
    engine.registerTool({ ...broom, id: hammer.id });

    const updated = model.state.buttons[0];
    expect(updated.label).toBe(broom.name);
    expect(updated.icon).not.toBe(original.icon);
    expect(updated.icon).toBe(other.icon);
  });

  test("explicit tool lists ignore registry additions", () => {
    const engine = createTestEngine({ tools: [hammer] });
    const model = new ToolbarModel(engine, { tools: [hammer] });
    const initial = model.state;
    engine.registerTool(broom);
    expect(model.state).toBe(initial);
    expect(model.handleKeyDown(keyEvent("2"))).toBe(false);
  });

  test("subscribers are called immediately and on change", () => {
    const { model } = makeToolbar();
    const seen = [];
    const unsubscribe = model.subscribe((state) => seen.push(state.activeToolId));

    expect(seen).toEqual([null]);

    model.selectTool("hammer");
    expect(seen).toEqual([null, "hammer"]);

    unsubscribe();
    model.selectTool("broom");
    expect(seen).toHaveLength(2);
  });

  test("destroying the model detaches it from the engine", () => {
    const { engine, model } = makeToolbar();
    let calls = 0;
    model.subscribe(() => calls++);
    const baseline = calls;

    model.destroy();
    engine.setTool("hammer");

    expect(calls).toBe(baseline);
  });

  test("disposing the engine tears the model down with it", () => {
    const { engine, model } = makeToolbar();
    let calls = 0;
    model.subscribe(() => calls++);
    const baseline = calls;
    engine.dispose();

    model.setFocusIndex(3);
    expect(calls).toBe(baseline);
    expect(() => model.state).not.toThrow();
  });
});

describe("keyboard shortcuts", () => {
  test("digits select tools, with 0 for the tenth", () => {
    const { engine, model } = makeToolbar();

    expect(model.handleKeyDown(keyEvent("1"))).toBe(true);
    expect(engine.tool?.id).toBe(baseTools[0].id);

    model.handleKeyDown(keyEvent("3"));
    expect(engine.tool?.id).toBe(baseTools[2].id);
  });

  test("letters run the fixed actions", () => {
    const { engine, model } = makeToolbar();
    expect(engine.sound.enabled).toBe(false);

    expect(model.handleKeyDown(keyEvent("m"))).toBe(true);

    expect(engine.sound.enabled).toBe(true);
  });

  test("shortcuts never fire while the visitor is typing", () => {
    // Otherwise "r" in a search box repairs the page under them.
    const { engine, model } = makeToolbar();
    const input = document.createElement("input");
    document.body.appendChild(input);
    engine.setTool("hammer");

    const event = keyEvent("r");
    Object.defineProperty(event, "target", { value: input });

    expect(model.handleKeyDown(event)).toBe(false);
    expect(engine.tool?.id).toBe("hammer");
  });

  test("undo in a field stays with the field", () => {
    const { engine, model } = makeToolbar();
    engine.checkpoint("test");
    const input = document.createElement("input");
    document.body.appendChild(input);

    const event = keyEvent("z", { metaKey: true });
    Object.defineProperty(event, "target", { value: input });

    expect(model.handleKeyDown(event)).toBe(false);
    expect(engine.historyState.canUndo).toBe(true);
  });

  test("a field inside a web component counts as typing", () => {
    // At `window`, `target` is the component. Only the composed path has the field.
    const { engine, model } = makeToolbar();
    engine.setTool("hammer");
    const component = document.createElement("div");
    const input = document.createElement("input");
    const event = keyEvent("1");
    Object.defineProperty(event, "target", { value: component });
    event.composedPath = () => [input, component, document.body];

    expect(model.handleKeyDown(event)).toBe(false);
    expect(engine.tool?.id).toBe("hammer");
  });

  test("shortcuts ignore held keys and IME composition", () => {
    const { model } = makeToolbar();

    expect(model.handleKeyDown(keyEvent("r", { repeat: true }))).toBe(false);
    const composing = keyEvent("r");
    Object.defineProperty(composing, "isComposing", { value: true });
    expect(model.handleKeyDown(composing)).toBe(false);
  });

  test("Escape puts the tool away first, and closes only once empty-handed", () => {
    let closes = 0;
    const { engine, model } = makeToolbar({ onClose: () => closes++ });
    model.selectTool("hammer");

    model.handleKeyDown(keyEvent("Escape"));
    expect(engine.tool).toBeNull();
    expect(closes).toBe(0);

    model.handleKeyDown(keyEvent("Escape"));
    expect(closes).toBe(1);
  });

  test("Cmd/Ctrl+Z undoes, and with Shift redoes", () => {
    const { engine, model } = makeToolbar();
    engine.checkpoint("test");
    expect(engine.historyState.canUndo).toBe(true);

    expect(model.handleKeyDown(keyEvent("z", { metaKey: true }))).toBe(true);
    expect(engine.historyState.canRedo).toBe(true);

    model.handleKeyDown(keyEvent("z", { metaKey: true, shiftKey: true }));
    expect(engine.historyState.canRedo).toBe(false);
  });

  for (const shiftKey of [false, true]) {
    test(`${shiftKey ? "redo" : "undo"} ignores held keys and IME composition`, () => {
      const { engine, model } = makeToolbar();
      engine.checkpoint("first");
      engine.checkpoint("second");
      engine.undo();
      const shortcut = { ctrlKey: true, shiftKey };
      const composing = keyEvent("z", shortcut);
      Object.defineProperty(composing, "isComposing", { value: true });

      for (const event of [keyEvent("z", { ...shortcut, repeat: true }), composing]) {
        expect(model.handleKeyDown(event)).toBe(false);
        expect(engine.historyState).toMatchObject({ undoDepth: 1, redoDepth: 1 });
      }

      expect(model.handleKeyDown(keyEvent("z", shortcut))).toBe(true);
      expect(engine.historyState).toMatchObject({
        undoDepth: shiftKey ? 2 : 0,
        redoDepth: shiftKey ? 0 : 2,
      });
    });
  }

  test("Cmd/Ctrl+Z keeps its normal meaning when history is off", () => {
    const { model } = makeToolbar({}, { history: false });

    expect(model.handleKeyDown(keyEvent("z", { metaKey: true }))).toBe(false);
  });

  test("an unbound key is left to the page", () => {
    expect(makeToolbar().model.handleKeyDown(keyEvent("q"))).toBe(false);
  });
});

describe("capture status chip", () => {
  test("an idle engine shows no chip at all", () => {
    // The chip exists to explain a state the visitor can see; with capture off
    // there is nothing to explain, so the bar stays uncluttered.
    const { model } = makeToolbar();

    expect(model.state.status).toBeNull();
  });
});

describe("strings", () => {
  test("defaults are used when nothing is overridden", () => {
    expect(resolveStrings()).toBe(DEFAULT_STRINGS);
    expect(resolveStrings({}).close).toBe(DEFAULT_STRINGS.close);
  });

  test("overrides replace only what they name", () => {
    const strings = resolveStrings({ close: "Fermer" });

    expect(strings.close).toBe("Fermer");
    expect(strings.repair).toBe(DEFAULT_STRINGS.repair);
  });

  test("overridden strings reach the buttons", () => {
    const { model } = makeToolbar({ strings: { repair: "Alles reparieren" } });

    const repair = model.state.buttons.find((button) => button.id === "repair");
    expect(repair.label).toBe("Alles reparieren");
  });

  test("tool names and hints can be translated by id", () => {
    const { model } = makeToolbar({
      strings: { tools: { hammer: { name: "Marteau", hint: "frappez" } } },
    });

    const button = model.state.buttons.find((button) => button.id === "hammer");
    expect(button.label).toBe("Marteau");
    expect(button.title).toContain("frappez");
    // Untranslated tools keep their built-in names.
    expect(model.state.buttons.find((button) => button.id === "broom").label).toBe(broom.name);
  });

  test("toolStrings falls back to the tool's own text", () => {
    expect(toolStrings(DEFAULT_STRINGS, hammer)).toEqual({
      name: hammer.name,
      hint: hammer.hint,
    });
  });

  test("placeholders are substituted, and unknown ones left alone", () => {
    expect(formatString("Aim at {x}, {y}", { x: 3, y: 4 })).toBe("Aim at 3, 4");
    expect(formatString("Hi {who}", {})).toBe("Hi {who}");
  });
});

describe("roving focus", () => {
  test("arrows wrap, Home and End jump, other keys and empty bars do nothing", () => {
    expect(rovingFocusTarget("ArrowLeft", 0, 4)).toBe(3);
    expect(rovingFocusTarget("ArrowRight", 3, 4)).toBe(0);
    expect(rovingFocusTarget("Home", 2, 4)).toBe(0);
    expect(rovingFocusTarget("End", 0, 4)).toBe(3);
    expect(rovingFocusTarget("a", 1, 4)).toBeNull();
    expect(rovingFocusTarget("ArrowRight", 0, 0)).toBeNull();
  });
});

describe("toolbar session", () => {
  test("closing stops shortcuts, disposes the engine, and returns focus", () => {
    const origin = document.createElement("button");
    const field = document.createElement("input");
    document.body.append(origin, field);
    origin.focus();
    const session = openToolbarSession({
      engineOptions: { captureContent: false, postFX: false, harvestElements: false },
      tools: baseTools,
    });
    try {
      expect(session.engine.tool).toBeNull();
      window.dispatchEvent(keyEvent("1"));
      expect(session.engine.tool?.id).toBe(baseTools[0].id);

      field.focus();
      session.close();

      expect(session.engine.container.isConnected).toBe(false);
      expect(document.activeElement).toBe(origin);
      const unheard = keyEvent("2");
      window.dispatchEvent(unheard);
      expect(unheard.defaultPrevented).toBe(false);
    } finally {
      session.close();
      origin.remove();
      field.remove();
    }
  });
});
