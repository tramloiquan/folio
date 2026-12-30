import js from "@eslint/js";
import prettier from "eslint-config-prettier/flat";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import { defineConfig, globalIgnores } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

// Only web/src/bridge_client calls the core; every other file goes through it
const CORE_MESSAGE =
  "Only web/src/bridge_client may call the core; import from ../bridge_client.";
const CORE_NAME = "/^__(TAURI|FOLIO)/";
const CORE_ADDRESS = "/^ipc:|ipc\\.localhost/";
const coreSyntaxList = [
  "ImportExpression[source.value=/^@tauri-apps\\u002F/]",
  "ImportExpression[source.value=/bridge_client\\u002F(?!index$)/]",
  "ImportExpression:not([source.type='Literal'])",
  `Identifier[name=${CORE_NAME}]`,
  `Literal[value=${CORE_NAME}]`,
  `TemplateElement[value.raw=${CORE_NAME}]`,
  `Literal[value=${CORE_ADDRESS}]`,
  `TemplateElement[value.raw=${CORE_ADDRESS}]`,
].map((selector) => ({ selector, message: CORE_MESSAGE }));

export default defineConfig([
  globalIgnores([
    "dist",
    "playwright-report",
    "test-results",
    "src/bridge_client/contract.ts",
  ]),
  {
    files: ["**/*.{ts,tsx}"],
    extends: [
      js.configs.recommended,
      tseslint.configs.strictTypeChecked,
      tseslint.configs.stylisticTypeChecked,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "no-console": "error",
      "@typescript-eslint/explicit-module-boundary-types": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/switch-exhaustiveness-check": "error",
    },
  },
  {
    files: ["{src,tests}/**/*.{ts,tsx,js,jsx,mjs}"],
    ignores: ["src/bridge_client/**", "tests/bridge_client*"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^@tauri-apps/|bridge_client/(?!index$)",
              message: CORE_MESSAGE,
            },
          ],
        },
      ],
      "no-restricted-syntax": ["error", ...coreSyntaxList],
    },
  },
  prettier,
]);
