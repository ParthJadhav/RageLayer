import { fetchAsDataURL } from "html-to-image/es/dataurl";

// Keep font discovery in the same lazy chunk as the snapshot rasterizer.
export { toCanvas } from "html-to-image";

function family(name: string) {
  return name
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();
}

// Only skip a Unicode subset after the browser has selected a sibling with
// the same family, style, weight and stretch. Missing data, pending loads
// and duplicate descriptors must not drop a potentially visible face.
function variant(name: string, ...traits: string[]) {
  return JSON.stringify([family(name), ...traits.map((value) => value || "normal")]);
}

function range(value: string) {
  return value.replace(/\s/g, "").toUpperCase();
}

function unusedSubsets(fonts: FontFaceSet) {
  const loaded = new Set<string>();
  const unused = new Map<string, boolean>();
  for (const face of fonts ?? []) {
    if (!face.unicodeRange) continue;
    const id = variant(face.family, face.weight, face.style, face.stretch);
    if (face.status === "loaded") loaded.add(id);
    const key = id + range(face.unicodeRange);
    unused.set(key, unused.get(key) !== false && face.status === "unloaded");
  }
  return (style: CSSStyleDeclaration) => {
    const id = variant(style.fontFamily, style.fontWeight, style.fontStyle, style.fontStretch);
    return loaded.has(id) && unused.get(id + range(style.getPropertyValue("unicode-range")));
  };
}

function inactive(media?: MediaList) {
  return media?.mediaText && !matchMedia(media.mediaText).matches;
}

async function embed(rule: CSSFontFaceRule, base: string) {
  // Rewrite only URLs in the CSSOM-serialized src. Keep format(), tech(),
  // local(), data URLs and the original fallback order intact.
  const src = rule.style.getPropertyValue("src");
  const urls = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|url\((["']?)(.*?)\1\)/g;
  // Quoted strings outside url() are opaque, even in local("url(...)").
  const sources = await Promise.all(
    Array.from(src.matchAll(urls), async ([token, , url]) => {
      if (!url || /^data:/i.test(url)) return token;
      // Reuse the rasterizer's encoder without its filename-only font cache.
      // Leave a failed source syntactically valid so the next one can load.
      try {
        const data = await fetchAsDataURL(new URL(url, base).href, undefined, ({ res, result }) =>
          res.ok ? result : "data:,",
        );
        return `url(${JSON.stringify(data)})`;
      } catch {
        return 'url("data:,")';
      }
    }),
  );
  let index = 0;
  return rule.cssText.replace(src, () => src.replace(urls, () => sources[index++]));
}

/** html-to-image embeds every subset of a used family and inlines imports into
 * the host document. Supply the CSS directly so the host sheets stay untouched. */
export async function fontCSS(root: HTMLElement, filter: (node: Node) => boolean) {
  const doc = root.ownerDocument;
  const families = new Set<string>();
  function visit(el: Element) {
    // A quoted family name can itself contain a comma.
    for (const name of getComputedStyle(el).fontFamily.match(
      /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,'"]+/g,
    ) ?? []) {
      families.add(family(name));
    }
    for (const child of el instanceof HTMLSlotElement
      ? el.assignedElements()
      : (el.shadowRoot ?? el).children) {
      if (filter(child)) visit(child);
    }
  }

  visit(root);
  const ready = doc.fonts?.ready;
  const unused = unusedSubsets(doc.fonts);

  async function sheetCSS(
    sheet: CSSStyleSheet | null,
    base: string,
    path: string[],
  ): Promise<string> {
    if (sheet?.disabled || path.includes(base)) return "";
    try {
      if (sheet) return rulesCSS(sheet.cssRules, base, path);
    } catch {
      // The CSSOM may deny access while a CORS fetch is allowed.
      if (!sheet?.href) return "";
    }
    let res: Response;
    let text: string;
    try {
      res = await fetch(base);
      if (!res.ok) return "";
      text = await res.text();
    } catch {
      return "";
    }
    // An inert document retains imports without applying styles to the host.
    // If detached CSSOM access fails, let capture fall back to the rasterizer.
    const copy = document.implementation.createHTMLDocument();
    const style = copy.createElement("style");
    style.textContent = text;
    copy.head.append(style);
    return rulesCSS(style.sheet!.cssRules, res.url || base, [...path, base]);
  }

  async function rulesCSS(rules: CSSRuleList, base: string, path: string[]): Promise<string> {
    const parts: Promise<string>[] = [];
    for (const rule of rules) {
      if (rule.type === CSSRule.FONT_FACE_RULE) {
        const face = rule as CSSFontFaceRule;
        if (families.has(family(face.style.fontFamily)) && !unused(face.style))
          parts.push(embed(face, base));
      } else if (rule.type === CSSRule.IMPORT_RULE) {
        const item = rule as CSSImportRule;
        // Firefox gives detached imports an empty sheet. Only the live
        // document can have loaded an import through the CSSOM.
        if (!inactive(item.media))
          parts.push(
            sheetCSS(path.length ? null : item.styleSheet, new URL(item.href, base).href, path),
          );
      } else if (rule.type !== CSSRule.STYLE_RULE && "cssRules" in rule) {
        if (rule instanceof CSSMediaRule && inactive(rule.media)) continue;
        if (rule instanceof CSSSupportsRule && !CSS.supports(rule.conditionText)) continue;
        parts.push(rulesCSS(rule.cssRules as CSSRuleList, base, path));
      }
    }
    return (await Promise.all(parts)).join("\n");
  }

  const css = await Promise.all(
    Array.from(doc.styleSheets, (sheet) =>
      inactive(sheet.media) ? "" : sheetCSS(sheet, sheet.href ?? doc.baseURI, []),
    ),
  );
  // A new font load replaces FontFaceSet.ready, even if it finishes during
  // our fetches. Let the rasterizer discover fonts on its clone in that case.
  if (ready === doc.fonts?.ready) return css.join("\n");
}
