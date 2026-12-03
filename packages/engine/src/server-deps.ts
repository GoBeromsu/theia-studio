// What apps/server hands every routes module registered by plugins.ts (C13). The engine routes use engine and
// events; publishing and insight routes get the same object (proposed in contracts/changes/003).
import type { PublishingPortFactory, ServerDeps as ContractServerDeps } from "@studio/contracts";
import type { Db } from "./db.ts";
import type { Engine } from "./engine.ts";
import type { EventHub } from "./events.ts";

/** In-process insight -> engine notification (C8 handoff table: insight.diagnosis_ready, not an SSE event). */
export interface DiagnosisBus {
  diagnosisReady(findingIds: string[]): void;
}

export type ServerDeps = ContractServerDeps<Db, Engine, EventHub, PublishingPortFactory, unknown, unknown, DiagnosisBus>;
