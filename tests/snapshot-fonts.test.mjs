import { afterEach, expect, test } from "bun:test";
import "./support/dom.mjs";
import { ContentLayer } from "../src/content.ts";
import { fontCSS as prepareFonts } from "../src/snapshot.ts";

async function fontCSS(root, filter) {
  const read = await prepareFonts(root, filter);
  return read();
}

const originalFetch = globalThis.fetch;
const createHTMLDocument = document.implementation.createHTMLDocument;
const requests = [];
const roots = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  document.implementation.createHTMLDocument = createHTMLDocument;
  requests.length = 0;
  for (const root of roots.splice(0)) root.remove();
});

function serve(files = {}) {
  globalThis.fetch = async (url, options) => {
    requests.push([url, options?.cache]);
    const body = files[url];
    if (body === false) throw new TypeError("offline");
    return new window.Response(body ?? "font", { headers: { "Content-Type": "font/woff2" } });
  };
}

function face(overrides = {}) {
  return {
    family: "Test Face",
    style: "normal",
    weight: "normal",
    stretch: "normal",
    unicodeRange: "U+0-10FFFF",
    status: "unloaded",
    ...overrides,
  };
}

function rule(src, overrides = {}) {
  const props = { "font-family": '"Test Face"', src, ...overrides };
  return {
    type: CSSRule.FONT_FACE_RULE,
    style: {
      fontFamily: props["font-family"],
      fontStyle: props["font-style"],
      fontWeight: props["font-weight"],
      fontStretch: props["font-stretch"],
      getPropertyValue: (name) => props[name] ?? "",
    },
    cssText: `@font-face { ${Object.entries(props)
      .map(([name, value]) => `${name}: ${value};`)
      .join(" ")} }`,
  };
}

function blockedSheet(href) {
  return {
    href,
    get cssRules() {
      throw new DOMException("cross-origin", "SecurityError");
    },
  };
}

function fixture(fonts, ...styleSheets) {
  const root = document.createElement("div");
  root.style.fontFamily = '"Test Face", serif';
  document.body.append(root);
  roots.push(root);
  Object.defineProperty(root, "ownerDocument", {
    value: { fonts: fonts && new Set(fonts), baseURI: "https://host.test/", styleSheets },
  });
  return root;
}

test("only an unambiguous unloaded match can exclude a font source", async () => {
  serve();
  const root = fixture(
    [
      face({ status: "loaded", unicodeRange: "U+0-40, U+5B-FF" }),
      face({ unicodeRange: "U+41-5A" }),
      face({ status: "loading", weight: "700" }),
      face({ unicodeRange: "U+100-1FF" }),
      face({ status: "loading", unicodeRange: "U+100-1FF" }),
      face({ status: "unloaded", unicodeRange: "U+100-1FF" }),
      face({ style: "italic" }),
      face({ stretch: "condensed" }),
      face({ family: "TestFace" }),
    ],
    {
      cssRules: [
        rule('url("letters")', { "unicode-range": "U+0-40,U+5B-FF" }),
        rule('url("unused")', { "unicode-range": "U+41-5A" }),
        rule('url("shared")', { "unicode-range": "U+100-1FF" }),
        rule('url("bold")', { "font-weight": "700" }),
        rule('url("italic")', { "font-style": "italic" }),
        rule('url("condensed")', { "font-stretch": "condensed" }),
        rule('url("unknown")'),
        rule('url("unrelated")', { "font-family": "Other" }),
      ],
    },
  );
  const css = await fontCSS(root, () => true);
  expect(requests).toEqual(
    ["letters", "shared", "bold", "italic", "condensed", "unknown"].map((name) => [
      `https://host.test/${name}`,
      undefined,
    ]),
  );
  expect(css).toContain("unicode-range: U+0-40,U+5B-FF");
  expect(css).toContain("font-weight: 700");
});

