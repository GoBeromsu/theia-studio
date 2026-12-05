// Loaded only in the settings spec's isolated API child. Advertise two local models without
// binding or contacting either model server. The production settings routes and guards stay intact.
import { mock } from 'node:test';

const transport = new URL('../../server/src/theia-agent/native-provider.ts', import.meta.url);
const rows = [
  ['lmstudio-local', 'LM Studio', 'fixture/local-editor'],
  ['ollama-local', 'Ollama', 'fixture-caption:small'],
].map(([id, label, model]) => ({ id, label, available: true, detail: 'Editor E2E inventory',
  defaultModel: model, listedModels: [{ id: model, images: false, efforts: [] }] }));

mock.module(transport, { namedExports: {
  ...await import(transport.href),
  nativeProviders: async only => ({ providers: rows.filter(r => !only || r.id === only), recommended: rows[0].id }),
  probeNativeProvider: async id => rows.find(r => r.id === id) ?? null,
  nativeProviderCheckedAt: () => ({}),
  runNativeProvider: async () => { throw new Error('Settings must not run a model'); },
} });
