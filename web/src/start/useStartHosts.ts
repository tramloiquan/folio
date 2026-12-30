//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useEffect, useState } from "react";

import { CoreError, CoreManager } from "../bridge_client";
import { logger as rootLogger } from "../sysconf";

const logger = rootLogger.bind({ src: "src/start/useStartHosts.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

//////////////////////////////////////////////////////////////////////
// USE START HOSTS HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Asks the core once for the hosts of the operator's SSH settings, when the
 *   screen has no recent folder to show
 * - Gives an empty list when the settings cannot be read, since the Connect
 *   screen still takes a typed address
 *
 * @param isWanted - whether the hosts are needed
 * @returns the hosts in the order they stand in the settings, or null while they are not known
 * @example
 * Input: useStartHosts(true) with an SSH config of the hosts web-01 and db-01
 * Output: null, then ["web-01", "db-01"]
 */
export function useStartHosts(isWanted: boolean): readonly string[] | null {
  const [hosts, setHosts] = useState<readonly string[] | null>(null);

  useEffect(() => {
    let isCurrent = true;

    /**
     * - Asks the core, and keeps the list unless the screen has gone
     *
     * @example
     * Input: a core that lists two hosts
     * Output: the state holds both
     */
    async function ushLoad(): Promise<void> {
      try {
        const { answer } = await coreManager.request("list_hosts", null);
        if (isCurrent) {
          setHosts(answer);
        }
      } catch (error) {
        logger.warn("host_list_failed", {
          kind: error instanceof CoreError ? error.failure.kind : "unknown",
        });
        if (isCurrent) {
          setHosts([]);
        }
      }
    }

    if (isWanted) {
      void ushLoad();
    }
    return () => {
      isCurrent = false;
    };
  }, [isWanted]);

  return hosts;
}
