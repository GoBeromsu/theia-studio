export type TheiaRuntime = 'senpi' | 'pi';
export function getTheiaRuntime(): TheiaRuntime;
export type TheiaToolArgs = Record<string, unknown>;
export interface TheiaTool {
  name: string;
  description: string;
  parameters: Readonly<Record<string, unknown>>;
  execute(args: TheiaToolArgs): unknown | Promise<unknown>;
  terminal?: boolean;
}
export type TheiaDecision = { type: 'tool'; name: string; args: TheiaToolArgs } | { type: 'finish'; text: string };
export interface TheiaHistoryEntry { name: string; args: TheiaToolArgs; result: unknown }
export interface TheiaDecisionContext {
  /** One-based; remaining includes this decision. */
  turn: number;
  remaining: number;
  history: TheiaHistoryEntry[];
  signal: AbortSignal;
}
export type TheiaRuntimeEvent =
  | { type: 'model.turn'; turn: number }
  | { type: 'tool.start'; name: string; turn: number }
  | { type: 'tool.end'; name: string; turn: number; ok: boolean };
export interface TheiaSessionOptions {
  /** Explicit, trusted engine selection. Omitted means Senpi. */
  runtime?: TheiaRuntime;
  instruction: string;
  tools: readonly TheiaTool[];
  decide(context: TheiaDecisionContext): Promise<TheiaDecision>;
  signal?: AbortSignal;
  maxModelTurns: number;
  onEvent?(event: TheiaRuntimeEvent): void | Promise<void>;
  /** Trusted local absolute entry for the pinned SDK. Defaults to dependency resolution. */
  sdkEntry?: string;
}
export interface TheiaSessionResult { runtime: TheiaRuntime; version: string; toolCalls: string[]; modelTurns: number; text: string }
export function runTheiaSession(options: TheiaSessionOptions): Promise<TheiaSessionResult>;
