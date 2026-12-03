/// <reference types="vite/client" />
// C13 frozen extension point (W0a). Lazy-loads every apps/web/features/<name>/index.tsx (default export = the
// screen component) and mounts it at /<name>/*; the feature handles its own sub-routes. New screens are added by
// creating a feature folder, never by editing this file (plan 4.3 C13, 4.4).
import { lazy, type ComponentType, type LazyExoticComponent } from "react";

export interface FeatureRoute {
  /** Feature folder name, e.g. board, approval, captions-picker. */
  name: string;
  /** Mount path: /<name>/* */
  path: string;
  Component: LazyExoticComponent<ComponentType>;
}

const featureModules = import.meta.glob<{ default: ComponentType }>("../features/*/index.tsx");

export function toFeatureRoutes(modules: Record<string, () => Promise<{ default: ComponentType }>>): FeatureRoute[] {
  return Object.entries(modules)
    .map(([file, load]) => {
      const name = /\/features\/([^/]+)\/index\.tsx$/.exec(file)?.[1];
      if (!name) throw new Error(`unexpected feature module path ${file}`);
      return { name, path: `/${name}/*`, Component: lazy(load) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export const featureRoutes: FeatureRoute[] = toFeatureRoutes(featureModules);
