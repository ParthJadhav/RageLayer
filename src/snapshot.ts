import { fetchAsDataURL } from "html-to-image/es/dataurl";

// Keep font discovery in the same lazy chunk as the snapshot rasterizer.
export { toCanvas } from "html-to-image";

function familyName(name: string) {
  return name
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();
}

function faceKey(family: string, weight: string, style: string, stretch: string, range: string) {
  return JSON.stringify([
    familyName(family),
    weight || "normal",
    style || "normal",
    stretch || "normal",
    (range || "U+0-10FFFF").replace(/\s/g, "").toUpperCase(),
  ]);
}

/** CSSOM has no link from a rule to its FontFace. If several faces share a
 * descriptor tuple, one loaded, loading or unknown face keeps every candidate. */
function unloadedFaces(fonts: FontFaceSet) {
  const unused = new Map<string, boolean>();
  for (const face of fonts) {
    const key = faceKey(face.family, face.weight, face.style, face.stretch, face.unicodeRange);
    unused.set(key, unused.get(key) !== false && face.status === "unloaded");
  }
  return unused;
}

function usedFamilies(root: HTMLElement) {
  const families = new Set<string>();
  function visit(el: Element) {
    // A quoted family name can itself contain a comma.
    const stack = getComputedStyle(el).fontFamily;
    for (const name of stack.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,'"]+/g) ?? []) {
      families.add(familyName(name));
    }
    for (const child of el.children) visit(child);
    if (el.shadowRoot) {
      for (const child of el.shadowRoot.children) visit(child);
    }
  }
  visit(root);
  return families;
}

const fontRequest = { cache: "force-cache" } as const;

async function embed(rule: CSSFontFaceRule, base: string) {
  // Rewrite only URLs in the CSSOM-serialized src. Keep format(), tech(),
  // local(), data URLs and the original fallback order intact.
  const src = rule.style.getPropertyValue("src");
  const urls = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|url\((?:"([^"]*)"|'([^']*)'|([^)]*))\)/g;
  // Quoted strings outside url() are opaque, even in local("url(...)").
  const replacements = await Promise.all(
    Array.from(src.matchAll(urls), async ([token, double, single, bare]) => {
      const url = double ?? single ?? bare;
      if (!url || /^data:/i.test(url)) return token;
      // Reuse the rasterizer's encoder without its filename-only font cache.
      // Leave a failed source syntactically valid so the next one can load.
      try {
        const data = await fetchAsDataURL(
          new URL(url, base).href,
          fontRequest,
          ({ res, result }) => (res.ok ? result : "data:,"),
        );
        return `url(${JSON.stringify(data)})`;
      } catch {
        return 'url("data:,")';
      }
    }),
  );
  let index = 0;
  return rule.cssText.replace(src, () => src.replace(urls, () => replacements[index++]));
}

/** html-to-image embeds every subset of a used family and inlines imports into
 * the host document. Supply the CSS directly so the host sheets stay untouched. */
export async function snapshotFontCSS(root: HTMLElement): Promise<string | undefined> {
  const doc = root.ownerDocument;
  if (!doc.fonts) return undefined;
  if (doc.fonts.size === 0) return "";
  const families = usedFamilies(root);
  const unused = unloadedFaces(doc.fonts);

  async function sheetCSS(sheet: CSSStyleSheet): Promise<string> {
    if (sheet.disabled || (sheet.media?.mediaText && !matchMedia(sheet.media.mediaText).matches))
      return "";
    let base = sheet.href ?? doc.baseURI;
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      // Cross-origin sheets can forbid CSSOM access but allow CORS fetches.
      // Parse on a detached sheet and resolve relative URLs against the response.
      const href = sheet.href;
      if (!href) return "";
      try {
        // A cached <link> response may lack the CORS headers sent to fetch.
        const response = await fetch(href, fontRequest).catch(() => fetch(href));
        if (!response.ok) return "";
        base = response.url || base;
        const copy = new CSSStyleSheet();
        copy.replaceSync(await response.text());
        rules = copy.cssRules;
      } catch {
        return "";
      }
    }
    return rulesCSS(rules, base);
  }

  async function rulesCSS(rules: CSSRuleList, base: string): Promise<string> {
    const parts: Promise<string>[] = [];
    for (const rule of rules) {
      if (rule.type === CSSRule.FONT_FACE_RULE) {
        const face = rule as CSSFontFaceRule;
        const get = (name: string) => face.style.getPropertyValue(name);
        const family = get("font-family");
        if (!families.has(familyName(family))) continue;
        const key = faceKey(
          family,
          get("font-weight"),
          get("font-style"),
          get("font-stretch"),
          get("unicode-range"),
        );
        if (!unused.get(key)) parts.push(embed(face, base));
      } else if (rule.type === CSSRule.IMPORT_RULE) {
        const imported = (rule as CSSImportRule).styleSheet;
        if (imported) parts.push(sheetCSS(imported));
      } else if (rule.type !== CSSRule.STYLE_RULE && "cssRules" in rule) {
        if (rule instanceof CSSMediaRule && !matchMedia(rule.conditionText).matches) continue;
        if (rule instanceof CSSSupportsRule && !CSS.supports(rule.conditionText)) continue;
        parts.push(rulesCSS(rule.cssRules as CSSRuleList, base));
      }
    }
    return (await Promise.all(parts)).join("\n");
  }

  return (await Promise.all(Array.from(doc.styleSheets, sheetCSS))).join("\n");
}
