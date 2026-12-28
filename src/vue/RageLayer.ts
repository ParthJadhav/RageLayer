/**
 * The Vue counterpart to the React component: a real, ready-made toolbar
 * rather than a headless composable the host has to build a UI around.
 *
 * Written as a render function rather than an SFC so the package needs no
 * Vue compiler in its build, and so Vue stays an optional peer dependency
 * that only this entry point imports.
 */

import {
  computed,
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  type PropType,
  ref,
  shallowRef,
  Teleport,
  type VNode,
} from "vue";

import { RAGELAYER_IGNORE_ATTR } from "../capture";
import { defaultTools } from "../default-tools";
import type { RageLayerStrings } from "../strings";
import type { ToolbarButton, ToolbarModel, ToolbarState } from "../toolbar";
import { openToolbarSession, rovingFocusTarget, type ToolbarSession } from "../toolbar-session";
import type { RageLayerEngineOptions, Tool } from "../types";
import { acquireToolbarStyles, BAR_CLASS, releaseToolbarStyles } from "./styles";

export const RageLayer = defineComponent({
  name: "RageLayer",
  // The Teleport has no root element to receive host attributes.
  inheritAttrs: false,
  props: {
    tools: { type: Array as PropType<readonly Tool[]>, default: undefined },
    engineOptions: { type: Object as PropType<RageLayerEngineOptions>, default: undefined },
    strings: { type: Object as PropType<Partial<RageLayerStrings>>, default: undefined },
    soundDefault: { type: Boolean, default: false },
  },
  emits: ["close", "ready"],
  setup(props, { emit }) {
    const model = shallowRef<ToolbarModel | null>(null);
    // The model replaces the entire snapshot on each change.
    const state = shallowRef<ToolbarState | null>(null);
    // SSR guard: nothing renders until the component is mounted in a browser,
    // so importing and rendering this on a server is safe.
    const mounted = ref(false);
    const bar = ref<HTMLElement | null>(null);
    let unsubscribe: (() => void) | null = null;
    let session: ToolbarSession | null = null;

    const toolset = computed<readonly Tool[]>(() => props.tools ?? defaultTools);

    onMounted(() => {
      acquireToolbarStyles();
      session = openToolbarSession({
        engineOptions: { soundEnabled: props.soundDefault, history: true, ...props.engineOptions },
        tools: toolset.value,
        strings: props.strings,
        onClose: () => emit("close"),
      });
      model.value = session.model;
      unsubscribe = session.model.subscribe((next) => {
        state.value = next;
      });
      mounted.value = true;
      emit("ready", session.engine);
    });

    onBeforeUnmount(() => {
      unsubscribe?.();
      unsubscribe = null;
      model.value = null;
      releaseToolbarStyles();
      session?.close();
      session = null;
    });

    /** Arrow keys move focus inside the bar and never leave it. */
    const onBarKeyDown = (event: KeyboardEvent) => {
      const controller = model.value;
      if (!controller) return;
      const items = Array.from(bar.value?.querySelectorAll<HTMLButtonElement>("button") ?? []);
      // Hover moves the preview index, so navigate from the focused button.
      const current = items.indexOf(event.target as HTMLButtonElement);
      if (current < 0) return;
      const next = rovingFocusTarget(event.key, current, items.length);
      if (next === null) return;
      event.preventDefault();
      event.stopPropagation();
      controller.setFocusIndex(next);
      items[next]?.focus();
    };

    const renderButton = (button: ToolbarButton, index: number, current: ToolbarState): VNode =>
      h(
        "button",
        {
          key: `${button.kind}:${button.id}`,
          type: "button",
          class: "rl-btn",
          "aria-label": button.label,
          title: button.title,
          // Exactly one button is tabbable; arrows move within the group.
          tabindex: index === current.focusIndex ? 0 : -1,
          ...(button.pressed === undefined ? {} : { "aria-pressed": String(button.pressed) }),
          ...(button.disabled ? { "aria-disabled": "true" } : {}),
          style: button.color ? { color: button.color } : {},
          onClick: () => {
            // `aria-disabled` keeps the button reachable, so the press is
            // refused here rather than by the `disabled` attribute.
            if (!button.disabled) button.run();
          },
          onFocus: () => model.value?.setFocusIndex(index),
          onPointerenter: () => model.value?.setFocusIndex(index),
          onPointerdown: () => model.value?.setFocusIndex(index),
        },
        button.icon
          ? [h("img", { src: button.icon, alt: "", width: 28, height: 28 })]
          : button.iconPath
            ? [
                h(
                  "svg",
                  {
                    viewBox: "0 0 24 24",
                    width: 22,
                    height: 22,
                    fill: "none",
                    stroke: "currentColor",
                    "stroke-width": 1.8,
                    "stroke-linecap": "round",
                    "stroke-linejoin": "round",
                    "aria-hidden": "true",
                    focusable: "false",
                  },
                  [h("path", { d: button.iconPath })],
                ),
              ]
            : [button.toolIcon ?? ""],
      );

    // A host can pass fresh inline options on every render. Give Vue a stable
    // child whose only prop changes when the toolbar actually needs an update.
    const Toolbar = ({ current }: { current: ToolbarState }) => {
      const children: VNode[] = [];
      let previousKind: ToolbarButton["kind"] | null = null;
      current.buttons.forEach((button, index) => {
        if (previousKind === "tool" && button.kind === "action") {
          children.push(h("span", { key: `divider:${button.id}`, class: "rl-divider" }));
        }
        previousKind = button.kind;
        children.push(renderButton(button, index, current));
      });

      if (current.status) {
        children.push(
          h("span", { key: "status", class: "rl-chip", title: current.status.title }, [
            h("span", {
              class: current.status.color ? "rl-dot" : "rl-dot rl-dot-pending",
              style: current.status.color ? { color: current.status.color } : undefined,
            }),
            current.status.label,
          ]),
        );
      }

      return h(Teleport, { to: "body" }, [
        h("div", { class: "rl-host", [RAGELAYER_IGNORE_ATTR]: "" }, [
          current.flash ? h("div", { class: "rl-flash", role: "status" }, current.flash) : null,
          current.hint
            ? h("div", { key: "guide", class: "rl-guide", "aria-hidden": "true" }, current.hint)
            : null,
          h(
            "div",
            {
              ref: bar,
              class: BAR_CLASS,
              role: "toolbar",
              "aria-label": current.toolbarLabel,
              "aria-orientation": "horizontal",
              onKeydown: onBarKeyDown,
            },
            children,
          ),
        ]),
      ]);
    };

    return () => {
      const current = state.value;
      return mounted.value && current ? h(Toolbar, { current }) : null;
    };
  },
});

export default RageLayer;
