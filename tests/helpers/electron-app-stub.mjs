// Loader hook: the parts of 'electron' that model-downloader.ts and paths.ts touch, for running them in Node.
const stub = "export const app = { isPackaged: false, getPath: () => '/nonexistent' };";

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'electron') {
    return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
