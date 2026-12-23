# Relay Hub

A desktop app for Windows and Mac that lets you divide work between Claude Code, Codex and Antigravity, and hand a conversation from one to another or to a web chat such as ChatGPT, without starting over. It runs locally: your threads, memories and settings stay on your computer, and prompts go only to the agents you connect.

Relay Hub is a beta. Expect rough edges and please report them.

## Install on Windows

1. Download **RelayHub-Setup.exe** and **SHA256SUMS.txt** from the repository's [Releases](https://github.com/kim-gihyun/Relay-Hub/releases) page.
2. Check the download. In PowerShell, in the folder you saved it to, run

   ```powershell
   (Get-FileHash .\RelayHub-Setup.exe -Algorithm SHA256).Hash.ToLower()
   ```

   The result must match the `RelayHub-Setup.exe` line in `SHA256SUMS.txt`. If it does not, do not run the file.
3. Run **RelayHub-Setup.exe** as a normal user. No administrator rights are needed. The programs are not code-signed yet, so Windows SmartScreen shows "Windows protected your PC". Choose **More info**, then **Run anyway**, only if the checksum matched.

Relay installs to `%LOCALAPPDATA%\RelayHub` and adds **Relay Hub** to the Start Menu. If Node.js is missing, the installer offers to install it with winget. Installing does not change any other app.

## Install on a Mac

Needs macOS 13.5 or newer, on Apple silicon or Intel. Nothing else has to be installed first: Node.js is inside the app.

