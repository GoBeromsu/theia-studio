// C13 frozen extension point (W0a). Registers the routes module of each owning package:
//   @studio/engine/routes (WS1), @studio/publishing/routes (WS5a), @studio/insight/routes (WS7a).
// Nobody edits this file after W0a; new routes are added inside those packages (plan 4.3 C13, 4.4).
import { ROUTE_MODULES, type RoutesModule, type RoutesPlugin } from "@studio/contracts";

/** Structural subset of a Fastify instance used here. */
export interface PluginHost<Deps> {
  register(plugin: RoutesPlugin<unknown, Deps>, deps: Deps): unknown;
}

export type ModuleLoader = (specifier: string) => Promise<unknown>;

const importModule: ModuleLoader = (specifier) => import(specifier);

export async function registerPlugins<Deps>(app: PluginHost<Deps>, deps: Deps, load: ModuleLoader = importModule): Promise<void> {
  for (const specifier of ROUTE_MODULES) {
    const mod = (await load(specifier)) as RoutesModule<unknown, Deps>;
    if (typeof mod.default !== "function") throw new Error(`${specifier} must default-export a routes plugin`);
    await app.register(mod.default, deps);
  }
}
