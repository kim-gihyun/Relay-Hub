# Privacy and local data

Relay Hub runs on your computer under your own user account. There is no Relay account, no Relay server and no analytics or telemetry. The app window loads nothing from the internet: its fonts and scripts ship with the app.

## What Relay stores

Everything Relay keeps is in `%LOCALAPPDATA%\RelayHub\data` on Windows and `~/Library/Application Support/RelayHub/data` on a Mac (or `data\` in a source checkout):

- `relay.db` holds your threads, messages, memories, saved handoffs and an index of chats found in other tools. Treat it as private.
- `config.json` holds settings. API keys you enter are encrypted with a key stored in `.relay-key` in the same folder. This keeps keys out of plain sight in `config.json`. It does not protect them from anyone who can read the whole folder.
- `auth-token` is the access key for this install. `setup.json` records which agents you chose in setup and whether their test message worked.
- `logs\` holds the app log. Known secret formats are removed before a line is written, and the sign-in link with the access key is never written there.
- `uploads\` holds files you attach to a prompt. `web-sessions\` holds chats sent by the browser extension, if you use it.

The desktop window uses its own browser profile in `%LOCALAPPDATA%\RelayHub\webview`. On a Mac, macOS keeps it in `~/Library/WebKit/io.github.kim-gihyun.relay-hub`, and agent CLIs that Relay installs are in `~/Library/Application Support/RelayHub/cli`.

## What leaves your computer

- **Your prompts, to the provider you choose.** When you send a prompt, Relay passes it to that agent's CLI or API (Anthropic, OpenAI or Google). A handoff also sends context: recent messages from the thread, saved memories, a summary of changed files in the workspace and files you attached. Your agents' own memory files are left out unless you turn on **Include this workspace's own agent memory notes in handoffs** in Settings. It is off by default. When it is on, short excerpts of the global `CLAUDE.md`, Codex `MEMORY.md` and `AGENTS.md`, `GEMINI.md`, and Claude Code memory for this project only, go to whichever agent you hand off to. That provider's terms and your account settings apply. Relay cannot recall data once it has been sent.
- **A brief for a web chat, only when you send one.** **Web chat** writes a text with the recent messages, saved decisions and your request, shows it to you, and copies it for you to paste into ChatGPT, Claude or Gemini. Folder paths and known secret formats are taken out of the background. If you paired the browser extension and turned on sending, Relay can enter it into the open tab for you.
- **A test message, when Relay checks a connection.** In setup, and when you press **Check again** in **Connect**, Relay sends one short fixed test message to that agent and reads the reply. Nothing from your threads is included.
- **API keys, to their own provider.** When you save an API key, Relay makes one request to that provider to check that the key works. The key is sent to that provider only.
- **Update checks, to GitHub.** When the app opens, and when you press **Check** in Settings, Relay asks the GitHub API for the latest release of `kim-gihyun/Relay-Hub`. GitHub sees ordinary connection data such as your IP address and the Relay version. No chats or settings are sent. Set the environment variable `RELAY_DISABLE_UPDATE_CHECK=1` to turn this off.
- **npm, when you ask.** Setup, **Install** and **Update CLIs** run `npm install -g` for the official package of an agent CLI you chose. For Antigravity, Relay uses Windows Package Manager, or on a Mac Google's own installer from `antigravity.google`.

Before handoff context is sent or exported, Relay removes common secret formats (API keys, tokens, private keys, passwords in URLs and `.env` lines) when **Redact secrets on handoff** is on, which is the default. This is pattern matching. It cannot catch every secret, so do not paste secrets into prompts.

## What Relay reads from other apps

To offer "continue from that chat", Relay reads local chat history from other tools in your user profile every 30 seconds by default:

- Claude Code (`~/.claude`), Claude desktop agent sessions (`%APPDATA%\Claude\local-agent-mode-sessions`, on a Mac `~/Library/Application Support/Claude/local-agent-mode-sessions`)
- Codex (`~/.codex`)
- Antigravity and Gemini CLI (`~/.gemini`)
- Memory files of those tools (`CLAUDE.md`, project memories, Codex `MEMORY.md` and `AGENTS.md`, `GEMINI.md`)

It opens these read-only and stores titles, short excerpts and file locations in `relay.db`. When you continue a chat from another tool, its recent messages become part of the handoff described above.

## What Relay changes in other apps

- **MCP entry, only if you ask.** Installing Relay changes no other app. If you tick an app on the last step of setup, or press **Add to apps** in **Connect**, Relay adds a `relay-hub` MCP server entry to the settings of that app: Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI or Cursor, and only where the app is installed. This lets that app read and write Relay threads and memories, and search the chats Relay has indexed from other tools. A backup of each changed file is kept next to it. **Remove from apps** in **Connect** takes the entries out again, and so does uninstalling Relay on Windows. On a Mac, press it before you delete the app. An update keeps entries that already exist pointing at the new version and adds none.
- **Workspace files.** When a thread has a workspace folder, Relay writes `.relay\HANDOFF.md` and `.relay\MEMORY.md` there, with a `.gitignore` so git skips them. Turn this off with **Sync .relay/HANDOFF.md** in Settings.
- **Memory sync.** Only if you run it or turn on auto-sync (off by default), Relay adds a marked block of the memories you wrote or pinned to `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` and `~/.gemini/GEMINI.md`. Text outside the block is left alone, and a backup is kept the first time.

## Browser extension (optional)

The Relay Web Bridge extension is not installed for you. If you load it, Relay on `127.0.0.1` only accepts it after you paste the pairing code from **Connect Agents**. Uploading the chats you open on chatgpt.com, claude.ai or gemini.google.com, and letting Relay send prompts through those pages, are separate settings that are off until you turn them on. Uploaded chats are secret-scrubbed and saved in `web-sessions\`. Using the extension may be against a provider's terms. That is your decision.

## Deleting your data

1. Uninstall Relay Hub from **Settings → Apps → Installed apps**. The uninstaller removes the app, the window profile and the `relay-hub` MCP entries in other apps.
2. When it asks whether to delete your chats, memories, saved API keys and logs, choose **Yes**. If you chose **No**, delete `%LOCALAPPDATA%\RelayHub` yourself later.
3. If the uninstaller reports that it could not clean an app's settings, it names the file. Delete the `relay-hub` entry there by hand.
4. On a Mac there is no uninstaller: press **Remove from apps** in **Connect**, quit Relay, move it to the Trash, and delete `~/Library/Application Support/RelayHub`.
5. Optionally delete `.relay` folders in your workspaces, the Relay block in `CLAUDE.md`, `AGENTS.md` or `GEMINI.md`, and the settings backups Relay left next to the files it changed (their names contain `.bak-relay`).

Chats you sent to a provider stay with that provider under its own retention rules.
