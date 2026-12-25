// Loader hook: replaces electron-store with an in-memory store so electron/settings.ts runs outside Electron.
// The stored object and every write are exposed on globalThis for the test to inspect.
const stub = `
export default class Store {
  constructor(options) { this.defaults = options.defaults; }
  get store() { return { ...this.defaults, ...structuredClone(globalThis.__storedSettings ?? {}) }; }
  set(partial) {
    globalThis.__settingsWrites.push(partial);
    globalThis.__storedSettings = { ...globalThis.__storedSettings, ...partial };
  }
}
`;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'electron-store') {
    return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
