// Adapter for the pinned, maintained Pi SDK. Called only after sdk-worker has
// isolated the environment and imported that SDK and *its own* pi-ai. The
// runtime, provider and credential stores here never enter the Theia host.
export async function stockSessionOptions({ sdk, ai, root, model, bridge }) {
  const modelRuntime = await sdk.ModelRuntime.create({
    credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
    modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(ai.createProvider({
    id: model.provider, models: [model],
    // Native provider admission needs an auth resolver, not an API key. It
    // returns no credentials and both stream methods use the same local IPC.
    auth: { apiKey: { name: 'Theia host callback', resolve: async () => ({ auth: {} }) } },
    api: { stream: bridge, streamSimple: bridge },
  }));
  return { modelRuntime, model: modelRuntime.getModel(model.provider, model.id),
    sessionManager: sdk.SessionManager.inMemory(root) };
}
