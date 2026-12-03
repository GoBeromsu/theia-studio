import { expect, it } from "vitest";
import { createWorkerAdapters } from "../src/index.ts";

it("constructs independent fake adapters through the package entry point", () => {
  const adapters = createWorkerAdapters({ dataRoot: "/data/studio" });
  expect(adapters.map((a) => a.id)).toEqual(["fake", "api-fake-verifier"]);
  expect(createWorkerAdapters({ dataRoot: "/data/studio" })[0]).not.toBe(adapters[0]);
});
