//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { blockSystemMenu } from "../frame_link";
import { logger as rootLogger } from "../sysconf";

import { App } from "./App";
import "./global.css";
import "./idle_time";
import { RootErrorBoundary } from "./RootErrorBoundary";
import "./typefaces.css";
import { WindowSession } from "./window_session";

const logger = rootLogger.bind({ src: "src/app/main.tsx" });

//////////////////////////////////////////////////////////////////////
// ENTRYPOINT
//////////////////////////////////////////////////////////////////////

const container = document.getElementById("root");
if (container === null) {
  throw new Error("index.html holds no element with the id root");
}

// Only the file tree and the tabs open a menu at a right-click, and they draw their own
blockSystemMenu(window);

// Outside React, so a broken screen keeps the news of the window and its edits
const session = new WindowSession();
void session.start();

createRoot(container, {
  onUncaughtError: (error) => {
    logger.error("render_error_uncaught", { error });
  },
  onCaughtError: (error) => {
    logger.error("render_error_caught", { error });
  },
}).render(
  <StrictMode>
    <RootErrorBoundary session={session}>
      <App session={session} />
    </RootErrorBoundary>
  </StrictMode>,
);
