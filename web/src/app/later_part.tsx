//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ComponentType, type ReactNode, useEffect, useState } from "react";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What came of a load: the component, or the reason why there is none. */
type LaterPartResult<P> =
  | { readonly status: "loaded"; readonly part: ComponentType<P> }
  | { readonly status: "failed"; readonly error: unknown };

//////////////////////////////////////////////////////////////////////
// CREATE LATER PART FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes a component whose code loads when it first shows; it draws nothing
 *   until then
 * - Stands in for `lazy` and `Suspense` of React, which hold a part back for
 *   300 ms once their empty stand-in was drawn, even when its code is there
 * - A load that fails ends in the root error boundary, which names the broken
 *   screen
 *
 * @param load - loads the code, and gives the component
 * @returns the component, which takes the same props
 * @example
 * Input: createLaterPart(() => import("../connect").then((module) => module.ConnectScreen))
 * Output: a component that draws the Connect screen as soon as its code is there
 */
export function createLaterPart<P extends object>(
  load: () => Promise<ComponentType<P>>,
): ComponentType<P> {
  let known: ComponentType<P> | null = null;

  function LaterPart(props: P): ReactNode {
    const [result, setResult] = useState<LaterPartResult<P> | null>(() =>
      known === null ? null : { status: "loaded", part: known },
    );
    const isWaiting = result === null;

    useEffect(() => {
      let isGone = false;
      if (isWaiting) {
        load().then(
          (part) => {
            known = part;
            if (!isGone) {
              setResult({ status: "loaded", part });
            }
          },
          (error: unknown) => {
            if (!isGone) {
              setResult({ status: "failed", error });
            }
          },
        );
      }
      return () => {
        isGone = true;
      };
    }, [isWaiting]);

    if (result?.status === "failed") {
      throw result.error;
    }
    const Part = result?.part;
    return Part === undefined ? null : <Part {...props} />;
  }

  return LaterPart;
}
