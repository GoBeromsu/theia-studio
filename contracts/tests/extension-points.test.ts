import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { registerPlugins, type PluginHost } from "../../apps/server/src/plugins.ts";
import { toFeatureRoutes, featureRoutes } from "../../apps/web/src/routes.tsx";
import { ROUTE_MODULES, type RoutesPlugin } from "../src/index.ts";

describe("C13 apps/server/src/plugins.ts", () => {
  it("registers the engine, publishing and insight routes modules in order with the shared deps", async () => {
    const registered: { spec: string; deps: unknown }[] = [];
    const plugins = new Map<string, RoutesPlugin<unknown, { db: string }>>();
    for (const spec of ROUTE_MODULES) {
      const plugin = async () => {};
      Object.defineProperty(plugin, "name", { value: spec });
      plugins.set(spec, plugin);
    }
    const app: PluginHost<{ db: string }> = {
      register(plugin, deps) {
        registered.push({ spec: plugin.name, deps });
      },
    };
    await registerPlugins(app, { db: "studio.db" }, async (spec) => ({ default: plugins.get(spec) }));
    expect(registered).toEqual([
      { spec: "@studio/engine/routes", deps: { db: "studio.db" } },
      { spec: "@studio/publishing/routes", deps: { db: "studio.db" } },
      { spec: "@studio/insight/routes", deps: { db: "studio.db" } },
    ]);
  });

  it("rejects a routes module without a default plugin", async () => {
    const app: PluginHost<null> = { register() {} };
    await expect(registerPlugins(app, null, async () => ({}))).rejects.toThrow(/@studio\/engine\/routes must default-export/);
  });
});

describe("C13 apps/web/src/routes.tsx", () => {
  it("maps features/<name>/index.tsx to lazy routes at /<name>/*, sorted by name", () => {
    const load = async () => ({ default: () => null });
    const routes = toFeatureRoutes({ "../features/board/index.tsx": load, "../features/approval/index.tsx": load });
    expect(routes.map((r) => [r.name, r.path])).toEqual([
      ["approval", "/approval/*"],
      ["board", "/board/*"],
    ]);
    expect(routes[0]?.Component.$$typeof).toBe(Symbol.for("react.lazy"));
  });

  it("serves exactly the feature folders that have an index.tsx, each at /<name>/*, sorted and unique (change 007)", () => {
    const featuresDir = fileURLToPath(new URL("../../apps/web/features/", import.meta.url));
    const folders = readdirSync(featuresDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(featuresDir, d.name, "index.tsx")))
      .map((d) => d.name)
      .sort();
    const names = featureRoutes.map((r) => r.name);
    for (const r of featureRoutes) expect(r.path).toBe(`/${r.name}/*`);
    expect(names).toEqual([...new Set(names)].sort());
    expect(names).toEqual(folders);
  });
});
