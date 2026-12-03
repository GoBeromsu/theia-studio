// Predicted re-run set of a re-order or selection change (4.5 rule 3) over cards.json, as the engine applies it:
// the C11 reference computation plus the 409 for cards that do not accept re-orders (C7).
import { rerunSet, type CardName, type SelectionSlotPattern } from "@studio/contracts";
import { HttpError } from "./errors.ts";
import { spec } from "./manifest.ts";

export interface RerunPrediction {
  cards: CardName[];
  needsDeleteReupload: boolean;
}

export function predictRerun(trigger: { kind: "reorder"; card: CardName } | { kind: "selection"; slot: SelectionSlotPattern }): RerunPrediction {
  if (trigger.kind === "reorder" && !spec(trigger.card).accepts_reorder) {
    throw new HttpError(409, "reorder_not_accepted", `${trigger.card} does not accept re-orders (4.5 rule 3)`);
  }
  const r = rerunSet(trigger);
  return { cards: r.cards, needsDeleteReupload: r.needsDeleteReupload };
}