test("offscreen content with deferred layout keeps its unloaded Unicode subsets", async () => {
  serve();
  const root = fixture(
    [face({ status: "loaded", unicodeRange: "U+0-FF" }), face({ unicodeRange: "U+400-4FF" })],
    {
      cssRules: [
        rule('url("latin")', { "unicode-range": "U+0-FF" }),
        rule('url("cyrillic")', { "unicode-range": "U+400-4FF" }),
      ],
    },
  );
  root.innerHTML =
    'Hello<section style="content-visibility:auto"><span style="font-family:Test Face">Привет</span></section>';
  expect(await fontCSS(root, () => true)).toContain("U+400-4FF");
  expect(await fontCSS(root, (node) => node !== root.firstElementChild)).not.toContain("U+400-4FF");
});

test("ambiguous faces retain source order, local, data and format fallbacks after a drop", async () => {
  serve({ "https://cdn.test/fonts/broken": false });
  const src =
    'local("url(not-a-fetch)"), url("broken") format("woff2"), url("valid(1).ttf?v=2") format("truetype"), url("data:font/woff;base64,AA==")';
  const sheet = { href: "https://cdn.test/fonts/main.css", cssRules: [rule(src)] };
  const root = fixture([face({ status: "loaded" }), face()], {
    cssRules: [{ type: CSSRule.IMPORT_RULE, href: sheet.href, styleSheet: sheet }],
  });
  const css = await fontCSS(root, () => true);
  expect(requests.map(([url]) => url)).toEqual([
    "https://cdn.test/fonts/broken",
    "https://cdn.test/fonts/valid(1).ttf?v=2",
  ]);
  expect(css).toContain('local("url(not-a-fetch)")');
  expect(css).toContain('url("data:font/woff2;base64,Zm9udA==") format("truetype")');
  expect(css).toContain("data:font/woff;base64,AA==");
  expect(css).not.toContain("broken");
  expect(sheet.cssRules[0].style.getPropertyValue("src")).toBe(src);
});

test("same-origin font requests start before an earlier response can change cookies", async () => {
  const url = new URL("/alias.woff2", window.location.href).href;
  const root = fixture([], { cssRules: [rule(`url("${url}")`), rule(`url("${url}")`)] });
  let calls = 0;
  let cookie = "original";
  globalThis.fetch = async () => {
    calls++;
    const body = cookie;
    await Promise.resolve();
    cookie = "changed";
    return new window.Response(body, { headers: { "Cache-Control": "no-store" } });
  };
  const css = await fontCSS(root, () => true);
  expect(calls).toBe(2);
  expect(css.split(btoa("original"))).toHaveLength(3);
});

test("only identical resolved font URLs share bytes, including across sheets", async () => {
  const first = "https://host.test/fonts/a.woff2?v=1";
  const second = "https://host.test/fonts/a.woff2?v=2";
  const other = "https://cdn.test/fonts/a.woff2?v=1";
  serve({ [first]: "one", [second]: "two", [other]: "three" });
  const root = fixture(
    [],
    {
      cssRules: [
        rule('url("fonts/a.woff2?v=1") format("woff2")', { "font-weight": "100 500" }),
        rule('url("fonts/a.woff2?v=2")', { "font-weight": "600" }),
        rule(`url("${other}")`, { "font-style": "italic" }),
      ],
    },
    {
      href: "https://host.test/styles/theme.css",
      cssRules: [
        rule('url("../fonts/a.woff2?v=1")', { "font-family": "Alias", "font-weight": "700" }),
      ],
    },
  );
  root.style.fontFamily = '"Test Face", Alias';
  const css = await fontCSS(root, () => true);
  expect(requests).toEqual([first, second, other].map((url) => [url, undefined]));
  expect(css.match(/base64,b25l/g)).toHaveLength(2);
  expect(css).toContain('base64,b25l") format("woff2"); font-weight: 100 500');
  expect(css).toContain('base64,dHdv"); font-weight: 600');
  expect(css).toContain('base64,dGhyZWU="); font-style: italic');
  expect(css).toContain(
    'font-family: Alias; src: url("data:font/woff2;base64,b25l"); font-weight: 700',
  );
});

