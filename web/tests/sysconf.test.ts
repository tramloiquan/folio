//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import { conf, logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/sysconf.test.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A key holding one of these words is a secret, and its value is masked. */
const SECRET_MARK_LIST = ["KEY", "SECRET", "PASSWORD", "TOKEN"];

//////////////////////////////////////////////////////////////////////
// SYSCONF TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Loads the public build settings and logs each one, with secrets masked
 *
 * @example
 * Input: pnpm exec vitest run tests/sysconf.test.ts
 * Output: config_loaded { item_count: 1 }, then config_item { key: "glb_mode", value: "test" }
 */
test("log all config", () => {
  const entryList = Object.entries(conf);
  logger.info("config_loaded", { item_count: entryList.length });
  for (const [key, value] of entryList) {
    const isSecret = SECRET_MARK_LIST.some((mark) => key.includes(mark));
    const shown = isSecret ? `${value.slice(0, 4)}***` : value;
    logger.info("config_item", { key, value: shown });
  }
  expect(
    entryList.length,
    "conf should hold at least glb_mode",
  ).toBeGreaterThan(0);
});
