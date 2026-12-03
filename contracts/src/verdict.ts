// C10 rule that the verify-verdict/1 schema cannot carry once it is OpenAI strict-mode compatible (change 001).
import type { CheckRow, VerifyVerdict } from "../gen/ts/index.ts";

/** A failed row of severity blocker or major blocks a pass. */
export const isBlockingFailure = (row: CheckRow): boolean => !row.pass && (row.severity === "blocker" || row.severity === "major");

/** The only verdict the rows allow: fail when any failed row is blocker or major, pass otherwise. */
export const verdictForRows = (rows: readonly CheckRow[]): VerifyVerdict["verdict"] => (rows.some(isBlockingFailure) ? "fail" : "pass");

/** True when the worker's verdict agrees with its rows. The engine treats false as a failed verification. */
export const verdictMatchesRows = (v: Pick<VerifyVerdict, "verdict" | "rows">): boolean => v.verdict === verdictForRows(v.rows);