test("a later stylesheet makes a fresh request even while the first response is pending", async () => {
  const href = "https://host.test/late.css";
  const sheet = { cssRules: [rule("url(a)"), rule("url(a)")] };
  detachedSheets(sheet);
  const root = fixture([], sheet, blockedSheet(href));
  const first = Promise.withResolvers();
  let count = 0;
  globalThis.fetch = async (url) => {
    if (url === href) return new window.Response("@font-face {}");
    const response = new window.Response(String(++count), {
      headers: { "Cache-Control": "no-cache", Vary: "Cookie" },
    });
    if (count === 1) await first.promise;
    else first.resolve();
    return response;
  };
  const css = await fontCSS(root, () => true);
  expect(count).toBe(2);
  expect(css.match(/base64,\w+==/g)).toEqual([
    "base64,MQ==",
    "base64,MQ==",
    "base64,Mg==",
    "base64,Mg==",
  ]);
});

test("overlapping and later captures each read their own shared font", async () => {
  const root = fixture([], { cssRules: [rule("url(a)"), rule("url(a)")] });
  const capture = () => fontCSS(root, () => true);
  let count = 0;
  globalThis.fetch = async () => new window.Response(String(++count));
  const [first, second] = await Promise.all([capture(), capture()]);
  expect(first.match(/base64,MQ==/g)).toHaveLength(2);
  expect(second.match(/base64,Mg==/g)).toHaveLength(2);
  expect((await capture()).match(/base64,Mw==/g)).toHaveLength(2);
  expect(count).toBe(3);
});

test("no-store and redirected files retain per-face responses", async () => {
  const root = fixture([], { cssRules: [rule("url(a)"), rule("url(a)"), rule("url(a)")] });
  for (const redirected of [false, true]) {
    let count = 0;
    globalThis.fetch = async () => {
      const res = new window.Response(String(++count), {
        headers: {
          "Cache-Control": redirected ? "max-age=300" : "private, NO-STORE, must-revalidate",
        },
      });
      Object.defineProperty(res, "redirected", { value: redirected });
      return res;
    };
    const css = await fontCSS(root, () => true);
    expect(count).toBe(3);
    expect(css.match(/base64,\w+==/g)).toEqual(["base64,MQ==", "base64,Mg==", "base64,Mw=="]);
  }
});

test("a partial or empty file does not replace later faces' valid sources", async () => {
  const root = fixture([], { cssRules: [rule("url(a)"), rule("url(a)")] });
  for (const status of [200, 204, 206]) {
    let count = 0;
    globalThis.fetch = async () =>
      ++count === 1
        ? new window.Response(status === 206 ? "partial" : null, { status })
        : new window.Response("font");
    const css = await fontCSS(root, () => true);
    expect(count).toBe(2);
    expect(css.match(/base64,Zm9udA==/g)).toHaveLength(1);
  }
});

test("a no-store response to a retry belongs only to the face that requested it", async () => {
  const root = fixture([], { cssRules: [rule("url(a)"), rule("url(a)"), rule("url(a)")] });
  let count = 0;
  globalThis.fetch = async () => {
    if (++count === 1) throw new TypeError("interrupted");
    return new window.Response(String(count), { headers: { "Cache-Control": "no-store" } });
  };
  const css = await fontCSS(root, () => true);
  expect(count).toBe(3);
  expect(css.match(/data:,|base64,\w+==/g)).toEqual(["data:,", "base64,Mg==", "base64,Mw=="]);
});

test("missing, forbidden and rate-limited fonts do not prompt a shared retry", async () => {
  const root = fixture([], { cssRules: [rule("url(a)"), rule("url(a)")] });
  for (const status of [403, 404, 429, 503]) {
    let count = 0;
    globalThis.fetch = async () => {
      count++;
      return new window.Response("error", {
        status,
        headers: status === 503 ? { "Retry-After": "60" } : {},
      });
    };
    const css = await fontCSS(root, () => true);
    expect(count).toBe(1);
    expect(css.match(/url\("data:,"\)/g)).toHaveLength(2);
  }
});

