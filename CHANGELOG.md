# Release notes

## 0.8.0 - Unreleased

### Mac

- Relay Hub is now also a Mac app: **RelayHub-Mac.dmg**, for Apple silicon and Intel, macOS 13.5 or newer. It has its own window and menu bar item, and brings its own Node.js. The [README](README.md#install-on-a-mac) shows how to install it.
- Agent CLIs you already have are found where Homebrew, npm, nvm or their own installers put them. Missing ones are installed into Relay's own folder, without administrator rights.
- Stopping an agent also stops everything it started, and quitting Relay leaves nothing running.

### Security

- Relay now needs this install's access key for every request. The desktop window signs in by itself. A browser tab opened any other way shows a locked page.
- Web pages can no longer talk to Relay. Requests with a foreign `Host` or `Origin` are refused, and changes must be sent as JSON.
- The browser extension now needs a pairing code from **Connect Agents**, and chat pages themselves no longer get access to Relay.
- Updates install only from `kim-gihyun/Relay-Hub`, and only after the installer's SHA-256 matches the release's `SHA256SUMS.txt`. The repository can no longer be changed in settings.
- File view, diff and revert work only inside a thread's workspace folder.
- The UI is served with a strict Content-Security-Policy.
- More secret formats are removed from handoffs, logs and MCP results, including GitHub fine-grained tokens, Google OAuth tokens, Stripe, Hugging Face and npm tokens, JWTs, passwords in URLs and `.env` lines.
- Handoffs include Claude Code memory from the current project only, not from your other projects.
- `.relay\` folders in workspaces get a `.gitignore`, and `.relay\MEMORY.md` is secret-scrubbed.
- Agents connected through MCP can no longer pin memories. Only memories you wrote or pinned are synced into `CLAUDE.md`, `AGENTS.md` and `GEMINI.md`.
- Links opened by the desktop app must be `http` or `https`.
- The access key is no longer written to the log or to bug reports, and tokens in links are removed from logs and handoffs.
- The browser extension sends its pairing code only to a local port that has answered as Relay.
- Your agents' own memory files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md` and similar) are left out of handoffs unless you turn that on in Settings.
- Installing Relay no longer adds its MCP entry to your other apps. You choose the apps in setup or in **Connect**, **Remove from apps** takes the entries out, and uninstalling removes them.
- The launcher gives the access key only to a server that proves it belongs to this install. Another program, or another Windows user, on Relay's port gets nothing.
- Opening a downloaded project no longer runs programs that came with it: a `git.exe` or `claude.cmd` in the folder, git hooks, or diff and monitor programs named in its git settings.
- Only files you attached in Relay can be sent as attachments.
- The window loads nothing from the internet. Its fonts now ship with the app.

### Sign-in and setup

