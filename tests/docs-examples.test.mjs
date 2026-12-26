import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { setViewport } from "./support/dom.mjs";

// Loaded after the DOM harness for the same reason as in element.test.mjs: the
// element picks its base class while the module evaluates.
const { defineRageLayerElement, TAG_NAME } = await import("../src/element.ts");

/**
 * People paste these examples before reading anything else, and nothing else
 * in the build notices when one stops working. The plain HTML example is run
 * here exactly as written, except that its CDN import becomes the source,
 * which is already loaded.
 */

defineRageLayerElement();

const CDN_IMPORT = /\bimport\(\s*"https:\/\/unpkg\.com\/ragelayer@(\d+(?:\.\d+)*)\/([^"]+)"\s*\)/;

function readText(path) {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

function codeBlocks(path, language) {
  const fence = new RegExp(`^\`\`\`${language}\\n([\\s\\S]*?)^\`\`\`$`, "gm");
  return [...readText(path).matchAll(fence)].map((match) => match[1]);
}

/**
 * Paste the example into an empty page and run its module script. Returns a
 * function that counts how often the script has asked for the CDN module.
 */
function paste(html) {
  document.body.innerHTML = html;
  const script = document.querySelector('script[type="module"]').textContent;
  let imports = 0;
  const load = () => {
    imports += 1;
    return Promise.resolve();
  };
  new Function("load", script.replace(CDN_IMPORT, "load()"))(load);
  return () => imports;
}

function layer() {
  return document.querySelector(TAG_NAME);
}

async function clickDestroy() {
  const button = [...document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "Destroy this page",
  );
  button.click();
  // Let the click handler resume after the stubbed import.
  await Promise.resolve();
}

function clickClose() {
  layer().shadowRoot.querySelector('[aria-label="Close RageLayer"]').click();
}

beforeEach(() => setViewport(1024, 768, 2000));

afterEach(() => {
  layer()?.remove();
  document.body.replaceChildren();
});

for (const path of ["README.md", "docs/toolbar.md"]) {
  describe(`the plain HTML example in ${path}`, () => {
    const [example] = codeBlocks(path, "html").filter((block) => block.includes(TAG_NAME));

    test("loads the published element from a versioned CDN URL", () => {
      const entry = JSON.parse(readText("package.json")).exports["./element"].import;

      expect(example).toMatch(CDN_IMPORT);
      expect(`./${example.match(CDN_IMPORT)[2]}`).toBe(entry);
    });

    test("loads nothing until the button is pressed", async () => {
      const imports = paste(example);
      expect(imports()).toBe(0);

      await clickDestroy();
      expect(imports()).toBe(1);
    });

    test("opens on the button, closes from the toolbar and opens again", async () => {
      paste(example);
      expect(layer()).toBeNull();

      await clickDestroy();
      const engine = layer().rageLayerEngine;
      expect(engine.tool?.id).toBe("hammer");

      clickClose();
      expect(layer()).toBeNull();
      expect(engine.disposed).toBe(true);

      await clickDestroy();
      expect(layer().rageLayerEngine.disposed).toBe(false);
    });

    test("pressing the button again while open keeps the damage", async () => {
      paste(example);
      await clickDestroy();
      const engine = layer().rageLayerEngine;

      await clickDestroy();

      expect(layer().rageLayerEngine).toBe(engine);
      expect(engine.disposed).toBe(false);
    });
  });
}

describe("the Svelte examples", () => {
  test("use event attributes, which Svelte 5 does not allow mixing with on: directives", () => {
    const blocks = codeBlocks("docs/integrations.md", "svelte");
    const [element] = blocks.filter((block) => block.includes(`<${TAG_NAME}`));

    expect(element).toContain(" onragelayer-close={");
    for (const block of blocks) expect(block).not.toMatch(/\son:[\w-]+/);
  });
});
