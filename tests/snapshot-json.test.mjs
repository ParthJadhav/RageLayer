import { afterEach, beforeEach, expect, test } from "bun:test";
import { defaultCaptureFilter } from "../src/capture.ts";
import { filterSnapshotJson } from "../src/snapshot-json.ts";
import "./support/dom.mjs";

const original = globalThis.getComputedStyle;
let root;
let script;
let text;
let display;
let generated;

beforeEach(() => {
  root = document.createElement("main");
  script = document.createElement("script");
  script.type = "application/json";
  text = document.createTextNode(JSON.stringify({ data: "<&東京>".repeat(5000) }));
  script.append(text);
  root.append(script);
  document.body.append(root);
  display = "none";
  generated = null;
  globalThis.getComputedStyle = (el, pseudo) => ({
    display: el === script ? display : "block",
    content: el === generated && pseudo === "::after" ? '"label"' : "none",
  });
});

afterEach(() => {
  globalThis.getComputedStyle = original;
  root.remove();
});

function filter() {
  return filterSnapshotJson(root, defaultCaptureFilter);
}

test("only skips the single large JSON text node, leaving the script and host intact", () => {
  const payload = text.data;
  const include = filter();
  expect(include(script)).toBe(true);
  expect(include(text)).toBe(false);
  expect(script.firstChild).toBe(text);
  expect(script.textContent).toBe(payload);
  expect(defaultCaptureFilter(text)).toBe(true);
  const ignored = document.createElement("div");
  ignored.setAttribute("data-ragelayer-ignore", "");
  expect(include(ignored)).toBe(false);
  script.append(document.createTextNode(" "));
  expect(filter()(text)).toBe(true);
  script.lastChild.remove();
  text.data = "{}";
  expect(filter()(text)).toBe(true);
});

test("leaves custom filters alone and respects other snapshot exclusions", () => {
  const custom = (node) => defaultCaptureFilter(node);
  expect(filterSnapshotJson(root, custom)).toBe(custom);
  const exclude = (node) => node !== script;
  const include = filterSnapshotJson(root, exclude, defaultCaptureFilter);
  expect(include(script)).toBe(false);
  expect(include(text)).toBe(false);
});

test("keeps visible text and anything outside plain, unreferenced JSON scripts", () => {
  for (display of ["block", "contents", "inline"]) expect(filter()(text)).toBe(true);
  display = "none";
  for (const attr of ["id", "name", "slot", "is", "src", "dir", "style"]) {
    script.setAttribute(attr, "data");
    expect(filter()(text)).toBe(true);
    script.removeAttribute(attr);
  }
  script.type = "text/plain";
  expect(filter()(text)).toBe(true);
  script.type = "application/json";
  root.dir = "auto";
  expect(filter()(text)).toBe(true);
  root.removeAttribute("dir");
  const other = document.createElement("div");
  root.append(other);
  other.append(script);
  expect(filter()(text)).toBe(true);
});

test("preserves :empty for copied styles, generated content and shadow trees", () => {
  for (const tag of ["style", "link", "slot", "custom-panel"]) {
    const element = document.createElement(tag);
    root.append(element);
    expect(filter()(text)).toBe(true);
    element.remove();
  }
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  root.append(svg);
  svg.append(document.createElementNS(svg.namespaceURI, "use"));
  expect(filter()(text)).toBe(true);
  svg.remove();
  const sibling = document.createElement("div");
  root.append(sibling);
  for (generated of [root, sibling, script]) expect(filter()(text)).toBe(true);
  generated = null;
  sibling.attachShadow({ mode: "open" });
  expect(filter()(text)).toBe(true);
});