1. Download **RelayHub-Mac.dmg** and **SHA256SUMS.txt** from the [Releases](https://github.com/kim-gihyun/Relay-Hub/releases) page.
2. Check the download. In Terminal, run

   ```sh
   shasum -a 256 ~/Downloads/RelayHub-Mac.dmg
   ```

   The result must match the `RelayHub-Mac.dmg` line in `SHA256SUMS.txt`. If it does not, do not open the file.
3. Open **RelayHub-Mac.dmg** and drag **Relay Hub** onto **Applications**. Then eject the disk image.
4. Open **Relay Hub** from Applications. The app is not notarized by Apple yet, so macOS says it was "Not Opened". Click **Done**, not **Move to Trash**.
5. Only if the checksum matched: open **System Settings → Privacy & Security**, scroll down to **Security**, and click **Open Anyway** next to Relay Hub. Confirm with **Open Anyway** and your password. macOS remembers this, so you do it once for each version you install. The button goes away about an hour after step 4. Opening the app again brings it back.

Relay stays in the menu bar when you close its window, so agents keep working. **Quit Relay** in that menu stops everything.

**To update,** quit Relay Hub, then drag the new version onto Applications and choose **Replace**. When a new version is out, Relay offers to download it, checks it and opens it for you.

## First run

A setup wizard opens the first time, and once after you update from 0.7:

1. **Choose agents.** Pick Claude Code, Codex, Gemini/Antigravity, or any mix. Agents that Relay finds on your computer are already ticked.
2. **Sign in.** For each agent, Relay installs its CLI if it is missing, opens the provider's sign-in page in your browser, and then sends one short test message. An agent shows **Ready** only when a reply comes back. If something is wrong, the agent's card says what it is and how to fix it.
3. **Ready.** You see which agents work. You can also tick other AI apps that should share Relay's memory. None are ticked for you.

One working agent is enough to start. **Skip for now** closes the wizard. **Connect** offers the same sign-in and test steps at any time, plus **Run setup again**.

**Antigravity uses Google's Antigravity CLI (`agy`).** It signs in with your Google account. The older Gemini CLI no longer accepts personal Google accounts. If you prefer a key, a free one from [Google AI Studio](https://aistudio.google.com/apikey) works too.

## What you can do

- Send a prompt to Claude, Codex, Gemini, or **Auto**, and choose the model, thinking depth and permission mode.
- Continue a thread with another agent. Relay passes a handoff with the recent messages, saved memories and workspace changes. **Failover** does this in one click when an agent hits a limit or an error.
- Continue a chat you started in another tool, for example "continue from my Codex chat".
- Send a thread to a web chat with **Web chat**: ChatGPT, Claude, Claude Cowork or Gemini. Relay writes the brief, you paste it there, and **Paste its answer** brings the reply back for the next agent.
- Use **Several AIs** to split work, pass it from one to the next, compare answers or combine them, or type `/` for playbooks such as `/ship`, `/consensus`, `/debug` and `/second-opinion`.
- Use **Split work** to give each agent a different task in one send. You can also type it: start a line with `@claude`, `@codex`, `@gemini` or `@others` (every connected agent without a task of its own), and put the shared goal above those lines. `/split <job>` with no names lets the selected agent divide the job. The agents work in the thread's folder at the same time unless you pick "One after another".
- Attach images and files, view diffs of changed files, and **Fork** a thread at any turn.
- Press **Ctrl+Shift+Space** (**Control+Shift+Space** on a Mac) in any app to open a small Relay window.

## What Relay reads and changes on your computer

Relay reads the local chat history of Claude Code, Codex, Gemini CLI and Antigravity so you can continue those chats. It checks GitHub for updates. There is no Relay account and no telemetry, and the window loads nothing from the internet: its fonts and scripts ship with the app.

Relay changes another app only when you ask. If you tick an app in setup, or press **Add to apps** in **Connect**, Relay adds a `relay-hub` MCP entry to that app's settings (Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI or Cursor) so it shares Relay's threads and memories. **Remove from apps** takes the entries out again, and so does uninstalling on Windows.

[PRIVACY.md](PRIVACY.md) lists every file Relay reads or writes and everything it sends. [SECURITY.md](SECURITY.md) explains how Relay is protected and what it does not protect against.

## Requirements

- Windows 10 or 11 with Node.js 22.13 or newer, or macOS 13.5 or newer
- An account with at least one of Anthropic (Claude), OpenAI (ChatGPT/Codex) or Google (Gemini). The agent CLIs are installed from inside the app.

## Troubleshooting

- **The window says "Relay Hub is locked".** Close it and open **Relay Hub** from the Start Menu, or from Applications on a Mac. That window signs in by itself.
- **An agent says it is not signed in, or its test fails.** Open **Connect**. The agent's card says what is wrong. Sign in again there, then press **Check again**.
- **The sign-in page did not appear.** It may have opened behind the Relay window, so switch to your browser. Otherwise press **Open the sign-in page again** on the agent's card. If that page ends with a code, paste it into the card.
- **Gemini says Google sign-in is no longer supported.** Open **Connect**, choose **Use a free API key** on the Antigravity (Gemini) card, and paste a key from [Google AI Studio](https://aistudio.google.com/apikey).
- **Claude Code says it needs Git for Windows.** Install it from [git-scm.com](https://git-scm.com/downloads/win), then press **Check again**.
- **On a Mac, an agent says it needs Git.** Open Terminal, run `xcode-select --install`, and press **Check again** when it is done.
- **On a Mac, an agent cannot open a folder.** Allow Relay Hub in **System Settings → Privacy & Security → Files and Folders**.
- **"Move Relay Hub to Applications first".** The app was opened from the disk image or from Downloads. Drag it to Applications and open it there.
- **"Node.js Update Required".** Install the current LTS from nodejs.org and start Relay again.
- **Something else.** The log is in `%LOCALAPPDATA%\RelayHub\data\logs`, on a Mac in `~/Library/Application Support/RelayHub/data/logs`. In **Settings**, **Copy Bug Report** copies the version, agent status and recent log lines, with known secret formats removed. Skim it before you post it in an issue.

## Accessibility

- **Keyboard.** Relay is built to be used without a mouse, and the focused control has a visible outline. A **Skip to the message box** link is the first stop on the page. Dialogs keep focus inside and close with Escape.
- **Screen readers.** Regions, dialogs, tabs and form fields have names. Sign-in progress, errors and notices are announced.
- **Contrast and colour.** Text is checked against the WCAG AA contrast ratio (4.5:1) in the light and dark themes. Windows contrast themes are respected. Status is written in words, not shown by colour alone.
- **Motion.** With **Animation effects** turned off in Windows (Settings → Accessibility → Visual effects), Relay starts with its background animation paused and drops transitions.
- **Zoom and small windows.** The layout reflows down to 320 pixels wide with no sideways scrolling, which covers 400% zoom.
- **Confirmation.** Deleting a thread, a memory or a playbook, reverting a file, and signing an agent out all ask first.

This was checked with automated audits and keyboard-only use. It has not been tested with NVDA, JAWS or Narrator users yet, and Relay makes no formal WCAG conformance claim. If something does not work with your assistive technology, please open an issue.

## Uninstall

**Windows.** Remove **Relay Hub** in **Settings → Apps → Installed apps**. The uninstaller stops Relay, removes the `relay-hub` MCP entry from the apps it was added to, and then asks whether to delete your chats, memories, saved API keys and logs. **No** keeps them in `%LOCALAPPDATA%\RelayHub\data` for a later reinstall. [Deleting your data](PRIVACY.md#deleting-your-data) lists what can be left in other places.

**Mac.** Press **Remove from apps** in **Connect** if you had added Relay to other apps. Quit Relay Hub and move it from Applications to the Trash. Your chats, memories, keys and logs, and the agent CLIs Relay installed, are in `~/Library/Application Support/RelayHub`: delete that folder too if you do not want to keep them. The folder `Relay Hub` in your home folder holds files the agents made in chats without a project folder.

## Development

Needs Node.js 22.13 or newer. There are no npm dependencies.

```powershell
npm start              # run the server on 127.0.0.1 (port 4318 or the next free one)
npm test               # run the tests
npm run build:exe      # on Windows: build dist\RelayHub.exe and dist\RelayHub-Setup.exe
npm run build:mac      # on a Mac: build dist/RelayHub-Mac.dmg
```

`npm start` prints a link with the access key when it runs in a terminal. Open that link once to sign the browser in. The link is not printed when output goes to a file, so it stays out of logs. A source checkout keeps its data in `data\`, not in `%LOCALAPPDATA%`.

`npm test` runs each test file in its own temporary data folder and user profile with update checks off, so it never reads or changes your real Relay data or agent sign-ins. `npm run build:exe` uses the C# compiler that ships with Windows (.NET Framework 4). `npm run build:mac` needs Apple's Command Line Tools and downloads the Node.js that goes into the app. `node scripts/smoke-mac.mjs` then opens the finished app and checks it.

Other scripts: `npm run mcp` starts the MCP server on stdio, `npm run register:mcp` and `npm run unregister:mcp` add or remove the `relay-hub` MCP entry in other apps, and `npm run harvest` indexes other tools' local chats once.

Pushes and pull requests run the tests and a build on Windows and on both kinds of Mac. Pushing a tag `vX.Y.Z` that matches `package.json` builds a draft release with `RelayHub-Setup.exe`, `RelayHub.exe`, `RelayHub-Mac.dmg` and `SHA256SUMS.txt`. The build signs both Windows programs when `RELAY_SIGN_CERT_SHA1` names a code-signing certificate. Without one they are unsigned. See [CHANGELOG.md](CHANGELOG.md) for release notes.

## Not affiliated

Relay Hub is an independent project. It is not affiliated with, endorsed by or sponsored by Anthropic, OpenAI or Google. Claude, ChatGPT, Codex, Gemini and Antigravity are trademarks of their owners. You are responsible for following each provider's terms. The optional browser extension automates the provider's own web page in your browser and is off until you set it up.

## License

Relay Hub is [MIT licensed](LICENSE).
