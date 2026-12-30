//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { createLaterPart } from "./later_part";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The Connect screen, whose code loads when it first shows. */
export const LaterConnectScreen = createLaterPart(() =>
  import("../connect").then((module) => module.ConnectScreen),
);

/** The panel that logs in again, from the same code as the Connect screen. */
export const LaterReconnectPanel = createLaterPart(() =>
  import("../connect").then((module) => module.ReconnectPanel),
);
