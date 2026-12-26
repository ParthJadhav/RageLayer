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
    select.options[0]?.disabled ||
    select.querySelector(
      `:not(option, optgroup), option *, optgroup optgroup, [is], [${RAGELAYER_IGNORE_ATTR}]`,
    )
  ) {
    return false;
  }

  // Keep all groups. Only handle a single level of label-only groups, with
  // no direct options or disabled groups that could change the fallback label.
  if (select.querySelector("optgroup")) {
    if (select.closest('bdi, [dir="auto" i]')) return false;
    for (const group of select.children) {
      if (
        group.localName !== "optgroup" ||
        !group.childElementCount ||
        group.attributes.length !== 1 ||
        !group.hasAttribute("label")
      ) {
        return false;
      }
    }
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
function mayCopyStyles(root: HTMLElement) {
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
    if (node instanceof HTMLOptionElement && node.parentElement) {
      const parent = node.parentElement;
      const select = parent.localName === "optgroup" ? parent.parentElement : parent;
      if (!(select instanceof HTMLSelectElement)) return true;
      const value = menus.get(select);
      // Serialization can restore the first option or a selected attribute.
      // html-to-image also marks the first direct child matching the value.
      // Keep explicit matches even when the current choice is in a group.
      if (
        value === undefined ||
        node === select.options[0] ||
        node.selected ||
        node.defaultSelected ||
        node.getAttribute("value") === value ||
        node.attributes.length > (node.hasAttribute("value") ? 1 : 0)
      ) {
        return true;
      }
      // Keep image dependencies and any fonts not covered by the group.
      const style = getComputedStyle(node);
      return (
        style.backgroundImage !== "none" ||
        style.maskImage !== "none" ||
        (parent !== select && style.fontFamily !== getComputedStyle(parent).fontFamily)
      );
    }
    return true;
  };
}