test("a third face can recover two interrupted transfers without an extra request", async () => {
  const root = fixture([], { cssRules: [rule("url(a)"), rule("url(a)"), rule("url(a)")] });
  let count = 0;
  globalThis.fetch = async () => {
    if (++count <= 2) throw new TypeError("interrupted");
    return new window.Response("font");
  };
  const css = await fontCSS(root, () => true);
  expect(count).toBe(3);
  expect(css.match(/base64,Zm9udA==/g)).toHaveLength(3);
});

test("a dropped shared font gets one more attempt for all its faces", async () => {
  const root = fixture([], { cssRules: [rule("url(a)"), rule("url(a)"), rule("url(a)")] });
  let count = 0;
  globalThis.fetch = async () => {
    if (++count === 1) throw new TypeError("disconnected");
    return new window.Response("font");
  };
  const css = await fontCSS(root, () => true);
  expect(count).toBe(2);
  expect(css.match(/base64,Zm9udA==/g)).toHaveLength(3);
});

test("aborting a shared font does not start another fetch", async () => {
  const root = fixture([], { cssRules: [rule("url(a)"), rule("url(a)")] });
  const controller = new AbortController();
  const signals = [];
  globalThis.fetch = (_url, { signal }) => {
    signals.push(signal);
    return new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  const pending = prepareFonts(root, () => true, controller.signal);
  controller.abort();
  expect(await pending).toBeUndefined();
  expect(signals).toEqual([controller.signal]);
});

test("a persistent shared failure preserves each face's next source", async () => {
  const src = 'url("broken"), url("ok")';
  const root = fixture([], { cssRules: [rule(src), rule(src), rule(src)] });
  let failures = 0;
  globalThis.fetch = async (url) => {
    if (url.endsWith("/broken")) {
      failures++;
      return new window.Response("denied", { status: 503 });
    }
    return new window.Response("font");
  };
  const css = await fontCSS(root, () => true);
  expect(failures).toBe(2);
  expect(css.match(/url\("data:,"\), url\("data:[^"]*;base64,Zm9udA=="\)/g)).toHaveLength(3);
});

test("a blocked sheet cannot suppress fonts from a readable sibling", async () => {
  const href = "https://blocked.test/style.css";
  serve({ [href]: false });
  const root = fixture([face({ status: "error" })], blockedSheet(href), {
    cssRules: [rule('url("retry")')],
  });
  expect(await fontCSS(root, () => true)).toContain("data:font/woff2;base64,Zm9udA==");
});

test("a missing, empty or unselected font set keeps every candidate", async () => {
  serve();
  for (const fonts of [
    undefined,
    [],
    [face({ unicodeRange: "U+0-FF" })],
    [face({ status: "loading" }), face({ unicodeRange: "U+0-FF" })],
  ]) {
    const root = fixture(fonts, {
      cssRules: [rule('url("latin")', { "unicode-range": "U+0-FF" })],
    });
    expect(await fontCSS(root, () => true)).toContain("data:font/woff2");
  }
});

test("a CORS-readable stylesheet is parsed off the page on every open", async () => {
  const href = "https://cdn.test/css/web.css";
  serve({ [href]: '@font-face { font-family: "Test Face"; src: url(../web.woff2); }' });
  const host = new CSSStyleSheet();
  const root = fixture([face({ status: "loaded" })], blockedSheet(href), host);
  for (let open = 0; open < 2; open++) {
    expect(await fontCSS(root, () => true)).toContain("data:font/woff2;base64,Zm9udA==");
    expect(host.cssRules.length).toBe(0);
  }
  expect(requests.map(([url]) => url)).toEqual([
    href,
    "https://cdn.test/web.woff2",
    href,
    "https://cdn.test/web.woff2",
  ]);
});

test("excluded subtrees do not trigger font downloads", async () => {
  serve();
  const root = fixture([face({ family: "Widget", status: "loaded" })], {
    cssRules: [rule('url("widget")', { "font-family": "Widget" })],
  });
  root.innerHTML = '<section><span style="font-family: Widget">Ignored</span></section>';
  const seen = [];
  expect(
    await fontCSS(root, (node) => {
      seen.push(node);
      return node !== root.firstChild;
    }),
  ).toBe("");
  // Both visits must prune the same subtree, even when the widget's font is loaded.
  expect(seen).toEqual([root.firstChild, root.firstChild]);
  expect(requests).toEqual([]);
  expect(await fontCSS(root, () => true)).toContain("data:font/woff2");
});

test("an import without a CSSOM sheet uses the parent URL and normal HTTP caching", async () => {
  const href = "https://cdn.test/styles/main.css";
  const child = "https://cdn.test/styles/sub/fonts.css";
  serve({ [child]: '@font-face { font-family: "Test Face"; src: url(../font.woff2); }' });
  const root = fixture([face({ status: "loaded" })], {
    href,
    cssRules: [{ type: CSSRule.IMPORT_RULE, href: "sub/fonts.css", styleSheet: null }],
  });
  expect(await fontCSS(root, () => true)).toContain("data:font/woff2");
  expect(requests).toEqual([
    [child, undefined],
    ["https://cdn.test/styles/font.woff2", undefined],
  ]);
});

test("a caller's filter is not invoked by font discovery before cloning", async () => {
  const layer = new ContentLayer();
  const root = document.createElement("div");
  root.append(document.createElement("span"));
  document.body.append(root);
  roots.push(root);
  let calls = 0;
  try {
    await expect(
      layer.capture(root, 100, 100, () => {
        calls++;
        throw new Error("stop during clone");
      }),
    ).rejects.toThrow("stop during clone");
    expect(calls).toBe(1);
  } finally {
    layer.dispose();
  }
});

test("a new font loading cycle during discovery defers selection to the clone", async () => {
  const root = fixture([face({ status: "loaded" })], {
    cssRules: [rule('url("first")')],
  });
  const fonts = root.ownerDocument.fonts;
  fonts.ready = Promise.resolve(fonts);
  serve();
  const pending = fontCSS(root, () => true);
  expect(requests).toHaveLength(1);
  fonts.ready = Promise.resolve(fonts);
  expect(await pending).toBeUndefined();
  expect(await fontCSS(root, () => true)).toContain("data:font/woff2");
});

test("switching to an already loaded family during a fetch defers discovery to the clone", async () => {
  serve();
  const root = fixture([face({ status: "loaded" }), face({ family: "Other", status: "loaded" })], {
    cssRules: [rule('url("first")'), rule('url("second")', { "font-family": "Other" })],
  });
  const fonts = root.ownerDocument.fonts;
  fonts.ready = Promise.resolve(fonts);
  const ready = fonts.ready;
  const pending = fontCSS(root, () => true);
  expect(requests).toHaveLength(1);
  root.style.fontFamily = "Other";
  expect(await pending).toBeUndefined();
  expect(fonts.ready).toBe(ready);
  expect(await fontCSS(root, () => true)).toContain("font-family: Other");
  expect(requests.map(([url]) => url)).toEqual([
    "https://host.test/first",
    "https://host.test/second",
  ]);
});

test("the font CSS is revalidated after cloning even when options were read earlier", async () => {
  serve();
  const root = fixture([face({ status: "loaded" }), face({ family: "Other", status: "loaded" })], {
    cssRules: [rule('url("first")'), rule('url("second")', { "font-family": "Other" })],
  });
  const read = await prepareFonts(root, () => true);
  expect(read()).toContain("data:font/woff2");
  root.style.fontFamily = "Other";
  expect(read()).toBeUndefined();
  expect(read()).toBeUndefined();
});

test("adding a face without a load invalidates CSS only for a family on the page", async () => {
  serve();
  const root = fixture([face({ status: "loaded" })], { cssRules: [rule('url("old")')] });
  const fonts = root.ownerDocument.fonts;
  fonts.ready = Promise.resolve(fonts);
  const read = await prepareFonts(root, () => true);
  fonts.add(face({ family: "Widget" }));
  expect(read()).toContain("data:font/woff2");
  fonts.add(face({ family: '"test face"', weight: "700" }));
  expect(read()).toBeUndefined();
  expect(read()).toBeUndefined();
});

test("a newly declared family can appear on offscreen text while cloning", async () => {
  const root = fixture([]);
  const read = await prepareFonts(root, () => true);
  expect(read()).toBe("");
  root.style.fontFamily = "Late";
  root.ownerDocument.fonts.add(face({ family: "Late" }));
  expect(read()).toBeUndefined();
});

test("replacing a face with the same descriptors invalidates the prepared CSS", async () => {
  serve();
  const old = face({ status: "loaded" });
  const root = fixture([old], { cssRules: [rule('url("old")')] });
  const read = await prepareFonts(root, () => true);
  expect(read()).toContain("data:font/woff2");
  root.ownerDocument.fonts.delete(old);
  root.ownerDocument.fonts.add({ ...old });
  expect(read()).toBeUndefined();
});

// Model browser-specific CSSOM behavior absent from happy-dom.
function detachedSheets(...sheets) {
  document.implementation.createHTMLDocument = () => ({
    createElement: () => ({ sheet: sheets.shift() }),
    head: { append() {} },
  });
}

test("a missing detached CSS parser triggers the rasterizer fallback", async () => {
  const href = "https://cdn.test/style.css";
  serve({ [href]: '@font-face {font-family: "Test Face"; src: url(font.woff2)}' });
  detachedSheets(null);
  await expect(fontCSS(fixture([], blockedSheet(href)), () => true)).rejects.toThrow();
});

test("an empty import sheet in a detached document still fetches the relative URL", async () => {
  const href = "https://cdn.test/styles/main.css";
  const child = "https://cdn.test/styles/sub/fonts.css";
  serve({ [href]: '@import "sub/fonts.css";', [child]: "@font-face {}" });
  detachedSheets(
    {
      cssRules: [
        { type: CSSRule.IMPORT_RULE, href: "sub/fonts.css", styleSheet: { cssRules: [] } },
      ],
    },
    { cssRules: [rule("url(../used.ttf)")] },
  );
  const css = await fontCSS(fixture([], blockedSheet(href)), () => true);
  expect(css).toContain("data:font/woff2");
  expect(requests.map(([url]) => url)).toEqual([href, child, "https://cdn.test/styles/used.ttf"]);
});

test("dispose cancels overlapping font and stylesheet requests only on its own layer", async () => {
  const root = fixture([], blockedSheet("https://cdn.test/style.css"), {
    cssRules: [rule('url("face.woff2")')],
  });
  const started = Promise.withResolvers();
  const signals = [];
  globalThis.fetch = (_url, { signal } = {}) => {
    signals.push(signal);
    if (signals.length === 6) started.resolve();
    return new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  const first = new ContentLayer();
  const second = new ContentLayer();
  const include = () => true;
  const capture = (layer) => layer.capture(root, 100, 100, include, { fontFilter: include });
  try {
    const overlapping = [capture(first), capture(first)];
    const other = capture(second);
    await started.promise;
    expect(signals.every((signal) => signal && !signal.aborted)).toBe(true);

    first.dispose();
    first.dispose();
    expect(signals.filter((signal) => signal.aborted)).toHaveLength(4);
    await Promise.all(overlapping);
    expect(first.ready).toBe(false);

    second.dispose();
    await other;
    expect(second.ready).toBe(false);
  } finally {
    first.dispose();
    second.dispose();
  }
});

test("a late response after abort skips the family recheck and leaves a fresh capture intact", async () => {
  serve();
  const root = fixture([], {
    cssRules: [rule('url("used")'), rule('url("unused")', { "font-family": "Other" })],
  });
  root.append(document.createElement("span"));
  const controller = new AbortController();
  const seen = [];
  const pending = prepareFonts(
    root,
    (node) => {
      seen.push(node);
      return true;
    },
    controller.signal,
  );
  controller.abort();
  expect(await pending).toBeUndefined();
  expect(seen).toEqual([root.firstChild]);
  expect(await fontCSS(root, () => true)).toContain("data:font/woff2;base64,Zm9udA==");
  expect(requests.map(([url]) => url)).toEqual([
    "https://host.test/used",
    "https://host.test/used",
  ]);
});
