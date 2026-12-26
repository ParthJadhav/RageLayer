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
  return `:${value.replace(/\s/g, "").toUpperCase()}`;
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
    return { source, separate };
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
  let index = 0;
  return rule.cssText.replace(src, () => src.replace(urls, () => sources[index++]));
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
  // Only omitting a whole family makes a second tree walk necessary.
  let limit = Infinity;
  const faces = [...(doc.fonts ?? [])];
  // Variant keys track loaded siblings. Range keys track whether every
  // matching face is unloaded. The separator keeps the two disjoint.
  const known: Record<string, boolean> = Object.create(null);
  for (const face of faces) {
    if (!face.unicodeRange) continue;
    const id = variant(face.family, face.weight, face.style, face.stretch);
    if (face.status === "loaded") known[id] = true;
    const key = id + range(face.unicodeRange);
    known[key] = known[key] !== false && face.status === "unloaded";
  }
  function skip(style: CSSStyleDeclaration) {
    if (!used.has(family(style.fontFamily))) {
      limit = used.size;
      return true;
    }
    const id = variant(style.fontFamily, style.fontWeight, style.fontStyle, style.fontStretch);
    return known[id] && known[id + range(style.getPropertyValue("unicode-range"))];
  }

  // Share the encoded source across faces and imports in this capture only.
  // Keep the entire resolved URL, including query parameters.
  const files = new Map<string, { attempts: Promise<FontFile>[]; users: number }>();
  async function file(url: string) {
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
    // Later imports may recover after this batch has failed.
    if (index === 0 && result.source === failedSource) files.delete(url);
    // A redirect can choose a new target for each face. Keep redirected and
    // no-store responses with their original caller, even after a retry.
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
    const style = copy.createElement("style");
    style.textContent = await res.text().catch(() => "");
    copy.head.append(style);
    return collect(style.sheet!.cssRules, res.url || base, [...path, base]);
  }

  async function collect(rules: CSSRuleList, base: string, path: string[]): Promise<string> {
    const parts: Promise<string>[] = [];
    for (const rule of rules) {
      if (inactive(rule)) continue;
      if (rule.type === CSSRule.FONT_FACE_RULE) {
        if (!skip((rule as CSSFontFaceRule).style))
          parts.push(embed(rule as CSSFontFaceRule, base, file));
      } else if (rule.type === CSSRule.IMPORT_RULE) {
        const item = rule as CSSImportRule;
        // Firefox gives detached imports an empty sheet. Only the live
        // document can have loaded an import through the CSSOM.
        parts.push(read(path.length ? null : item.styleSheet, new URL(item.href, base).href, path));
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
  // read, including after cloning. The used set grows if a skipped family
  // appears. Replaced sheets can remove faces without starting a new load.
  return () => {
    try {
      if (limit < Infinity) visit(root);
      if (used.size <= limit && ready === doc.fonts?.ready && faces.every((f) => doc.fonts.has(f)))
        return css;
    } catch {
      // The document may no longer support style queries. Use the clone.
    }
  };
}
