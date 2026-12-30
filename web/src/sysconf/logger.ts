//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Fields added to one log line, each a name and a value. */
type LogFields = Readonly<Record<string, unknown>>;

/** The three levels the project logs at; there is no debug level. */
type LogLevel = "info" | "warn" | "error";

/** A logger that writes one structured line per event. */
export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  bind(fields: LogFields): Logger;
}

//////////////////////////////////////////////////////////////////////
// LOGGER
//////////////////////////////////////////////////////////////////////

/**
 * - Builds a logger that adds the bound fields to every line it writes
 * - `bind` returns a second logger that carries more fields, such as `src`
 *
 * @param bound - fields every line of this logger carries
 * @returns a logger with one method per level, plus `bind`
 * @example
 * Input: makeLogger({ src: "src/orders/useOrders.ts" }).info("orders_loaded", { count: 2 })
 * Output: console line: orders_loaded { ts: "2026-12-01T09:30:00.000Z", level: "info", src: "src/orders/useOrders.ts", count: 2 }
 */
function makeLogger(bound: LogFields): Logger {
  const write =
    (level: LogLevel) =>
    (event: string, fields: LogFields = {}): void => {
      // eslint-disable-next-line no-console -- the logger is the one writer to the console
      console[level](event, {
        ts: new Date().toISOString(),
        level,
        ...bound,
        ...fields,
      });
    };
  return {
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
    bind: (fields) => makeLogger({ ...bound, ...fields }),
  };
}

/** The root logger; every file binds its own `src` onto it. */
export const logger: Logger = makeLogger({});
