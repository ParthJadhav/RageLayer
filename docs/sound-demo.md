---
layout: false
search: false
head:
  - - meta
    - name: robots
      content: noindex
---

<script setup>
import { onMounted, onUnmounted, ref } from "vue";

const history = ref();
const current = ref("");
let layer;

function speaker() {
  return layer.shadowRoot.querySelector('button[aria-label$=" sound"]');
}

function read(step) {
  const button = speaker();
  const audio = layer.rageLayerEngine.sound.enabled ? "on" : "off";
  const label = button.getAttribute("aria-label");
  const pressed = button.getAttribute("aria-pressed");
  current.value = `Sound ${audio} · ${label} · aria-pressed="${pressed}"`;
  if (!step) return;

  // Keep the actual rendered controls from each step, without duplicating click targets.
  const row = document.createElement("div");
  const caption = document.createElement("div");
  const title = document.createElement("strong");
  title.textContent = `${step} · Sound ${audio}`;
  caption.append(title, document.createElement("br"), `${label} · aria-pressed="${pressed}"`);
  const preview = document.createElement("div");
  preview.inert = true;
  const root = preview.attachShadow({ mode: "open" });
  const bar = layer.shadowRoot.querySelector('[role="toolbar"]').cloneNode(true);
  bar.style.cssText = "width:max-content;animation:none;box-shadow:none";
  root.append(layer.shadowRoot.querySelector("style").cloneNode(true), bar);
  row.append(caption, preview);
  history.value.append(row);
}

function openToolbar() {
  history.value.replaceChildren();
  layer.inert = true;
  document.body.append(layer);
  layer.inert = false;
  speaker().dispatchEvent(new PointerEvent("pointerenter"));
  read("Opened");
  layer.rageLayerEngine.setSound(true);
  read("Host enabled");
  speaker().click();
  read("First click");
  layer.rageLayerEngine.on("soundchange", () => read());
}

onMounted(async () => {
  const { defineRageLayerElement } = await import("../src/element");
  if (!history.value) return;
  defineRageLayerElement();
  layer = document.createElement("rage-layer");
  layer.configure({ tools: [], captureContent: false, history: false });
  layer.addEventListener("ragelayer-close", () => {
    layer.remove();
    current.value = "";
  });
  openToolbar();
});

onUnmounted(() => layer?.remove());
</script>

<div class="sound-example">
  <div ref="history" class="history"></div>
  <button v-if="current" @click="layer.rageLayerEngine.setSound(true)">Enable from host</button>
  <button v-else @click="openToolbar">Reopen toolbar</button>
  <div role="status">{{ current }}</div>
</div>

<style>
.sound-example { padding: 0 18px; text-align: center; font-size: 14px; }
.sound-example .history > div { display: flex; align-items: center; justify-content: space-between; text-align: left; padding: 10px 0; border-bottom: 1px solid var(--vp-c-divider); }
.sound-example .history > div > div:last-child { position: static; display: block; }
.sound-example button { margin: 14px 0 8px; padding: 6px 16px; border-radius: 20px; background: var(--vp-c-brand-3); color: white; font-weight: 600; }
@media (max-width: 500px) {
  .sound-example { padding: 0 6px; font-size: 12px; }
  .sound-example .history > div { flex-direction: column; text-align: center; gap: 4px; padding: 4px 0; line-height: 18px; }
}
</style>
