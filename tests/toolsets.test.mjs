import { describe, expect, test } from "bun:test";
import { advancedTools } from "../src/advanced-tools.ts";
import { defaultTools } from "../src/default-tools.ts";
import { heavyTools } from "../src/heavy-tools.ts";
import { loadAdvancedTools, loadBaseTools, loadDefaultTools, loadHeavyTools } from "../src/lazy.ts";
import { baseTools } from "../src/tools.ts";

const ids = (tools) => tools.map((tool) => tool.id);

describe("split and lazy toolsets", () => {
  test("every toolbar tool has a name, icon and gesture hint", () => {
    for (const tool of defaultTools) {
      expect(tool.name.length).toBeGreaterThan(0);
      expect(tool.icon.length).toBeGreaterThan(0);
      expect(tool.hint).toMatch(/^(click|hold|drag)\b/);
    }
  });

  test("the default toolbar holds every split set once, with the broom last", () => {
    expect(ids(heavyTools)).toEqual(["demolition", "rocket", "lightning", "blackhole", "bugs"]);
    expect(ids(advancedTools)).toEqual(["laser-cutter", "acid-sprayer", "sticky-bombs"]);
    const split = [...ids(baseTools), ...ids(heavyTools), ...ids(advancedTools)];
    expect(new Set(split).size).toBe(split.length);
    expect([...ids(defaultTools)].sort()).toEqual([...split].sort());
    expect(ids(defaultTools).slice(0, 2)).toEqual(["hammer", "gun"]);
    expect(ids(defaultTools).at(-1)).toBe("broom");
  });

  test("lazy loaders return independent arrays without mutating module presets", async () => {
    const [base, heavy, advanced, all] = await Promise.all([
      loadBaseTools(),
      loadHeavyTools(),
      loadAdvancedTools(),
      loadDefaultTools(),
    ]);
    expect(ids(base)).toEqual(ids(baseTools));
    expect(ids(heavy)).toEqual(ids(heavyTools));
    expect(ids(advanced)).toEqual(ids(advancedTools));
    expect(ids(all)).toEqual(ids(defaultTools));
    base.pop();
    heavy.pop();
    advanced.pop();
    all.pop();
    expect(ids(base)).toEqual(ids(baseTools).slice(0, -1));
    expect(ids(baseTools)).toHaveLength(base.length + 1);
    expect(ids(heavyTools)).toHaveLength(heavy.length + 1);
    expect(ids(advancedTools)).toHaveLength(advanced.length + 1);
    expect(ids(defaultTools)).toHaveLength(all.length + 1);
  });
});
