/** Inference port, not an agent. No CLI, credentials, provider discovery, or editing tools are loaded from this contract. */
export interface ModelRequest {
  provider: string; prompt: string; images: string[]; schema: Record<string, unknown>;
  cwd: string; signal: AbortSignal; model?: string; effort?: string; maxOutputTokens?: number;
}
export interface ModelReply { plan: unknown; engine: string }
export type ModelTransport = (request: ModelRequest) => Promise<ModelReply>;

/** Shared by settings, command planning and transport. Does not touch any files, environment or network. */
const cloud = /(?:^|[-.:/ _])cloud(?:$|[-.:/ _])/i;
export function isNativeModelId(id: string, model: unknown): model is string {
  if ((id !== 'lmstudio-local' && id !== 'ollama-local') || typeof model !== 'string' || !model || model.length > 80 || model !== model.trim() || !/^[a-z\d][a-z\d._-]*(?:\/[a-z\d][a-z\d._-]*)*(?::[a-z\d][a-z\d._-]*)?(?:@[a-z\d][a-z\d._-]*)?$/i.test(model)) return false;
  // Ollama registry hostnames and cloud tags are not local model selections. No 'pull', 'show' or cloud API route exists here.
  return id !== 'ollama-local' || (!model.includes('@') && !cloud.test(model) && !(model.includes('/') && /[.:]|^localhost$/i.test(model.split('/')[0]!)));
}
