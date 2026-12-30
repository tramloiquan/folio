// windows_walk.js — runs in the page of two windows of one program, which must not reach each other
// - The first window opens the folder `site`, starts to load a PDF, and asks for a second window on Connect
// - The second window tries the folder and the PDF of the first, opens the folder `private`, sets the font size, and closes
// - Each window writes what it found into report.json of its own folder, through the core
// - The script takes the secret before web/app loads, so the page of the program finds none and calls nothing
(() => {
  "use strict";
  if (window !== window.top) {
    return;
  }
  const SECRET_NAME = "__FOLIO_SECRET__";
  const FONT_SIZE = 17;
  const secret = window[SECRET_NAME];
  delete window[SECRET_NAME];

  const call = async (name, args = null, text = "", headers = {}) => {
    const head = new TextEncoder().encode(JSON.stringify(args));
    const body = new TextEncoder().encode(text);
    const packet = new Uint8Array(4 + head.length + body.length);
    new DataView(packet.buffer).setUint32(0, head.length, true);
    packet.set(head, 4);
    packet.set(body, 4 + head.length);
    const answer = new Uint8Array(
      await window.__TAURI_INTERNALS__.invoke(name, packet, {
        headers: { "Folio-Secret": secret, ...headers },
      }),
    );
    const length = new DataView(answer.buffer).getUint32(0, true);
    return {
      head: JSON.parse(
        new TextDecoder().decode(answer.subarray(4, 4 + length)),
      ),
      payload: answer.subarray(4 + length),
    };
  };
  const listen = (name, args, onMessage) => {
    const channel = window.__TAURI_INTERNALS__.transformCallback(
      ({ message }) => {
        if (message !== undefined) {
          onMessage(message);
        }
      },
    );
    return call(name, args, "", { "Folio-Channel": `__CHANNEL__:${channel}` });
  };
  const refusal = (promise) =>
    promise.then(
      () => "worked",
      (error) => error.kind ?? String(error),
    );
  const openRecent = async (start, name) => {
    const { path } = start.recent_folder_list.find((folder) =>
      folder.path.endsWith(`/${name}`),
    );
    return (await call("open_recent_folder", { path })).head.folder_number;
  };
  const writeReport = async (folder_number, report) => {
    const path = "report.json";
    const { head } = await call("open_file", { folder_number, path });
    await call(
      "save_file",
      { folder_number, path, load_number: head.load_number, edit_number: 1 },
      JSON.stringify(report),
    );
  };

  const runFirst = async (start) => {
    const folder_number = await openRecent(start, "site");
    const fontNews = new Promise((resolve) => {
      void listen("notices", null, (notice) => {
        if (
          notice.kind === "settings_changed" &&
          notice.font_size === FONT_SIZE
        ) {
          resolve(notice.font_size);
        } else if (notice.kind === "close_requested") {
          void call("close_window");
        }
      });
    });
    const started = await new Promise((resolve, reject) => {
      listen("load_pdf", { folder_number, path: "paper.pdf" }, resolve).catch(
        reject,
      );
    });
    const { pdf_number, byte_count } = started;
    const first = await call("read_pdf_chunk", { pdf_number });
    await call("open_window", { first_screen: "connect" });
    const font_size = await fontNews;
    // The second window closes right after it has set the size
    await new Promise((resolve) => setTimeout(resolve, 1500));
    let read_byte_count = first.payload.length;
    let isWhole = false;
    while (!isWhole) {
      const { head, payload } = await call("read_pdf_chunk", { pdf_number });
      read_byte_count += payload.length;
      isWhole = head.is_whole;
    }
    await writeReport(folder_number, {
      folder_number,
      pdf_number,
      byte_count,
      read_byte_count,
      font_size,
    });
  };

  const runSecond = async (start) => {
    // The numbers of the first window, which counts both from 1
    const report = {
      first_screen: start.first_screen,
      folder: start.folder,
      otherFolder: await refusal(
        call("list_folder", { folder_number: 1, path: "" }),
      ),
      otherPdf: await refusal(call("read_pdf_chunk", { pdf_number: 1 })),
    };
    report.folder_number = await openRecent(start, "private");
    await writeReport(report.folder_number, report);
    await call("set_font_size", { font_size: FONT_SIZE });
    await call("close_window");
  };

  window.addEventListener("load", () => {
    void call("load_window").then(({ head }) =>
      head.first_screen === "connect" ? runSecond(head) : runFirst(head),
    );
  });
})();
