import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { playwright } from "@vitest/browser-playwright";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

/** The picture decoders of PDF.js in plain JavaScript, which its worker loads by these exact names */
const PDF_DECODER_LIST = [
  "jbig2_nowasm_fallback.js",
  "openjpeg_nowasm_fallback.js",
];

/** Puts the decoders into the build at /assets/pdfjs/; the development server gives them from node_modules */
const pdfDecoders: Plugin = {
  name: "folio-pdf-decoders",
  apply: "build",
  generateBundle() {
    for (const name of PDF_DECODER_LIST) {
      const file = new URL(
        `node_modules/pdfjs-dist/wasm/${name}`,
        import.meta.url,
      );
      this.emitFile({
        type: "asset",
        fileName: `assets/pdfjs/${name}`,
        source: readFileSync(file),
      });
    }
  },
};

export default defineConfig({
  plugins: [react(), pdfDecoders],
  // The character maps and typefaces of PDF.js, which src/pdf_frame/pdfjs_data.ts takes into scripts
  assetsInclude: ["**/*.bcmap", "**/*.pfb"],
  build: {
    // A typeface inside a style or script is a data: address, which the content policy of both pages blocks
    assetsInlineLimit: (path) => (/\.woff2?$/.test(path) ? false : undefined),
    // The window page, and the pages of the four viewer frames that core/desktop serves
    rolldownOptions: {
      input: {
        main: fileURLToPath(new URL("index.html", import.meta.url)),
        markdown_frame: fileURLToPath(
          new URL("markdown_frame.html", import.meta.url),
        ),
        pdf_frame: fileURLToPath(new URL("pdf_frame.html", import.meta.url)),
        notebook_frame: fileURLToPath(
          new URL("notebook_frame.html", import.meta.url),
        ),
        contents_frame: fileURLToPath(
          new URL("contents_frame.html", import.meta.url),
        ),
      },
    },
  },
  // Prepared before the first test, since a package found during a run reloads the page and stops it
  optimizeDeps: {
    include: [
      "dompurify",
      "highlight.js/lib/core",
      "highlight.js/lib/languages/graphql",
      "katex",
      "markdown-it",
      "mermaid",
      "pdfjs-dist/legacy/build/pdf.mjs",
      "pdfjs-dist/legacy/build/pdf.worker.min.mjs",
    ],
  },
  test: {
    fileParallelism: false,
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          include: ["tests/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        extends: true,
        test: {
          name: "browser",
          include: ["tests/**/*.test.tsx"],
          browser: {
            enabled: true,
            headless: true,
            // Headless Chromium refuses the clipboard without these, and its own is not the system's
            provider: playwright({
              contextOptions: {
                permissions: ["clipboard-read", "clipboard-write"],
              },
            }),
            instances: [{ browser: "chromium" }],
          },
        },
      },
      {
        extends: true,
        test: {
          // The window of Folio is a WebKit view, whose focus and cursor differ from Chromium's
          name: "webkit",
          include: [
            "tests/editor_caret_guard_ui.test.tsx",
            "tests/notebook_tab_keys_ui.test.tsx",
          ],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: "webkit" }],
          },
        },
      },
    ],
  },
});
