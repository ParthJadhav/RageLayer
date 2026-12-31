import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import "./support/dom.mjs";

/**
 * The live demo is what people share, and a wrong preview only shows up once
 * the link is already posted somewhere. The page is parsed, never run.
 */

const SITE = "https://parthjadhav.github.io/RageLayer/";

function readFile(path) {
  return readFileSync(new URL(`../${path}`, import.meta.url));
}

const page = new DOMParser().parseFromString(readFile("demo/index.html").toString(), "text/html");

function meta(key) {
  const tag = page.querySelector(`meta[property="${key}"], meta[name="${key}"]`);
  return tag?.getAttribute("content") ?? "";
}

/** A PNG states its size in the first chunk, right after the signature. */
function pngSize(file) {
  expect(file.subarray(1, 4).toString()).toBe("PNG");
  return { width: file.readUInt32BE(16), height: file.readUInt32BE(20) };
}

describe("a shared link to the live demo", () => {
  test("is about RageLayer, not the made-up company on the page", () => {
    expect(page.title).toStartWith("RageLayer");
    expect(meta("og:title")).toStartWith("RageLayer");
    for (const text of [
      page.title,
      meta("description"),
      meta("og:title"),
      meta("og:description"),
    ]) {
      expect(text).not.toBe("");
      expect(text).not.toContain("Acme");
    }
  });

  test("names the published page and asks for a large preview", () => {
    expect(meta("og:type")).toBe("website");
    expect(meta("og:url")).toBe(`${SITE}demo/`);
    expect(meta("twitter:card")).toBe("summary_large_image");
  });

  test("points at a published screenshot and states its real size", () => {
    // scripts/build-docs.mjs publishes docs/screenshots at <site>/screenshots.
    const image = meta("og:image");
    expect(image).toStartWith(`${SITE}screenshots/`);

    const size = pngSize(readFile(`docs/${image.slice(SITE.length)}`));
    expect(meta("og:image:width")).toBe(String(size.width));
    expect(meta("og:image:height")).toBe(String(size.height));
    expect(meta("og:image:alt")).not.toBe("");
  });
});

describe("the hint above the demo toolbar", () => {
  test("sets its size in declarations a browser accepts", () => {
    const css = page.querySelector("style").textContent;
    const [rule] = css.match(/#rl-guide \{[^}]*\}/);

    expect(rule).toContain("font-size: 12.5px;");
    // `inherit` cannot be part of a shorthand; browsers drop the whole line.
    expect(rule).not.toMatch(/font:[^;]*\binherit\b/);
    // On a phone the larger size has to come later to win.
    expect(css.lastIndexOf("#rl-guide { font-size: 14px; }")).toBeGreaterThan(css.indexOf(rule));
  });
});
