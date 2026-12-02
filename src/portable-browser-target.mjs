import { createArtifactBrowserTarget } from './portable-artifact-browser-target.mjs';

/** Actual browser WebAssembly execution with the bundled VM and compiler. */
export async function createPortableBrowserTarget({ playwrightModule, browserPath, compilerArtifactPath } = {}) {
  return createArtifactBrowserTarget({ playwrightModule, browserPath, compilerArtifactPath });
}
