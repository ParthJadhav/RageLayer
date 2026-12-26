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

  // Keep all groups. Only handle a single level of label-only groups, with
  // no direct options or disabled groups that could change the fallback label.
  if (n.querySelector("optgroup")) {
    if (n.closest('bdi, [dir="auto" i]')) return false;
    for (const group of n.children) {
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
  if (root.shadowRoot || Element.prototype.querySelector.call(root, "style,link,iframe,slot,use"))
    return true;
  for (const n of Element.prototype.querySelectorAll.call(root, "*")) {
    if (n.shadowRoot) return true;
  }
  return false;
}

/** Filter for one snapshot using the default capture exclusions. */
export function makeSelectFilter(root: HTMLElement) {
  let css: boolean | undefined;
  let field: HTMLInputElement | null | undefined;
  // The depth-first clone cannot enter another list while it visits
  // these plain options or their groups.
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
    if (list && n instanceof HTMLOptionElement && n.parentElement) {
      const parent = n.parentElement;
      const grouped = parent.localName === "optgroup" && list instanceof HTMLSelectElement;
      if ((grouped ? parent.parentElement : parent) !== list) return true;
      // Keep the indicator, and the first, selected and explicit value
      // matches that can determine a closed select's label after cloning.
      // Any attribute besides value (including selected) keeps the option.
      // Preserve separate font dependencies for groups and datalists.
      if (
        n === (list instanceof HTMLSelectElement ? list.options[0] : list.firstElementChild) ||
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
        ((value === null || grouped) && s.fontFamily !== getComputedStyle(parent).fontFamily)
      );
    }
    const menu = n instanceof HTMLSelectElement;
    // The input must already have been visited. Count both ends of the
    // association. Require one input even if a later slider hasn't acquired
    // its list attribute yet. Restrict IDs to plain CSS identifiers.
    if (
      (menu || (typeof HTMLDataListElement === "function" && n instanceof HTMLDataListElement)) &&
      (menu ? n.length : n.childElementCount) >= 100 &&
      !n.hasAttribute("is") &&
      !n.querySelector(
        menu
          ? `:not(option, optgroup), option *, optgroup optgroup, [is], [${RAGELAYER_IGNORE_ATTR}]`
          : `:not(option), option *, [is], [${RAGELAYER_IGNORE_ATTR}], :first-child[disabled], :not([value]), [id]`,
      ) &&
      (menu
        ? !n.options[0]?.disabled && fixedMenu(n)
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
