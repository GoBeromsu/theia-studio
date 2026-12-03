// C13 frozen extension points. apps/server/src/plugins.ts loads one routes module per owning package
// (packages/{engine,publishing,insight}/routes); each module default-exports a RoutesPlugin. New routes are added
// inside those packages, never by editing plugins.ts.

/** A Fastify-compatible async plugin: (instance, options) => Promise<void>. */
export type RoutesPlugin<App = unknown, Deps = unknown> = (app: App, deps: Deps) => Promise<void>;

/** Shape of `@studio/{engine,publishing,insight}/routes`. */
export interface RoutesModule<App = unknown, Deps = unknown> {
  default: RoutesPlugin<App, Deps>;
}

/** The routes module specifiers registered by apps/server/src/plugins.ts, in registration order. */
export const ROUTE_MODULES = ["@studio/engine/routes", "@studio/publishing/routes", "@studio/insight/routes"] as const;
export type RouteModuleSpecifier = (typeof ROUTE_MODULES)[number];

/**
 * Changes 003 and 006: the deps object apps/server hands every routes module (and the engine/insight wiring).
 * `port` is the C8 PublishingPort factory, `publishing` the WS5a service the publishing routes use, `insight`
 * the WS7a service, `diagnosis` the engine's insight.diagnosis_ready sink. The concrete types live in the packages;
 * this names the keys so no module invents its own.
 */
export interface ServerDeps<Db = unknown, Engine = unknown, Events = unknown, Port = unknown, Publishing = unknown, Insight = unknown, Diagnosis = unknown> {
  db: Db;
  engine: Engine;
  events: Events;
  port: Port;
  publishing: Publishing;
  insight: Insight;
  diagnosis: Diagnosis;
}
