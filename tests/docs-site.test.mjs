import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createMarkdownRenderer } from "vitepress";
import config from "../docs/.vitepress/config.ts";
import "./support/dom.mjs";

/**
 * The docs site publishes on every merge. These cover the parts of its look
 * that a reader depends on and that a small edit can undo without an error.
 */

function readText(path) {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

const css = readText("docs/.vitepress/theme/style.css");
const docsDir = new URL("../docs/", import.meta.url).pathname;
const markdown = await createMarkdownRenderer(docsDir, config.markdown, config.base);

function render(source) {
  const html = markdown.render(source, { path: `${docsDir}page.md`, relativePath: "" });
  return new DOMParser().parseFromString(html, "text/html");
}

function variables(selector) {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) return {};
  const block = css.slice(start, css.indexOf("\n}", start));
  return Object.fromEntries(
    [...block.matchAll(/(--[\w-]+):\s*(#[\da-f]{6});/g)].map((match) => [match[1], match[2]]),
  );
}

function channels(hex) {
  return [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
}

/** WCAG contrast between two opaque colours, given as [r, g, b]. */
function contrast(a, b) {
  const [light, dark] = [a, b]
    .map((colour) => {
      const [r, g, blue] = colour.map((value) => {
        const part = value / 255;
        return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * blue;
    })
    .sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

function over(colour, alpha, background) {
  return colour.map((value, i) => value * alpha + background[i] * (1 - alpha));
}

describe("small orange text", () => {
  // The default theme's page, sidebar and shaded table row, and its inline code chip.
  const themes = [
    {
      name: "light",
      selector: ":root",
      page: "#ffffff",
      sidebar: "#f6f6f7",
      row: "#f6f6f7",
      chip: [142, 150, 170, 0.14],
    },
    {
      name: "dark",
      selector: ".dark",
      page: "#1b1b1f",
      sidebar: "#161618",
      row: "#202127",
      chip: [101, 117, 133, 0.16],
    },
  ];
  const soft = css
    .match(/--vp-c-brand-soft: rgba\(([^)]+)\)/)[1]
    .split(",")
    .map(Number);

  function tint([r, g, b, alpha], background) {
    return over([r, g, b], alpha, background);
  }

  for (const { name, selector, page, sidebar, row, chip } of themes) {
    const colours = variables(selector);
    // The theme tints a tip box with the soft brand colour, then tints the code in it again.
    const tip = tint(soft, channels(page));
    const backgrounds = {
      "the page": channels(page),
      "the sidebar": channels(sidebar),
      "a shaded table row": channels(row),
      "the code chip": tint(chip, channels(page)),
      "the code chip in a shaded table row": tint(chip, channels(row)),
      "a tip box": tip,
      "the code chip in a tip box": tint(soft, tip),
    };

    for (const [place, background] of Object.entries(backgrounds)) {
      test(`reaches 4.5:1 on ${place} in ${name} mode`, () => {
        expect(contrast(channels(colours["--vp-c-brand-1"]), background)).toBeGreaterThanOrEqual(
          4.5,
        );
      });
    }

    test(`still reaches 4.5:1 on a hovered link or linked code in ${name} mode`, () => {
      for (const place of ["the page", "a shaded table row", "the code chip"]) {
        const hovered = channels(colours["--vp-c-brand-2"]);
        expect(contrast(hovered, backgrounds[place])).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
});

describe("rendered guide pages", () => {
  test("a table sits in its own scroll box that the keyboard can reach", () => {
    const page = render("| Option | Type |\n| --- | --- |\n| `a` | `b` |\n\nAfter\n");
    const box = page.querySelector(".table-scroll");

    expect(box?.getAttribute("tabindex")).toBe("0");
    expect(box.querySelectorAll("table")).toHaveLength(1);
    expect(box.querySelectorAll("td")).toHaveLength(2);
    expect(box.textContent).not.toContain("After");
    expect(css).toMatch(/\.table-scroll \{[^}]*overflow-x: auto/);
  });

  test("only the phone screenshot is marked as one, and it still loads lazily", () => {
    const images = readText("docs/toolbar.md").match(/^!\[.*$/gm);
    const page = render(images.join("\n\n"));
    const phones = [...page.querySelectorAll("img.phone")];

    expect(phones.map((image) => image.getAttribute("src"))).toEqual([
      "./screenshots/demo-mobile.webp",
    ]);
    expect(phones[0].getAttribute("loading")).toBe("lazy");
  });
});

describe("the tool gallery", () => {
  const gallery = readText("docs/tools.md");

  test("describes the tools in the order of the table above them", () => {
    const headings = [...gallery.matchAll(/^## (.+)$/gm)].map((match) => match[1].toLowerCase());
    const names = [...gallery.matchAll(/^\| \w+ \| \d+ \| (.+) \|$/gm)].flatMap((match) =>
      match[1].toLowerCase().split(", "),
    );

    expect(names).toHaveLength(15);
    expect(headings.filter((heading) => names.includes(heading))).toEqual(names);
  });

  test("opens with the tools and leaves the screenshot script for the end", () => {
    expect(gallery).toStartWith("# Tool gallery\n\nRageLayer ships 15 built-in tools");
    expect(gallery.indexOf("bun run screenshots")).toBeGreaterThan(
      gallery.indexOf("## A mixed session"),
    );
  });
});
