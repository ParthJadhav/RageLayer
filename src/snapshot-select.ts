import { defaultCaptureFilter, RAGELAYER_IGNORE_ATTR } from "./capture";

// html-to-image copies the resolved width and height onto the clone. Only rely
// on these for an ordinary inline control in block flow. A flex/grid item or
// intrinsic min/max size can still depend on the widest label after cloning.
function fixedMenu(n: HTMLSelectElement) {
  if (
    n.multiple ||
    n.size > 1 ||
    !n.parentElement ||
    !CSS.supports("selector(select:open)") ||
    n.matches(":open")
  ) {
    return false;
  }
  const s = getComputedStyle(n);
  return (
    s.appearance === "auto" &&
    s.fieldSizing === "fixed" &&
    s.display === "inline-block" &&
    s.writingMode === "horizontal-tb" &&
    s.width.endsWith("px") &&
    s.height.endsWith("px") &&
    s.minWidth === "0px" &&
    s.minHeight === "0px" &&
    s.maxWidth === "none" &&
    s.maxHeight === "none" &&
    getComputedStyle(n.parentElement).display === "block"
  );
}

// A sheet inside the serialized subtree could restyle the clone based on
// option count (e.g. :has) or override the copied dimensions. Shadow trees,
// frames and SVG references can bring in sheets from outside that subtree.
export function mayCopyStyles(root: HTMLElement) {
  if (root.shadowRoot || root.querySelector("style,link,iframe,slot,use")) return true;
  for (const n of root.querySelectorAll("*")) {
    if (n.shadowRoot) return true;
  }
  return false;
}

/** Filter for one snapshot using the default capture exclusions. */
export function makeSelectFilter(root: HTMLElement) {
  let css: boolean | undefined;
  let field: HTMLInputElement | null | undefined;
  // Only direct options in a flat list can qualify. The depth-first
  // clone cannot enter another menu while it is visiting those options.
  let list: HTMLSelectElement | HTMLDataListElement | undefined;
  let value: string | null;
  return (n: Node) => {
    if (!defaultCaptureFilter(n)) return false;
    // Check the raw type, too. An unsupported type can reflect as "text".
    // html-to-image visits the input before copying its attributes. A range
    // already cloned can still show ticks after its live type or list changes.
    if (n instanceof HTMLInputElement) {
      field = field === undefined && !n.matches("[is],[type]:not([type=text])") ? n : null;
    }
    if (n instanceof HTMLOptionElement && n.parentElement === list) {
      // Keep the indicator, and the first, selected and explicit value
      // matches that can determine a closed select's label after cloning.
      // Any attribute besides value (including selected) keeps the option.
      // For a datalist (null value), preserve separate font dependencies too.
      if (
        n === list.firstElementChild ||
        n.selected ||
        n.defaultSelected ||
        n.getAttribute("value") === value ||
        n.attributes.length > +n.hasAttribute("value")
      ) {
        return true;
      }
      const s = getComputedStyle(n);
      return (
        s.backgroundImage !== "none" ||
        s.maskImage !== "none" ||
        (value === null && s.fontFamily !== getComputedStyle(list).fontFamily)
      );
    }
    const menu = n instanceof HTMLSelectElement;
    // The input must already have been visited. Count both ends of the
    // association. Require one input even if a later slider hasn't acquired
    // its list attribute yet. Restrict IDs to plain CSS identifiers.
    if (
      (menu || (typeof HTMLDataListElement === "function" && n instanceof HTMLDataListElement)) &&
      n.childElementCount >= 100 &&
      !n.hasAttribute("is") &&
      !n.querySelector(
        `:not(option),option *,[is],[${RAGELAYER_IGNORE_ATTR}],:first-child[disabled]${menu ? "" : ",:not([value]),[id]"}`,
      ) &&
      (menu
        ? fixedMenu(n)
        : field?.type === "text" &&
          n.getRootNode() === document &&
          /^[a-z][\w-]*$/i.test(n.id) &&
          field.list === n &&
          document.querySelectorAll(`input,[list],#${n.id}`).length === 2 &&
          !n.closest('bdi,[dir="auto" i]') &&
          n.firstElementChild?.getAttribute("value") &&
          getComputedStyle(n).display === "none") &&
      !(css ??= mayCopyStyles(root))
    ) {
      list = n;
      value = menu ? n.value : null;
    }
    return true;
  };
}
