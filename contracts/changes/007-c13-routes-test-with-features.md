# 007 c13-routes-test-with-features

- Requested by: WS6a
- Contract(s): C13 `apps/web/src/routes.tsx`, its test `contracts/tests/extension-points.test.ts`
- Affected workstreams: W0a, WS6a, WS6b
- Provisional contract settled: none

## Reason

`contracts/tests/extension-points.test.ts` has the case "finds no features yet (WS6a/WS6b add them)", which asserts `featureRoutes` equals `[]`. WS6a adds the eight wave-1 screens as `apps/web/features/{board,order,draft,approval,confirm,blockers,settings,insight}/index.tsx`, exactly as C13 asks, and from then on the case fails. Root `pnpm test` (the IC0 command) fails on the WS6a branch with:

```
FAIL  contracts/tests/extension-points.test.ts > C13 apps/web/src/routes.tsx > finds no features yet (WS6a/WS6b add them)
AssertionError: expected [ { name: 'approval', …(2) }, …(7) ] to deeply equal []
Tests  1 failed | 181 passed (182)
```

WS6a may not edit `contracts/tests/`, so this needs W0a.

## Proposed change

Replace the "finds no features yet" case with one that holds whatever features exist:

- every `featureRoutes` entry has `path === "/" + name + "/*"`;
- the names are sorted and unique;
- every name is a folder under `apps/web/features/` that has an `index.tsx`, and every such folder is in `featureRoutes`.

`routes.tsx` itself does not change.

## Compatibility

No workstream code changes. WS6b's feature folders are covered by the same case when they land.

## Status

Accepted. Applied in `5254155`. Notified: WS6a.