- A setup wizard opens on first run, and once after updating from 0.7: choose your agents, sign in to each in the browser, and see which ones are ready. **Connect** has the same steps later, and **Run setup again**.
- Relay sends one real test message to each agent and shows it as **Ready** only if the expected answer comes back. A notice from the CLI itself, such as Claude Code's "Not logged in · Please run /login", no longer counts as an answer.
- In a chat, that same notice is now shown as **Sign-in needed** with a **Fix sign-in** button instead of as the agent's reply.
- Claude: the sign-in now finishes by itself once you approve the account in the browser. Before, Relay opened the page that ends with a code to copy back. The code field is still there for the times the browser shows a code, and its label now says so.
- A sign-in code that Claude does not accept is reported as not accepted, with what to do next, instead of leaving the card waiting.
- While a sign-in is open, the card says where to look if the page opened behind the Relay window.
- Antigravity: Relay now runs the Antigravity CLI (`agy`), which signs in with a personal Google account. Google ended that sign-in for the older Gemini CLI. A free Gemini API key still works.
- **Update CLIs** reports each agent on its own: what changed, what was current and what is not installed. It never replaces a CLI that is working, and a run or sign-in that starts during an update waits for it.
- Sign-in status is shown at once from the last check and refreshed behind it.
- You can sign an agent in with a different account, or sign it out. Claude and Codex keep the current account until the new one is finished, so cancelling loses nothing. Antigravity has to sign out first, and the question says so.
- **Sign in again** waits until you have finished in the browser. Before, it could give up after ten seconds and test the expired sign-in.
- **Cancel** works at once, also while the sign-in page is still opening. An agent is shown as ready sooner after you approve it, and pressing **Finish sign-in** twice does no harm.
- **Update CLIs** repairs a CLI whose last update was interrupted, and no longer waits on Windows Package Manager for Antigravity, which updates itself.
- Sign-in errors now say what is wrong and how to fix it: not signed in, account not allowed, usage limit reached, no internet, or a model your account does not have.
- If the chosen model is not available on your account, Relay switches that agent to its default model.
- If an agent's CLI is not signed in and you saved an API key for it, Relay uses the key in Auto mode.
- The desktop app and the installer check for Node.js 22.13 or newer and say so if your version is too old. (Earlier 22.x versions cannot open Relay's database.)
- Agents can be installed right after Node.js itself was installed: Relay reads the up-to-date `PATH` when it starts and falls back to the npm that ships with Node.js.
- If Claude Code cannot start because Git for Windows is missing, Relay says so and links to the download instead of asking you to sign in again.
- A reply from an agent that is not connected yet is marked as simulated, points to **Connect**, and no longer adds anything to shared memory.

### Web chats

- **Web chat** in the message box sends a thread to ChatGPT, Claude, Claude Cowork or Gemini. Relay writes a brief with the background and your request, without folder paths, and shows exactly what is sent. Paste it there and use **Paste its answer** to bring the reply back into the thread. The next agent sees both.
- With the browser extension paired and a chat tab open, Relay can send the brief and collect the answer itself. That stays off until you turn it on.

### Transfers and running work

- Work belongs to Relay's server and not to the window. Closing the window no longer stops it, a new window picks it up where it is, and two threads can work at the same time.
- A handoff carries the whole reply, with its code and last line. A long thread stays within a budget and keeps the newest messages. A failed step stays in the handoff in short form.
- **Auto** permission works with all three agents, and an agent that may not run commands is told so before it starts.
- "Continue in this chat" no longer pulls in some other chat, and Relay's own runs are not offered back as chats from other apps.
- **Compare** keeps all of an agent's work: new, staged and committed files and large changes. If a change cannot be saved, its folder stays and the reply says where it is.
- Attached files reach Claude, Codex and Antigravity. Before, the agent was given no usable path.
- A check command, or a program an agent leaves running, no longer freezes Relay or blocks **Stop**. An unreadable line from an agent no longer ends the server.
- A database backup includes the newest chats.
- Combine is never answered by an agent that is not connected.

### Interface

- The message box has three rows: who answers, your text, and the settings. **Several AIs** holds Split work, One after another, Compare and Combine.
- Permissions are named by what they allow: Read only, Edit files, Auto and Full access.
- A new thread takes its name from its first request, and an empty thread offers three ways to start.
- Chats from your other apps have their own **Chats** tab. The manual MCP setup is folded away under it.

### Speed

- Relay opens about four seconds sooner when it was not running.
- A reply is shown as finished before the handoff files are written, not after.
- The window no longer waits for an AI provider to list its models. Long threads, the thread list and search load less.
- Reading other apps' chats runs in a separate thread, skips unchanged files and no longer holds up the window.
- Git is asked once per workspace instead of several times, and a thread opens without waiting for it.
- Long replies are painted less often while they arrive.

### Split work

- **Split** in the message box gives each agent its own task from one send. Pick who does what, whether they work at the same time or one after another, and whether one agent sums up at the end.
- The same thing can be typed. Start a line with `@claude`, `@codex`, `@gemini` or `@others` (every connected agent without a task of its own); text above those lines is the shared goal.
- `/split <job>` with no names, or **Let … divide the job** in the panel, has the selected agent divide the job between the connected agents and then runs that plan. A summary at the end is on unless you turn it off.
- Each agent is told what the others are doing and to stay out of their files. They work in the thread's real folder, not in separate worktrees.
- The replies sit side by side with their task on each card. **Combine results** asks one agent for a single summary afterwards.

### Models

- Claude Opus 5.6 and Claude Sonnet 5.6 are in the Claude model menu, and Opus 5.6 is the default. An install still on the old default (Opus 5.5) moves to it; any other choice is kept, and Opus 5.5 stays in the menu.
- With an Anthropic API key, Relay asks Claude 4.6 and newer for thinking the way those models accept it (adaptive thinking with an effort level). The fixed thinking budget it sent before is refused by the Claude 5 models, so the chosen thinking level was dropped.
- With an API key, a request Claude declines or an error in the middle of a reply is now reported. Before, it ended as an empty or cut-off reply.

### Accessibility

- Relay can be used with the keyboard alone: a visible focus outline, a skip link to the message box, arrow keys in tab lists, and Escape to close dialogs, menus and side panels.
- Controls, dialogs, tabs and form fields have names for screen readers, and sign-in progress, errors and notices are announced.
- Text contrast is raised to the WCAG AA ratio (4.5:1) in the light and dark themes, and Windows contrast themes are respected.
- With animation effects turned off in Windows, the background animation starts paused and transitions are dropped.
- The window reflows down to 320 pixels wide: the thread list becomes a slide-over panel and the side panel starts closed.
- Deleting a thread, a memory or a playbook, reverting a file, applying a patch, and signing an agent out ask for confirmation first.
- Browser extension: the on-page **Sync** and **Handoff** buttons are named by the word you see, and the connection dot also states its state in words and by shape, not colour alone.

### Fixed

- MCP registration no longer creates a duplicate `relay-hub` section in the Codex config, no longer creates settings folders for apps you do not have, and keeps timestamped backups. `npm run unregister:mcp` removes the entries again.
- The Memory Bus can no longer break or duplicate its block in `CLAUDE.md`, `AGENTS.md` or `GEMINI.md`, and writes those files safely.
- Database writes that touch the search index now succeed or fail together.
- The MCP server answers a malformed request with an error instead of crashing.
- **Stop** also stops the remaining steps of a chain or compare.
- `npm test` no longer reads or changes your real Relay data, agent sign-ins or settings.
- The small Relay window (Ctrl+Shift+Space) signs in by itself like the main window.
- Setup no longer changes your agent choice while you are still ticking boxes.
- Notices are visible while a dialog is open, and error notices stay until you dismiss them.
- A server left running by a pre-0.8 version is stopped when the new version starts.
- Relay now also moves to the next port when Windows reports its port as "access denied" rather than "in use" (another program holding the port exclusively, or a port range reserved by Hyper-V, WSL or Docker). Before, Relay did not start in that case.
- Sign-in links are opened whole even when an agent's CLI prints them in pieces or with colour codes.
- The desktop app waits up to 25 seconds for a slow first start before reporting a problem (it was 9).

### Release

- MIT licence, privacy notes, security policy and these release notes. The licence and privacy notes are installed with the app.
- Uninstalling stops Relay, removes its MCP entries from other apps, and asks whether to delete your chats and settings. The default keeps them.
- Windows CI runs the tests and a build on every push. Tagged releases are built as drafts with `SHA256SUMS.txt`, and the release page lists the checksums.
- The build writes `SHA256SUMS.txt` itself and signs both programs when a code-signing certificate is configured. There is no certificate yet, so 0.8.0 is unsigned.

## 0.7.3

- Fix false usage-limit warnings, empty-response errors from CLIs and APIs, and the Antigravity connect flow.

## 0.7.2

- Show Claude Code, Codex and Antigravity labels throughout, and fix 12 bugs.

## 0.7.1

- Keep the chosen target agent when a prompt says "continue from another chat".

## 0.7.0

- Live agent activity map, process trace, time estimate and usage-limit tracking.

## 0.6.0

- Bring sign-in browser windows to the front, fix Gemini CLI issues, and update all agent CLIs in one click.

## 0.5.5

- Start agent CLIs directly and open browser sign-in at once.

## 0.5.4

- Live Claude sign-in status and in-app sign-in code entry.

## 0.5.3

- Confirm Gemini Google sign-in in the browser automatically.

## 0.5.2

- One-click browser sign-in for Claude, ChatGPT and Google.

## 0.5.1

- Prefer agent CLIs in Auto mode, ignore API keys in the environment that override CLI sign-in, and find more existing chats.

## 0.5.0

- Two-way browser bridge, Claude Cowork sync, Memory Bus and side-by-side compare.

## 0.4.1

- Read other agents' local chats, hand off between chats, and check GitHub for updates.

## 0.4.0

- First tagged version.
