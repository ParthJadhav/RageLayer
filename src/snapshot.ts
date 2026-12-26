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
  return JSON.stringify([family(name), ...traits.map((v) => v || "normal")]);
}

function range(s: string) {
  return `:${s.replace(/\s/g, "").toUpperCase()}`;
}

// Stylesheets, @import and @media expose the same optional media list.
function inactive({ media }: (CSSStyleSheet | CSSRule) & { media?: MediaList }) {
  return media?.mediaText && !matchMedia(media.mediaText).matches;
}

async function embed(rule: CSSFontFaceRule, base: string, signal?: AbortSignal) {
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
        const data = await fetchAsDataURL(new URL(url, base).href, { signal }, ({ res, result }) =>
          res.ok ? result : "data:,",
        );
        return `url(${JSON.stringify(data)})`;
      } catch {
        return 'url("data:,")';
      }
    }),
  );
  let i = 0;
  return rule.cssText.replace(src, () => src.replace(urls, () => sources[i++]));
}

/** html-to-image embeds every subset of a used family and inlines imports into
 * the host document. Supply the CSS directly so the host sheets stay untouched. */
export async function fontCSS(
  root: HTMLElement,
  filter: (node: Node) => boolean,
  signal?: AbortSignal,
) {
  const doc = root.ownerDocument;
  const used = new Set<string>();
  function visit(el: Element) {
    // A quoted family name can itself contain a comma.
    for (const name of getComputedStyle(el).fontFamily.match(
      /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,'"]+/g,
    ) ?? []) {
      used.add(family(name));
    }
    for (const child of el instanceof HTMLSlotElement
      ? el.assignedElements()
      : (el.shadowRoot ?? el).children) {
      if (filter(child)) visit(child);
    }
  }

  visit(root);
  const ready = doc.fonts?.ready;
  let limit = Infinity;
  const faces = new Set(doc.fonts);
  // Variant keys track loaded siblings. Range keys track whether every
  // matching face is unloaded. The separator keeps the two disjoint.
  const known: Record<string, boolean> = {};
  for (const f of faces) {
    if (!f.unicodeRange) continue;
    const id = variant(f.family, f.weight, f.style, f.stretch);
    if (f.status === "loaded") known[id] = true;
    const key = id + range(f.unicodeRange);
    known[key] = known[key] !== false && f.status === "unloaded";
  }

  async function read(sheet: CSSStyleSheet | null, base: string, path: string[]): Promise<string> {
    if (sheet?.disabled || path.includes(base)) return "";
    try {
      if (sheet) return collect(sheet.cssRules, base, path);
    } catch {
      // The CSSOM may deny access while a CORS fetch is allowed.
      if (!sheet?.href) return "";
    }
    const res = await fetch(base, { signal }).catch(() => null);
    if (!res?.ok) return "";
    // An inert document retains imports without applying styles to the host.
    // If detached CSSOM access fails, let capture fall back to the rasterizer.
    const copy = document.implementation.createHTMLDocument();
    const el = copy.createElement("style");
    el.textContent = await res.text().catch(() => "");
    copy.head.append(el);
    return collect(el.sheet!.cssRules, res.url || base, [...path, base]);
  }

  async function collect(rules: CSSRuleList, base: string, path: string[]): Promise<string> {
    const parts: Promise<string>[] = [];
    for (const rule of rules) {
      if (inactive(rule)) continue;
      if (rule.type === CSSRule.FONT_FACE_RULE) {
        const s = (rule as CSSFontFaceRule).style;
        if (!used.has(family(s.fontFamily))) {
          limit = used.size;
          continue;
        }
        const id = variant(s.fontFamily, s.fontWeight, s.fontStyle, s.fontStretch);
        if (!known[id] || !known[id + range(s.getPropertyValue("unicode-range"))])
          parts.push(embed(rule as CSSFontFaceRule, base, signal));
      } else if (rule.type === CSSRule.IMPORT_RULE) {
        // Firefox gives detached imports an empty sheet. Only the live
        // document can have loaded an import through the CSSOM.
        parts.push(
          read(
            path.length ? null : (rule as CSSImportRule).styleSheet,
            new URL((rule as CSSImportRule).href, base).href,
            path,
          ),
        );
      } else if (rule.type !== CSSRule.STYLE_RULE && "cssRules" in rule) {
        if (rule instanceof CSSSupportsRule && !CSS.supports(rule.conditionText)) continue;
        parts.push(collect(rule.cssRules as CSSRuleList, base, path));
      }
    }
    return (await Promise.all(parts)).join("\n");
  }

  const css = (
    await Promise.all(
      Array.from(doc.styleSheets, (sheet) =>
        inactive(sheet) ? "" : read(sheet, sheet.href ?? doc.baseURI, []),
      ),
    )
  ).join("\n");
  if (signal?.aborted) return;
  // html-to-image can read the option more than once. Validate on each
  // read, including after cloning. Offscreen text can gain a new face
  // without triggering a load. Revisit the tree for additions or skipped
  // families, but keep the fast path if only unrelated faces appeared.
  return () => {
    try {
      if (limit < Infinity || doc.fonts?.size > faces.size) visit(root);
      if (used.size > limit || ready !== doc.fonts?.ready) return;
      let kept = 0;
      for (const f of doc.fonts ?? []) {
        if (faces.has(f)) kept++;
        else if (used.has(family(f.family))) return;
      }
      // A removal or replacement invalidates the original selection.
      if (kept === faces.size) return css;
    } catch {
      // The document may no longer support style queries. Use the clone.
    }
  };
}
