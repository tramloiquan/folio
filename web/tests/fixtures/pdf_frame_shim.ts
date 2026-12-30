//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import "./vitest_import_shim";

//////////////////////////////////////////////////////////////////////
// PDF FRAME SHIM
//////////////////////////////////////////////////////////////////////

/**
 * - The worker of PDF.js loads its picture decoders with `import()`, so it
 *   needs Vitest's import wrapper as the page does
 * - Every worker of the frame starts from `pdf_worker_shim.ts`, which gives it
 *   the wrapper and is otherwise the real worker
 */
window.Worker = class extends Worker {
  constructor(_address: string | URL, options?: WorkerOptions) {
    super("/tests/fixtures/pdf_worker_shim.ts", options);
  }
};
