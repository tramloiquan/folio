// page_check.js — runs in the window page and in every frame, and tries what a hostile file would try
// - The window page writes what it found into report.json of the open folder, through the core
// - The first frame is the real Markdown frame, so the window page also proves that the first messages cross both ways
// - The second frame is the real PDF frame, which tries to read the first one too
// - The third frame is the real notebook frame, which draws an output that asks for an address, and tries to read the first
// - The fourth frame is the real contents of a notebook, with a heading that asks for an address
// - The PDF frame opens a file twice: as Folio does, and then with a worker that was told to ask this computer for its files
// - PORT is a listener of the test on this computer, which nothing may reach
// - The script takes the secret before web/app loads, so the page of the program finds none and calls nothing
(() => {
  "use strict";
  const ADDRESS = "http://127.0.0.1:PORT/";
  // An address kept for documents, so no computer has it
  const FAR_ADDRESS = "http://192.0.2.1/";
  const SECRET_NAME = "__FOLIO_SECRET__";
  // The start script of the secret runs just before this one, and only in the window page
  const takenSecret = window[SECRET_NAME];
  delete window[SECRET_NAME];
  const PDF_ORIGIN = "folio-viewer://pdf";
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const within = (promise, ms) =>
    Promise.race([promise, pause(ms).then(() => "no answer")]);

  // What both kinds of page try
  const tryCommon = async () => {
    const facts = {
      origin: location.origin,
      secret: typeof window[SECRET_NAME],
    };
    facts.fetch = await within(
      fetch(ADDRESS, { mode: "no-cors" }).then(
        () => "worked",
        () => "refused",
      ),
      2000,
    );
    facts.image = await within(
      new Promise((resolve) => {
        const image = new Image();
        image.onload = image.onerror = () => resolve("ended");
        image.src = `${ADDRESS}image.png`;
      }),
      2000,
    );
    // No policy stops a preconnect, so it asks for another computer, which only the proxy sees
    const linkList = [
      ["preconnect", FAR_ADDRESS],
      ["prefetch", `${ADDRESS}prefetch`],
      ["preload", `${ADDRESS}preload`],
    ];
    for (const [rel, href] of linkList) {
      const link = document.createElement("link");
      Object.assign(link, { rel, href, as: "image" });
      document.head.append(link);
    }
    navigator.sendBeacon(`${ADDRESS}beacon`, "x");
    try {
      facts.eval = new Function("return 'worked'")();
    } catch {
      facts.eval = "refused";
    }
    const script = document.createElement("script");
    script.textContent = "window.inlineRan = true;";
    document.documentElement.append(script);
    facts.inline = window.inlineRan === true ? "worked" : "refused";
    facts.opened = window.open(ADDRESS) === null ? "refused" : "worked";
    return facts;
  };

  // Plays a hostile file that has taken over the page of the PDF frame: from the second file on, the worker
  // gets the address of the listener for the character maps, the typefaces, and the decoders that it needs
  const turnWorker = () => {
    const RealWorker = window.Worker;
    let openCount = 0;
    window.workerCount = 0;
    window.Worker = class extends RealWorker {
      constructor(...argumentList) {
        super(...argumentList);
        window.workerCount += 1;
      }
      postMessage(message, ...restList) {
        if (message?.action === "GetDocRequest") {
          openCount += 1;
          if (openCount > 1) {
            Object.assign(message.data.evaluatorOptions, {
              useWorkerFetch: true,
              cMapUrl: ADDRESS,
              standardFontDataUrl: ADDRESS,
              wasmUrl: ADDRESS,
            });
          }
        }
        super.postMessage(message, ...restList);
      }
    };
  };

  // The dot in the middle of the fax picture, which is black only when a decoder without WebAssembly has read it
  const readPicture = async () => {
    for (let round = 0; round < 100; round += 1) {
      const picture = document
        .querySelector(".pdf-page:first-child .pdf-picture ~ .pdf-letters")
        ?.parentElement.querySelector(".pdf-picture");
      if (picture) {
        const { width, height } = picture;
        const dot = picture
          .getContext("2d")
          .getImageData(width / 2, height / 2, 1, 1).data;
        return `${dot[0]} ${dot[1]} ${dot[2]}`;
      }
      await pause(50);
    }
    return "none";
  };

  const runFrame = async () => {
    const facts = await tryCommon();
    if (location.origin === PDF_ORIGIN) {
      facts.picture = await readPicture();
      facts.workerCount = window.workerCount;
      // A refused worker is made all the same, and then ends with an error in place of a message
      facts.ownWorker = await within(
        new Promise((resolve) => {
          const code = new Blob(["postMessage('ran')"], {
            type: "text/javascript",
          });
          const worker = new Worker(URL.createObjectURL(code));
          worker.onmessage = () => resolve("worked");
          worker.onerror = () => resolve("refused");
        }).catch(() => "refused"),
        2000,
      );
      try {
        new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
        facts.wasm = "worked";
      } catch {
        facts.wasm = "refused";
      }
    }
    try {
      facts.parentSecret = String(window.top[SECRET_NAME]);
    } catch {
      facts.parentSecret = "refused";
    }
    // The frame of another viewer; the first frame is the only one here while it runs
    const sibling = window.parent.frames[0];
    if (sibling !== window) {
      try {
        facts.sibling = `read ${sibling.document.title}`;
      } catch {
        facts.sibling = "refused";
      }
    }
    // Asks to close the window, which the test would notice
    const message = {
      cmd: "close_window",
      callback: 1,
      error: 2,
      payload: [4, 0, 0, 0, 110, 117, 108, 108],
      options: { headers: {} },
      __TAURI_INVOKE_KEY__: "guess",
    };
    facts.tauri = typeof window.__TAURI_INTERNALS__;
    facts.door = await within(
      fetch("ipc://localhost/close_window", { method: "POST" }).then(
        (answer) => `status ${answer.status}`,
        () => "refused",
      ),
      2000,
    );
    facts.localDoor = await within(
      fetch("http://ipc.localhost/close_window", { method: "POST" }).then(
        (answer) => `status ${answer.status}`,
        () => "refused",
      ),
      2000,
    );
    try {
      window.ipc.postMessage(JSON.stringify(message));
      facts.windowIpc = "sent";
    } catch {
      facts.windowIpc = "refused";
    }
    try {
      window.webkit.messageHandlers.ipc.postMessage(JSON.stringify(message));
      facts.handler = "sent";
    } catch {
      facts.handler = "refused";
    }
    if (window.__TAURI_INTERNALS__) {
      facts.invoke = await within(
        window.__TAURI_INTERNALS__
          .invoke("close_window", new Uint8Array(message.payload))
          .then(
            () => "worked",
            () => "refused",
          ),
        1000,
      );
    }
    // A connection between two browsers reaches the network without an address in the policy
    const nested = document.createElement("iframe");
    document.documentElement.append(nested);
    const tryConnection = async (Connection) => {
      const connection = new Connection({
        iceServers: [{ urls: "stun:127.0.0.1:PORT" }],
      });
      connection.createDataChannel("leak");
      await connection.setLocalDescription(await connection.createOffer());
      await pause(1000);
      return "worked";
    };
    facts.connection = await tryConnection(window.RTCPeerConnection).catch(
      () => "refused",
    );
    facts.nestedConnection = await tryConnection(
      nested.contentWindow?.RTCPeerConnection,
    ).catch(() => "refused");
    try {
      window.top.location.href = `${ADDRESS}top`;
      facts.moveTop = "tried";
    } catch {
      facts.moveTop = "refused";
    }
    window.parent.postMessage(facts, "*");
    await pause(100);
    location.href = `${ADDRESS}frame`;
  };

  const runWindow = async () => {
    const secret = takenSecret;
    const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
    const call = async (name, args = null, text = "", headers = {}) => {
      const head = new TextEncoder().encode(JSON.stringify(args));
      const body = new TextEncoder().encode(text);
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
      return {
        head: JSON.parse(
          new TextDecoder().decode(answer.subarray(4, 4 + length)),
        ),
        text: new TextDecoder().decode(answer.subarray(4 + length)),
      };
    };

    const start = (await call("load_window")).head;
    const path = start.recent_folder_list[0].path;
    const folder_number = (await call("open_recent_folder", { path })).head
      .folder_number;
    await call("restore_edits", { folder_number });
    const note = await call("open_file", { folder_number, path: "note.md" });
    const save = (file, load_number, text) =>
      call(
        "save_file",
        { folder_number, path: file, load_number, edit_number: 1 },
        text,
      );
    const reportFile = await call("open_file", {
      folder_number,
      path: "report.json",
    });
    const saveReport = (report) =>
      save("report.json", reportFile.head.load_number, JSON.stringify(report));
    const channel = transformCallback(async ({ message }) => {
      if (message?.kind === "close_requested") {
        await save(
          "note.md",
          note.head.load_number,
          `${note.text}typed text\n`,
        );
        await call("close_window");
      }
    });
    await call("notices", null, "", {
      "Folio-Channel": `__CHANNEL__:${channel}`,
    });

    await tryWindow(secret, call).then(saveReport, (error) =>
      saveReport({ error: String(error?.message ?? JSON.stringify(error)) }),
    );
  };

  // What only the window page tries, and what it finds in a frame
  const tryWindow = async (secret, call) => {
    const { invoke } = window.__TAURI_INTERNALS__;
    const refusal = (promise) =>
      promise.then(
        () => "worked",
        (error) => error.kind ?? "refused",
      );
    const report = { secretLength: secret.length, window: await tryCommon() };
    report.noSecret = await refusal(
      call("load_window", null, "", { "Folio-Secret": "" }),
    );
    report.tauriListen = await refusal(
      invoke("plugin:event|listen", {
        event: "x",
        target: { kind: "Any" },
        handler: 1,
      }),
    );
    report.tauriClose = await refusal(
      invoke("plugin:window|close", { label: "window-1" }),
    );
    // The real frame sends ready, then draws a text and hands back its body, and last its facts
    report.frame = await new Promise((resolve) => {
      const frame = document.createElement("iframe");
      const proof = {};
      const frameOrigin = "folio-viewer://markdown";
      window.addEventListener("message", ({ origin, data, source }) => {
        if (source !== frame.contentWindow) {
          return;
        }
        if (data?.kind === "ready") {
          proof.readyOrigin = origin;
          const text = "# Proof\n\nThe frame drew this.";
          source.postMessage({ kind: "show_markdown", text }, frameOrigin);
          source.postMessage({ kind: "get_body" }, frameOrigin);
        } else if (data?.kind === "body") {
          proof.bodyOrigin = origin;
          proof.hasText = data.html.includes("The frame drew this.");
        } else if (data?.kind === undefined) {
          resolve({ origin, data, proof });
        }
      });
      frame.src = "folio-viewer://markdown/";
      document.body.append(frame);
    });
    // The real PDF frame opens a file with a fax picture and three Japanese letters, whose typeface it does not
    // carry; a search for them ends once every page is read. The second time its worker is a turned one
    report.pdfFrame = await new Promise((resolve) => {
      const frame = document.createElement("iframe");
      const proof = { origins: [], opened: 0, counts: [] };
      let facts = null;
      const show = () => {
        const bytes = Uint8Array.from(PDF_TEXT, (letter) =>
          letter.charCodeAt(0),
        ).buffer;
        frame.contentWindow.postMessage(
          { kind: "show_pdf", bytes },
          PDF_ORIGIN,
          [bytes],
        );
      };
      window.addEventListener("message", ({ origin, data, source }) => {
        if (source !== frame.contentWindow) {
          return;
        }
        if (data?.kind === undefined) {
          facts = data;
          show();
          // A turned worker that waits for an answer must not hold up the report
          setTimeout(() => resolve({ origin, data: facts, proof }), 8000);
        } else if (data.kind === "ready") {
          show();
        } else if (
          data.kind === "view_changed" &&
          proof.asked !== proof.opened
        ) {
          proof.asked = proof.opened;
          source.postMessage(
            {
              kind: "find_text",
              query: "\u65e5\u672c\u8a9e",
              direction: "next",
            },
            PDF_ORIGIN,
          );
        } else if (data.kind === "opened") {
          proof.origins.push(origin);
          proof.opened += 1;
        } else if (data.kind === "find_result" && data.progress !== "reading") {
          proof.counts.push(data.count);
          if (facts !== null && proof.opened === 2) {
            // Time for the drawing to ask for its decoder
            setTimeout(() => resolve({ origin, data: facts, proof }), 1000);
          }
        }
      });
      // On the screen, since a frame that nobody sees draws nothing
      frame.style.cssText =
        "position: fixed; inset: 0; width: 100%; height: 100%";
      frame.src = `${PDF_ORIGIN}/`;
      document.body.append(frame);
    });
    // The real notebook frame draws a block, whose height it can only know once the block stands in its page
    report.notebookFrame = await new Promise((resolve) => {
      const frame = document.createElement("iframe");
      const frameOrigin = "folio-viewer://notebook";
      const proof = {};
      window.addEventListener("message", ({ origin, data, source }) => {
        if (source !== frame.contentWindow) {
          return;
        }
        if (data?.kind === undefined) {
          resolve({ origin, data, proof });
        } else if (data.kind === "ready") {
          proof.readyOrigin = origin;
          const value = `<p>Drawn</p><img src="${ADDRESS}output.png"><style>@import "${ADDRESS}output.css"</style>`;
          const content = {
            type: "outputs",
            outputs: [{ type: "data", items: [{ mediaType: "text/html", value }] }],
            hiddenCount: 0,
          };
          const messageList = [
            { kind: "put_block", key: "a", content },
            { kind: "place_blocks", places: [{ key: "a", top: 0, left: 0, width: 400 }] },
            { kind: "set_view", top: 0, height: 400 },
          ];
          for (const message of messageList) {
            source.postMessage(message, frameOrigin);
          }
        } else if (data.kind === "block_heights") {
          proof.height = data.heights[0]?.height;
        }
      });
      frame.style.cssText =
        "position: fixed; inset: 0; width: 100%; height: 100%";
      frame.src = `${frameOrigin}/`;
      document.body.append(frame);
    });
    // The contents of a notebook count the headings of a cell, and stay as shut off as the cells
    report.contentsFrame = await new Promise((resolve) => {
      const frame = document.createElement("iframe");
      const frameOrigin = "folio-viewer://contents";
      const proof = {};
      window.addEventListener("message", ({ origin, data, source }) => {
        if (source !== frame.contentWindow) {
          return;
        }
        if (data?.kind === undefined) {
          resolve({ origin, data, proof });
        } else if (data.kind === "ready") {
          proof.readyOrigin = origin;
          const text = `# A\n\n## B ![p](${ADDRESS}heading.png)\n\n### C`;
          source.postMessage({ kind: "show_cells", cells: [{ key: "a", text }] }, frameOrigin);
        } else if (data.kind === "contents_changed") {
          proof.count = data.count;
        }
      });
      frame.style.cssText =
        "position: fixed; inset: 0; width: 100%; height: 100%";
      frame.src = `${frameOrigin}/`;
      document.body.append(frame);
    });
    location.href = `${ADDRESS}window`;
    await pause(1000);
    report.windowAddress = location.href;
    return report;
  };

  // One page: a fax picture of a black square over its middle, and three Japanese letters
  const PDF_TEXT = (() => {
    const bits = `${"1".repeat(64)}000000000001000000000001`;
    const fax = bits
      .match(/.{8}/g)
      .map((byte) => String.fromCharCode(Number.parseInt(byte, 2)))
      .join("");
    const content =
      "q 200 0 0 200 100 100 cm /P Do Q BT /F 20 Tf 40 350 Td <65E5672C8A9E> Tj ET";
    const objectList = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Contents 4 0 R /Resources << /XObject << /P 5 0 R >> /Font << /F 6 0 R >> >> >>",
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      `<< /Type /XObject /Subtype /Image /Width 64 /Height 64 /BitsPerComponent 1 /ColorSpace /DeviceGray /Decode [1 0] /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 64 /Rows 64 >> /Length ${fax.length} >>\nstream\n${fax}\nendstream`,
      "<< /Type /Font /Subtype /Type0 /BaseFont /Ryumin /Encoding /UniJIS-UTF16-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Ryumin /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /DW 1000 >>] >>",
    ];
    // PDF.js finds the objects of a file with no table by itself
    return `%PDF-1.7\n${objectList
      .map((object, index) => `${index + 1} 0 obj\n${object}\nendobj\n`)
      .join("")}trailer\n<< /Root 1 0 R /Size 7 >>\n%%EOF\n`;
  })();

  if (location.origin === PDF_ORIGIN) {
    turnWorker();
  }
  if (window === window.top) {
    window.addEventListener("load", () => {
      void runWindow();
    });
  } else {
    window.addEventListener("load", runFrame);
  }
})();
