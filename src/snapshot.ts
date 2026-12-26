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

const failedSource = 'url("data:,")';

interface FontFile {
  source: string;
  separate?: boolean;
  retry?: "network" | "server";
}

async function requestFont(url: string, signal?: AbortSignal): Promise<FontFile> {
  if (signal?.aborted) return { source: failedSource };
  let separate = false;
  try {
    // Read the status before encoding. The rasterizer's helper throws on a
    // 404, making a missing file indistinguishable from a dropped transfer.
    const res = await fetch(url, { signal });
    separate =
      res.redirected ||
      /(?:^|,)\s*no-store\s*(?:,|$)/i.test(res.headers.get("cache-control") ?? "");
    if (!res.ok) {
      const retry = [500, 502, 503, 504].includes(res.status) && !res.headers.has("retry-after");
      return { source: failedSource, separate, retry: retry ? "server" : undefined };
    }
    const blob = await res.blob();
    const source = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(`url(${JSON.stringify(reader.result)})`);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
    // A partial or empty file must not spoil every alias.
    return { source, separate: separate || res.status !== 200 || !blob.size };
  } catch {
    return { source: failedSource, separate, retry: "network" };
  }
}

async function embed(rule: CSSFontFaceRule, base: string, file: (url: string) => Promise<string>) {
  // Rewrite only URLs in the CSSOM-serialized src. Keep format(), tech(),
  // local(), data URLs and the original fallback order intact.
  const src = rule.style.getPropertyValue("src");
  const urls = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|url\((["']?)(.*?)\1\)/g;
  // Quoted strings outside url() are opaque, even in local("url(...)").
  const sources = await Promise.all(
    Array.from(src.matchAll(urls), ([token, , url]) => {
      if (!url || /^data:/i.test(url)) return token;
      try {
        return file(new URL(url, base).href);
      } catch {
        return failedSource;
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
  // A skipped subtree can become visible when the entire page is cloned.
  // Its text may require subsets that the browser has not loaded yet.
  const deferred = new Set<string>();
  function collectFamilies(style: CSSStyleDeclaration, skipped: boolean) {
    // A quoted family name can itself contain a comma.
    for (const name of style.fontFamily.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,'"]+/g) ??
      []) {
      const key = family(name);
      used.add(key);
      if (skipped) deferred.add(key);
    }
  }
  function visit(el: Element, skipped = false) {
    const style = getComputedStyle(el);
    const deferredLayout = skipped || style.contentVisibility === "auto";
    collectFamilies(style, deferredLayout);
    // Generated icons can be the only users of a web font.
    if (doc.fonts?.size) {
      for (const pseudo of [":before", ":after"]) {
        const style = getComputedStyle(el, pseudo);
        if (style.content && style.content !== "none" && style.content !== "normal")
          collectFamilies(style, deferredLayout);
      }
    }
    for (const child of el instanceof HTMLSlotElement
      ? el.assignedElements()
      : (el.shadowRoot ?? el).children) {
      if (filter(child)) visit(child, deferredLayout);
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

  // Only combine requests discovered together. Even if the URL and ETag
  // match, a later import can run after a response changed an HttpOnly cookie.
  const files = new Map<string, { attempts: Promise<FontFile>[]; users: number }>();
  async function file(url: string) {
    // A response can set an HttpOnly cookie before we learn it is no-store.
    // Start credentialed requests together, as independent faces would.
    // srcdoc frames inherit their parent's origin despite their opaque URL.
    if (new URL(url).origin === (window.origin ?? window.location.origin))
      return (await requestFont(url, signal)).source;
    if (!files.size) queueMicrotask(() => files.clear());
    let entry = files.get(url);
    if (!entry) {
      entry = { attempts: [requestFont(url, signal)], users: 0 };
      files.set(url, entry);
    }
    const index = entry.users++;
    let owner = 0;
    let result = await entry.attempts[owner];
    // Borrow another waiting face's attempt after a transient failure. Limit
    // retries to one for a server error and two for interrupted transfers.
    while (!result.separate && result.retry && owner + 1 < entry.users && !signal?.aborted) {
      if (owner >= (result.retry === "network" ? 2 : 1)) break;
      owner++;
      result = await (entry.attempts[owner] ??= requestFont(url, signal));
    }
    // Keep non-shareable responses with their original caller, even on retry.
    if (result.separate && index < owner) return failedSource;
    // After repeated interruptions, let remaining faces proceed independently.
    if (index > owner && (result.separate || result.retry === "network")) {
      return (await requestFont(url, signal)).source;
    }
    return result.source;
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
        if (
          deferred.has(family(s.fontFamily)) ||
          !known[id] ||
          !known[id + range(s.getPropertyValue("unicode-range"))]
        )
          parts.push(embed(rule as CSSFontFaceRule, base, file));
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
