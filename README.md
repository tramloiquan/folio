# Folio

**Your Markdown deserves to look this good.**

Folio is a minimal, lightweight desktop viewer for **Markdown, code, PDF, and notebooks**, on your computer or on a server over **SSH**.

![A Markdown file shown as a finished page, with a title band, a colorful diagram, and its contents](assets/screenshots/markdown_dark.png)

- **Beautiful pages** from plain `.md` files, with nothing to set up
- **Small on purpose**: no extensions, no account, no usage data
- **Local or over SSH**: open a folder on your server as if it were on your desk

## Markdown, the Way It Should Look

Most editors show Markdown as a side feature. In Folio, it is the main one: open a file and read a finished page, like a well-set book.

### Formulas and Tables That Sit Right

- Formulas stand in the middle of the column, with their numbers at the edge
- Tables, quotes, and code line up with the text, in a serif and a sans-serif typeface chosen for long reading

![A formula, a table, and a quote on the light page](assets/screenshots/markdown_formulas.png)

### Diagrams in Full Color

- Mermaid diagrams are drawn in six clear hues that fit the page, in place of the usual gray boxes
- They change with the page, so they look right in the dark and in the light

![A sequence diagram with a color for each part](assets/screenshots/markdown_diagrams.png)

### Write on the Left, Read on the Right

- The page follows while you type, and both sides scroll together
- The contents are built from your headings and show where you are

![Markdown source beside its finished page](assets/screenshots/markdown_side_by_side.png)

### Dark or Light, in Folio or in Your Browser

- One switch turns the page from dark to light
- One button opens the same page in your browser, ready to print or save as a PDF

![The same file on the light page](assets/screenshots/markdown_light.png)

## Your Server, One Click Away

Read the files of a Linux server over SSH, with the same beautiful pages and **nothing installed on the server**.

![The screen that connects to a server, with the hosts of the SSH settings](assets/screenshots/connect.png)

- Folio lists the hosts of your `~/.ssh/config`, and logs in with your keys, your SSH agent, or a password
- The file tree, search, terminal, and notebooks all work on the server
- Passwords are **never saved**, and Folio refuses a server whose key has changed

## Notebooks, Without the Setup

- Open a `.ipynb` file and see its cells, tables, charts, formulas, and errors at once
- Run a cell in the `uv` environment of the notebook's own project, on your computer or on the server
- **Opening a notebook runs no code**; run cells only in projects you trust, since a cell runs with the Python that the project brings

![A notebook with a table below its code](assets/screenshots/notebook.png)

## Code and PDF

- **Code** in 35 languages and config formats, in the familiar dark and light colors of VS Code
- **PDF** with zoom, page jump, find, and copy

![A Python file with colored code](assets/screenshots/code.png)

## What Folio Is Not

- Folio is **not a full IDE**: it has no extensions, no debugger, no git panel, and no AI
- It is for **reading, checking, and small changes**, and those save by themselves
- For everything else there is a terminal in a tab, and the IDE you already use

## Install

There is no ready-made download yet, so Folio is built from source.

| System | Package |
|---|---|
| **macOS 27**, Apple silicon | `.dmg` |
| **Ubuntu 24.04**, x86-64 | `.deb` |

1. Install the system tools
   - On macOS:

     ```bash
     xcode-select --install
     ```
   - On Ubuntu:

     ```bash
     sudo apt update
     sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file \
       libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
     ```
2. Install [Rust](https://rustup.rs), [Node.js 24](https://nodejs.org), and pnpm

   ```bash
   rustup toolchain install 1.92.0 --profile minimal --component clippy,rustfmt
   npm install -g pnpm@12.29.0
   ```
3. Get the source and build the package

   ```bash
   git clone https://github.com/tramloiquan/folio.git
   cd folio
   (cd web && pnpm install --frozen-lockfile)
   core/desktop/build_package.sh
   ```
4. Open the package from `core/target/release/bundle/`

- To run notebook cells, also install [uv](https://docs.astral.sh/uv/)
- The first connection to a server on your own network makes macOS ask about the **local network**; choose **Allow**

## Shortcuts

| Action | macOS | Ubuntu |
|---|---|---|
| **Go to a file** | `Cmd+P` | `Ctrl+P` |
| **Search in the folder** | `Cmd+Shift+F` | `Ctrl+Shift+F` |
| **Find in the file** | `Cmd+F` | `Ctrl+F` |
| **Show or hide the sidebar** | `Cmd+B` | `Ctrl+B` |
| **Terminal** | `` Ctrl+` `` | `` Ctrl+` `` |
| **Switch between Page and Source** | `Cmd+Shift+V` | `Ctrl+Shift+V` |
| **Run a notebook cell** | `Ctrl+Enter` | `Ctrl+Enter` |

- The other shortcuts follow VS Code

## Develop

- Folio is a [Tauri](https://tauri.app) desktop app in two parts:
  - `core/` is the program, in Rust: files, SSH, search, the terminal, and running notebooks
  - `web/` is everything you see in the window, in TypeScript and React; it is built into the app, and no website or web server is involved
- Build and start it without a package:

  ```bash
  (cd web && pnpm run build)
  (cd core && cargo run -p desktop)
  ```
- Run the tests:

  ```bash
  (cd web && pnpm exec playwright install chromium webkit && pnpm run build && pnpm exec vitest run)
  (cd core && cargo test --workspace --locked)
  ```
  - Some core tests open a real window, which takes the focus for a moment
- Run the SSH tests too, which need [Docker](https://www.docker.com) and skip themselves without it:

  ```bash
  cp core/sysconf/.env.example core/sysconf/.env   # then fill in two free ports and a password
  docker compose --env-file core/sysconf/.env -f docker/docker-compose.yml up -d --build --wait
  (cd core && cargo test --workspace --locked)
  ```
  - Folio itself never uses Docker; `docker/` holds two small SSH servers that only these tests connect to

## Credits

- The code colors come from [Visual Studio Code](https://github.com/microsoft/vscode), © Microsoft Corporation, under the [MIT licence](web/public/licenses/vscode.txt)
- The typefaces are [Inter](https://rsms.me/inter/), [JetBrains Mono](https://www.jetbrains.com/lp/mono/), and [Source Serif 4](https://github.com/adobe-fonts/source-serif), and the icons are from [Lucide](https://lucide.dev); their licences are in `web/public/licenses/`

## License

- Folio is free to use, change, and share under the [MIT licence](LICENSE)
