//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useEffect, useState } from "react";

import { CoreError, CoreManager } from "../bridge_client";
import { logger as rootLogger } from "../sysconf";

const logger = rootLogger.bind({ src: "src/connect/useHostList.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

//////////////////////////////////////////////////////////////////////
// USE HOST LIST HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Asks the core once for the hosts of the operator's SSH settings
 * - Gives an empty list while it waits and when the settings cannot be read,
 *   since the operator can still type an address
 *
 * @returns the hosts in the order they stand in the settings
 * @example
 * Input: an SSH config with the hosts web-01 and db-01
 * Output: ["web-01", "db-01"]
 */
export function useHostList(): readonly string[] {
  const [hosts, setHosts] = useState<readonly string[]>([]);

  useEffect(() => {
    let isCurrent = true;

    /**
     * - Asks the core, and keeps the list unless the screen has gone
     *
     * @example
     * Input: a core that lists two hosts
     * Output: the state holds both
     */
    async function uhlLoad(): Promise<void> {
      try {
        const { answer } = await coreManager.request("list_hosts", null);
        if (isCurrent) {
          setHosts(answer);
        }
      } catch (error) {
        logger.warn("host_list_failed", {
          kind: error instanceof CoreError ? error.failure.kind : "unknown",
        });
      }
    }

    void uhlLoad();
    return () => {
      isCurrent = false;
    };
  }, []);

  return hosts;
}
