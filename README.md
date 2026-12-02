# π pilot

A local web UI for the [Pi coding agent](https://pi.dev). Built on the `@earendil-works/pi-coding-agent` SDK, it drives Pi directly inside a Node process and streams replies, reasoning, tool calls, and terminal output to the browser over SSE.

![screenshot](docs/screenshot.png)

## Features

- **Streaming chat**: text, reasoning, tool calls, and tool results render live, with Markdown, code blocks, and copy buttons.
- **Tool visualization**: `read` / `write` / `edit` / `bash` / `grep` / `find` / `ls` and other tools appear as cards with collapsible results; `edit` shows a colorized diff, `bash` shows the command and output.
- **Session management**: the sidebar lists past sessions for the current workspace; create, switch, rename, or delete them (deleting removes the `.jsonl` file on disk). Sessions persist in Pi's default `~/.pi/agent/sessions` and can be resumed from the CLI.
- **Workspace switching**: use the folder icon at the bottom of the sidebar to change workspace (relative paths and `~` are supported; `Tab` completes directory names and cycles through candidates, arrow keys select, and `Enter` confirms). Switching closes open sessions and lists history for the new directory.
- **Clone**: copy the current branch into a new session file and continue there, leaving the original untouched.
- **Tree**: shows the whole session tree as a list (user/assistant/tool/compaction/branch summaries, etc.); search and jump to any node to continue, optionally having the model summarize abandoned branches.
- **Models and thinking levels**: dropdowns for available models and thinking levels (`off` / `low` / `high` / `max`, depending on model capabilities).
- **Run controls**: abort the current run, compact context manually, or export the session as a standalone HTML file.
- **Queued messages**: keep sending messages while Pi is working, choosing `follow up` (wait until the current task finishes) or `steer` (insert after the current turn).
- **Image attachments**: click `+`, paste, or drag and drop images as visual input.
- **Stats bar**: token usage, cache hits, cost, context usage, and tool call count.
- **Responsive layout**: two columns on desktop, drawer-style sidebar on mobile.

## Running

Requires Node.js >= 22.19 and configured Pi credentials (run `/login` in the CLI, or set a provider API key).

```bash
npm install
npm start
```

Then open <http://127.0.0.1:3141/>.

```bash
# Specify workspace and port
npm start -- --cwd /path/to/project --port 8080

# Open the browser automatically
npm start -- --open
```

| Option | Description |
| --- | --- |
| `-p, --port <port>` | Port to listen on, default `3141` |
| `--host <host>` | Address to bind, default `127.0.0.1` |
| `-C, --cwd <dir>` | Pi workspace, default current directory |
| `--open` | Open in the system browser |

During development, use `npm run dev` (`node --watch`); refresh the browser after changing frontend files.

## Build a single-file executable (pilot)

```bash
npm run build:binary              # → dist/pilot (~77 MB, bundles the Node runtime)
npm run build:binary -- --install # also install to ~/.local/bin/pilot
```

`dist/pilot` is a single executable (Node SEA) with `server.mjs`, `public/`, and `node_modules` embedded. On first run it extracts the runtime to `~/.cache/pilot/<build id>/` (override with `PILOT_CACHE_DIR`) and reuses it afterward. Old versions unused for more than 30 days are cleaned up automatically.

Copy it anywhere and start it from any directory:

```bash
cd ~/some/project
pilot                 # listens on 3141 by default, uses the current directory as workspace
pilot -p 8080 --open
```

> `--install` writes to `~/.local/bin`. If that directory is not in your `PATH`, add this line to `~/.config/fish/config.fish` (or `~/.bashrc`):
> `contains $HOME/.local/bin $PATH; or set -gx PATH $HOME/.local/bin $PATH`
> Rebuilding automatically expires the old cache directory, so no manual cleanup is needed.

## How it works

```
Browser ── HTTP/SSE ──> server.mjs ── pi SDK ──> models / tools / session files
```

- `server.mjs` uses the SDK's `createAgentSession()` to create an `AgentSession` for every open session and subscribes to `AgentSessionEvent`.
- The browser receives events over SSE via `GET /api/sessions/:key/events`; `POST /api/sessions/:key/prompt` sends messages, while `/abort`, `/compact`, `/model`, and `/thinking` control the run.
- Cloning uses `SessionManager.createBranchedSession()` to create a new file and then rebuilds the `AgentSession`; the session tree is rendered from `SessionManager.getTree()`, and navigation uses `AgentSession.navigateTree()` (moving the leaf within the same file).
- Sessions are loaded on demand and released from memory after 10 minutes without a client (the file stays on disk and can be reopened from the sidebar).
- The frontend is build-free native ES modules: `marked` renders Markdown, `DOMPurify` sanitizes HTML, `highlight.js` (in `public/vendor/`) provides syntax highlighting, and `express` serves the two ESM files from `node_modules`.
- The chat area's look and feel follows pi-RPC: avatar + message body, user bubbles, reasoning cards, tool cards with icons/status/collapse, and code blocks with a language bar and copy button.

Main files:

```
server.mjs          HTTP API, SSE, session lifecycle
public/index.html   page structure
public/app.js       frontend logic: SSE, rendering, input
public/style.css    styles
```

## Security

- By default it listens only on `127.0.0.1` and has no authentication. **Do not** expose it with `--host 0.0.0.0` on an untrusted network—anyone who can reach the page can make the agent read/write files and run commands on your machine.
- Page content is sanitized with DOMPurify and protected by a CSP to prevent script injection from model output.
- Do not open the same session file for writing in both the Pi CLI and the web UI at the same time. The web UI creates new sessions by default and opens historical sessions on demand; wait for a CLI session to finish before continuing it in the web UI.

## Known limitations

- Serves only the single workspace specified at startup; switching projects requires a restart (on a different port).
- Interactive extension UI (`ctx.ui.select/confirm/input`) has no web equivalent; extension commands that depend on dialogs may not work. Regular tools, skills, prompt templates, and most extensions still work.
- Image attachments depend on the model's vision capabilities.

## License

MIT
