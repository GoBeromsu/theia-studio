/** Optional first-party account connections for the person at this Mac. This module is not imported by the
 * agent runtime or by a model adapter. Building the server does not open a browser or inspect accounts. */
import { createChatGptAccount } from './chatgpt-account.ts';
import { createChatGptAccountStore } from './provider-account-vault.ts';
import { createClaudeConsoleAccount } from './claude-console-account.ts';
import { readPlanModelNames } from './plan-model-catalog.ts';
import type { ProviderAccountDriver } from './provider-accounts.ts';

export type LocalAccountDriver = ProviderAccountDriver & { models?: (signal: AbortSignal) => Promise<string[]> };

export function createLocalAccountDriver(): LocalAccountDriver {
  const store = createChatGptAccountStore();
  const openai = createChatGptAccount({ store });
  const claude = createClaudeConsoleAccount();
  const providers = { openai, claude } as const;
  return {
    check: (id, signal) => id === 'openai' ? openai.checkRegistration(signal) : claude.check(signal),
    login: (id, signal) => providers[id].login(signal),
    disconnect: (id, signal) => id === 'openai' ? openai.disconnect(signal) : claude.logout(signal),
    describe: (id, signal) => id === 'openai' ? openai.describe(signal) : claude.describe(signal),
    models: (signal) => readPlanModelNames(store, signal),
  };
}
