//////////////////////////////////////////////////////////////////////
// VITEST IMPORT SHIM
//////////////////////////////////////////////////////////////////////

/**
 * - Vitest's browser mode routes every dynamic `import()` it serves through
 *   `__vitest_browser_runner__.wrapDynamicImport`, which exists only in its
 *   own test page; a frame page that Vitest serves needs the same name, as
 *   Vitest itself gives a worker
 * - `tests/fixtures/markdown_frame_fixture.html` loads this module before the
 *   frame, and is otherwise the real `markdown_frame.html`; the page and the
 *   worker of the PDF frame load it through their own shims
 * - An address that is only known when the code runs comes as the second value
 */
const runnerGlobal = globalThis as typeof globalThis & {
  __vitest_browser_runner__?: {
    wrapDynamicImport: (
      load: (address?: string) => Promise<unknown>,
      address?: string,
    ) => Promise<unknown>;
  };
};

runnerGlobal.__vitest_browser_runner__ ??= {
  wrapDynamicImport: (load, address) => load(address),
};

export {};
