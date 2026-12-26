import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { makeSelectFilter } from "../src/snapshot-select.ts";
import "./support/dom.mjs";

const original = globalThis.getComputedStyle;
let root;
let select;
let style;

beforeEach(() => {
  root = document.createElement("div");
  select = document.createElement("select");
  select.innerHTML = Array.from({ length: 100 }, (_, i) => `<option>Item ${i}</option>`).join("");
  root.append(select);
  document.body.append(root);
  // Supply the used dimensions and closed state that happy-dom cannot measure.
  select.matches = (selector) => selector !== ":open";
  style = {
    appearance: "auto",
    getPropertyValue: (name) => (name === "field-sizing" ? "fixed" : ""),
    display: "inline-block",
    writingMode: "horizontal-tb",
    width: "90px",
    height: "20px",
    minWidth: "0px",
    minHeight: "0px",
    maxWidth: "none",
    maxHeight: "none",
  };
  globalThis.getComputedStyle = (node) =>
    node === select ? style : { display: "block", backgroundImage: "none", maskImage: "none" };
});

afterEach(() => {
  globalThis.getComputedStyle = original;
  root.remove();
});

function kept() {
  const filter = makeSelectFilter(root);
  expect(filter(select)).toBe(true);
  return Array.from(select.options)
    .filter(filter)
    .map((option) => option.index);
}

describe("closed native selects in snapshots", () => {
  test("keeps the first, default, selected and duplicate value matches without editing the DOM", () => {
    select.options[1].value = "Item 8";
    select.options[2].value = "Item 8";
    select.options[5].defaultSelected = true;
    select.selectedIndex = 8;
    expect(kept()).toEqual([0, 1, 2, 5, 8]);
    expect(select.length).toBe(100);
    expect(select.selectedIndex).toBe(8);
    select.selectedIndex = 42;
    expect(kept()).toEqual([0, 5, 42]);
  });

  test("retains the full list for a disabled first option or an ignored option", () => {
    select.options[0].disabled = true;
    expect(kept()).toHaveLength(100);
    select.options[0].disabled = false;
    select.options[1].setAttribute("data-ragelayer-ignore", "");
    expect(kept()).toHaveLength(99);
    expect(kept()).not.toContain(1);
  });

  test("does not prune list boxes, mixed choices or open menus", () => {
    select.size = 2;
    expect(kept()).toHaveLength(100);
    select.size = 1;
    select.multiple = true;
    expect(kept()).toHaveLength(100);
    select.multiple = false;
    select.matches = () => true;
    expect(kept()).toHaveLength(100);
    select.matches = () => false;
    select.append(document.createElement("optgroup"));
    expect(kept()).toHaveLength(100);
  });

  describe("grouped choices", () => {
    beforeEach(() => {
      const options = [...select.options];
      for (const offset of [0, 50]) {
        const group = document.createElement("optgroup");
        group.label = `Group ${offset}`;
        group.append(...options.slice(offset, offset + 50));
        select.append(group);
      }
    });

    test("keeps the first, default, current and duplicate choices across groups", () => {
      select.options[3].value = "Item 82";
      select.options[52].value = "Item 82";
      select.options[62].defaultSelected = true;
      select.options[71].disabled = true;
      select.selectedIndex = 82;
      expect(kept()).toEqual([0, 3, 52, 62, 71, 82]);
      expect(select.selectedIndex).toBe(82);
      select.selectedIndex = 2;
      expect(kept()).toEqual([0, 2, 62, 71]);
    });

    test("keeps disabled groups and a disabled first choice on the full path", () => {
      select.firstElementChild.disabled = true;
      expect(kept()).toHaveLength(100);
      select.firstElementChild.disabled = false;
      select.options[0].disabled = true;
      expect(kept()).toHaveLength(100);
    });

    test("rejects mixed, nested and rich content", () => {
      const [first, last] = select.children;
      select.prepend(first.firstElementChild);
      expect(kept()).toHaveLength(100);
      first.prepend(select.firstElementChild);
      first.append(last);
      expect(kept()).toHaveLength(100);
      select.append(last);
      select.options[5].append(document.createElement("b"));
      expect(kept()).toHaveLength(100);
    });

    test("preserves options with separate font and image dependencies", () => {
      const computed = globalThis.getComputedStyle;
      const overrides = new Map([
        [select.options[2], { backgroundImage: "url(tile.png)" }],
        [select.options[9], { maskImage: "url(mask.png)" }],
        [select.options[65], { fontFamily: "serif" }],
      ]);
      globalThis.getComputedStyle = (node) => ({ ...computed(node), ...overrides.get(node) });
      expect(kept()).toEqual([0, 2, 9, 65]);
    });

    test("keeps all choices when text can determine direction", () => {
      select.dir = "rtl";
      expect(kept()).toEqual([0]);
      select.dir = "auto";
      expect(kept()).toHaveLength(100);
    });
  });

  test("falls back for custom appearance, intrinsic sizing and copied styles", () => {
    style.appearance = "none";
    expect(kept()).toHaveLength(100);
    style.appearance = "auto";
    style.minWidth = "min-content";
    expect(kept()).toHaveLength(100);
    style.minWidth = "0px";
    root.append(document.createElement("style"));
    expect(kept()).toHaveLength(100);
  });
});
