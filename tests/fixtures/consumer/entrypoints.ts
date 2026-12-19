import { RageLayerEngine, type RageLayerEngineOptions, type Tool } from "ragelayer/engine";
import { loadAdvancedTools, loadBaseTools, loadDefaultTools, loadHeavyTools } from "ragelayer/lazy";
import { createRateLimiter, createTool } from "ragelayer/sdk";
import { baseTools, broom, hammer } from "ragelayer/tools";
import { advancedTools, gravityGun, laserCutter } from "ragelayer/tools/advanced";
import { blackHole, heavyTools, rocketLauncher } from "ragelayer/tools/heavy";

const options = {
  captureContent: false,
  pauseWhenHidden: true,
  toolScale: 1.25,
  history: { maxEntries: 3, maxPixels: 8_000_000 },
} satisfies RageLayerEngineOptions;

const selected: Tool[] = [hammer, broom, blackHole, rocketLauncher];
const engine = new RageLayerEngine(options);
const ready: Promise<"idle" | "snapshot" | "live"> = engine.whenReady(new AbortController().signal);
void ready;
engine.registerTools(selected);
engine.unregisterTool("blackhole");
engine.pause();
engine.resume();
void engine.paused;
void baseTools;
void heavyTools;
void advancedTools;
void gravityGun;
void laserCutter;
void selected;
void createRateLimiter(20);
void createTool({
  id: "fixture",
  name: "Fixture",
  icon: "F",
  hint: "fixture",
  createState: () => ({ hits: 0 }),
  onDown(state, api, event) {
    state.hits++;
    api.signalInteraction("impact", event.x, event.y);
  },
});
void Promise.all([loadBaseTools(), loadHeavyTools(), loadAdvancedTools(), loadDefaultTools()]);
