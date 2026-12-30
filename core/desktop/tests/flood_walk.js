// flood_walk.js — runs in the window page, opens a terminal, and lets the shell print 50 MB
// - The script takes the secret before web/app loads, and makes every call itself, as a terminal view would
// - It confirms the output it has read, counts every letter, and watches that the page stays free
// - What it saw goes into report.json of the open folder, through the core
(() => {
  "use strict";
  const LETTER_COUNT = 50000000;
  // A terminal view confirms what it has drawn, a few messages at a time
  const CONFIRM_EVERY = 8;
  const TIMER_MS = 20;
  const secret = window.__FOLIO_SECRET__;
  delete window.__FOLIO_SECRET__;

  const run = async () => {
    const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
    const call = async (name, args = null, payload = "", headers = {}) => {
      const head = new TextEncoder().encode(JSON.stringify(args));
      const body = new TextEncoder().encode(payload);
      const packet = new Uint8Array(4 + head.length + body.length);
      new DataView(packet.buffer).setUint32(0, head.length, true);
      packet.set(head, 4);
      packet.set(body, 4 + head.length);
      const answer = new Uint8Array(
        await invoke(name, packet, {
          headers: { "Folio-Secret": secret, ...headers },
        }),
      );
      const length = new DataView(answer.buffer).getUint32(0, true);
      return JSON.parse(
        new TextDecoder().decode(answer.subarray(4, 4 + length)),
      );
    };

    const start = await call("load_window");
    const { path } = start.recent_folder_list[0];
    const { folder_number } = await call("open_recent_folder", { path });
    await call("restore_edits", { folder_number });
    const reportFile = await call("open_file", {
      folder_number,
      path: "report.json",
    });

    const report = { letter_count: 0, message_count: 0, call_count: 0 };
    let terminal_number = null;
    let unconfirmed = 0;
    let nextIndex = 0;
    let isInOrder = true;
    let finish;
    const ended = new Promise((resolve) => {
      finish = resolve;
    });
    const channel = transformCallback(({ message, index }) => {
      if (message === undefined) {
        return;
      }
      isInOrder = isInOrder && index === nextIndex;
      nextIndex += 1;
      if (message.kind === "started") {
        terminal_number = message.terminal_number;
      } else if (message.kind === "output") {
        const text = atob(message.data);
        for (let place = 0; place < text.length; place += 1) {
          if (text.charCodeAt(place) === 90) {
            report.letter_count += 1;
          }
        }
        report.message_count += 1;
        unconfirmed += 1;
        if (unconfirmed === CONFIRM_EVERY) {
          const message_count = unconfirmed;
          unconfirmed = 0;
          void call("confirm_terminal_output", {
            terminal_number,
            message_count,
          });
        }
      } else {
        finish(message);
      }
    });
    await call(
      "open_terminal",
      { folder_number, row_count: 24, column_count: 80 },
      "",
      { "Folio-Channel": `__CHANNEL__:${channel}` },
    );

    // How long the page could not run a timer, which is how long a key press would have waited
    let lastTick = performance.now();
    let longestPause = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      longestPause = Math.max(longestPause, now - lastTick);
      lastTick = now;
    }, TIMER_MS);
    let isOver = false;
    let longestCall = 0;
    const probe = async () => {
      while (!isOver) {
        const sent = performance.now();
        await call("check_file", { folder_number, path: "note.md" });
        longestCall = Math.max(longestCall, performance.now() - sent);
        report.call_count += 1;
        await new Promise((resolve) => setTimeout(resolve, TIMER_MS));
      }
    };
    await call("open_file", { folder_number, path: "note.md" });

    const began = performance.now();
    const keys = `head -c ${LETTER_COUNT} /dev/zero | tr '\\0' '\\132'; exit\r`;
    await call("send_terminal_keys", { terminal_number }, keys);
    const probed = probe();
    report.end = await ended;
    report.duration_ms = Math.round(performance.now() - began);
    isOver = true;
    clearInterval(timer);
    await probed;
    report.longest_pause_ms = Math.round(longestPause);
    report.longest_call_ms = Math.round(longestCall);
    report.is_in_order = isInOrder;
    await call(
      "save_file",
      {
        folder_number,
        path: "report.json",
        load_number: reportFile.load_number,
        edit_number: 1,
      },
      JSON.stringify(report),
    );
  };

  if (window === window.top) {
    window.addEventListener("load", () => {
      void run();
    });
  }
})();
