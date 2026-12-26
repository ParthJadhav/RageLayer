import { defaultCaptureFilter } from "./capture";

// Removing the text makes the cloned script match :empty. A copied stylesheet
// could then change even a distant sibling via :has(). html-to-image also
// creates style elements for generated content and flattens open shadow trees.
function mayCopyStyles(root: HTMLElement) {
  if (root.querySelector("style,link,iframe,slot,[is]")) return true;
  function unsafe(el: Element) {
    if (!(el instanceof HTMLElement) || el.shadowRoot || /-/.test(el.localName)) return true;
    for (const pseudo of ["::before", "::after"]) {
      const content = getComputedStyle(el, pseudo).content;
      if (content && content !== "none") return true;
    }
    return false;
  }
  if (unsafe(root)) return true;
  for (const el of root.querySelectorAll("*")) {
    if (unsafe(el)) return true;
  }
  return false;
}

/** Keep the script itself. Only its large, unpainted JSON text is expendable. */
export function filterSnapshotJson(
  root: HTMLElement,
  include: (node: Node) => boolean,
  hostFilter = include,
) {
  if (hostFilter !== defaultCaptureFilter || !/^(body|main|div)$/.test(root.localName)) {
    return include;
  }
  let copiesStyles: boolean | undefined;
  return (node: Node) => {
    if (!include(node)) return false;
    if (node.nodeType !== 3 || (node as Text).length < 16384) return true;
    const script = node.parentElement;
    // Only direct children of an ordinary light-DOM root. Requiring type as
    // the sole attribute also excludes IDs, slots, custom elements and src.
    if (
      !(script instanceof HTMLScriptElement) ||
      script.parentElement !== root ||
      script.attributes.length !== 1 ||
      script.getAttribute("type") !== "application/json" ||
      script.childNodes.length !== 1 ||
      root.getRootNode() !== document ||
      root.closest('bdi,[dir="auto" i],[is],[slot]') ||
      getComputedStyle(script).display !== "none"
    ) {
      return true;
    }
    return (copiesStyles ??= mayCopyStyles(root));
  };
}
