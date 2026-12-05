import type { MediaTools } from "@studio/contracts";
import type { Steering } from "../src/runtime.ts";
import { sha256File } from "./source.ts";

// C9's canned probe describes synthetic media, not the file IC3 just ordered. Keep its
// synthetic stream facts, but measure the stored blob so preflight still detects tampering.
function probeStoredBlob(tools: MediaTools): MediaTools {
  return { async run(name, input, opts) {
    const result = await tools.run(name, input, opts);
    if (input.schema !== "tool.probe.in/1" || result.exitCode === 1) return result;
    return { ...result, output: { ...result.output, sha256: sha256File(input.source) } };
  } };
}

export const fixtureMediaSteering: Steering = {
  wrapCard: (name, card) => name !== "preflight" ? card : {
    ...card, run: (ctx) => card.run({ ...ctx, tools: probeStoredBlob(ctx.tools) }),
  },
};
