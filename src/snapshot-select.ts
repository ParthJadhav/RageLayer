import { defaultCaptureFilter, RAGELAYER_IGNORE_ATTR } from "./capture";

// html-to-image copies the resolved width and height onto the clone. Only rely
// on these for an ordinary inline control in block flow. A flex/grid item or
// intrinsic min/max size can still depend on the widest label after cloning.
function isFixedSizeMenu(select: HTMLSelectElement) {
  if (
    select.length < 100 ||
    select.multiple ||
    select.size > 1 ||
    !select.parentElement ||
    !CSS.supports("selector(select:open)") ||
    select.matches(":open") ||
    select.hasAttribute("is") ||
    select.querySelector(`:not(option), option *, [is], [${RAGELAYER_IGNORE_ATTR}]`) ||
    select.firstElementChild?.hasAttribute("disabled")
  ) {
    return false;
  }

  const style = getComputedStyle(select);
  return (
    style.appearance === "auto" &&
    style.getPropertyValue("field-sizing") === "fixed" &&
    style.display === "inline-block" &&
    style.writingMode === "horizontal-tb" &&
    style.width.endsWith("px") &&
    style.height.endsWith("px") &&
    style.minWidth === "0px" &&
    style.minHeight === "0px" &&
    style.maxWidth === "none" &&
    style.maxHeight === "none" &&
    getComputedStyle(select.parentElement).display === "block"
  );
}

// A sheet inside the serialized subtree could restyle the clone based on
// option count (e.g. :has) or override the copied dimensions. Shadow trees,
// frames and SVG references can bring in sheets from outside that subtree.
export function mayCopyStyles(root: HTMLElement) {
  if (root.shadowRoot || root.querySelector("style, link, iframe, slot, use")) return true;
  for (const node of root.querySelectorAll("*")) {
    if (node.shadowRoot) return true;
  }
  return false;
}

/** Filter for one snapshot using the default capture exclusions. */
export function makeSelectFilter(root: HTMLElement) {
  let copiesStyles: boolean | undefined;
  const menus = new WeakMap<HTMLSelectElement, string>();
  return (node: Node) => {
    if (!defaultCaptureFilter(node)) return false;
    if (node instanceof HTMLSelectElement && isFixedSizeMenu(node)) {
      copiesStyles ??= mayCopyStyles(root);
      if (!copiesStyles) menus.set(node, node.value);
    }
    if (node instanceof HTMLOptionElement && node.parentElement instanceof HTMLSelectElement) {
      const select = node.parentElement;
      const value = menus.get(select);
      // Serialization can restore the first option or a selected attribute.
      // html-to-image also marks the first explicit value match, which may
      // differ from the selected option for duplicates or value-less labels.
      if (
        value === undefined ||
        node === select.firstElementChild ||
        node.selected ||
        node.defaultSelected ||
        node.getAttribute("value") === value ||
        node.attributes.length > (node.hasAttribute("value") ? 1 : 0)
      ) {
        return true;
      }
      // Leave image embedding alone, even for a plain option styled by a sheet.
      const style = getComputedStyle(node);
      return style.backgroundImage !== "none" || style.maskImage !== "none";
    }
    return true;
  };
}
