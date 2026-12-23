# Security

## Supported versions

Only the latest 0.8.x release gets security fixes. Builds before 0.8.0 have known security issues. Please update.

| Version | Supported |
| --- | --- |
| 0.8.x | Yes |
| 0.7.x and older | No |

## Reporting a vulnerability

Please report privately. Do not open a public issue.

1. Open the repository's **Security** tab.
2. Choose **Report a vulnerability**. This creates a private advisory that only the maintainers can see.

If that button is not there, open an issue that says only that you have a security report, and wait for a maintainer to contact you. Do not put any details in the issue.

Include the Relay version, what you did and what happened. Remove personal data and API keys from anything you attach.

## How Relay protects your data

- The server listens on `127.0.0.1` only. It cannot be reached from other computers.
- Requests with a `Host` header other than `127.0.0.1`, `localhost` or `[::1]` are refused. This blocks DNS-rebinding attacks from web pages.
- API requests from any other web origin are refused, including other local web apps on a different port.
- Every API request needs this install's access key (`auth-token` in the data folder). The desktop window signs in by itself and keeps an HttpOnly, SameSite=Strict session cookie. A window opened any other way shows a locked page.
- The access key is kept out of the log and out of bug reports. Sign-in links are removed from anything Relay logs or hands to an agent.
- The browser extension uses a separate pairing code. It only unlocks the Web Bridge routes, and those routes only accept browser-extension origins, not the chat pages themselves. The extension sends the code only to a local port that has answered as Relay.
- The UI is served with a strict Content-Security-Policy: scripts only from Relay itself, no inline scripts, no framing. Fonts and scripts ship with the app, so the window loads nothing from the internet.
- Sign-in happens on each provider's own website. Relay never sees your password.
- Installing Relay changes no other app. The `relay-hub` MCP entry is added only to apps you choose, and uninstalling removes it.
- Reading, reverting or patching files is limited to folders that are the workspace of a Relay thread.
- Updates come only from `kim-gihyun/Relay-Hub` on GitHub. The repository is fixed in the code and cannot be changed through settings or the API. Relay downloads `RelayHub-Setup.exe` and `SHA256SUMS.txt` from the release and runs the installer only if its SHA-256 matches. A release without `SHA256SUMS.txt` is never installed automatically.
- API keys in `config.json` are encrypted. Known secret formats are removed from logs and, by default, from handoffs.

## Known limitations

- **The programs are not code-signed yet.** Windows SmartScreen will warn when you run them. Check the SHA-256 of a download against `SHA256SUMS.txt` (see the [README](README.md)). The build can sign both programs, but the project has no code-signing certificate yet.
- **A checksum is not a signature.** It catches a broken or swapped download. It does not protect you if the GitHub account or release itself is compromised, because the checksum file comes from the same place.
- **The Mac app is not notarized.** It carries no Apple developer signature, so macOS blocks its first start and you have to allow it once. Check its SHA-256 first. On a Mac, Relay downloads and checks an update, but you replace the app yourself.
- **Other programs running as you are out of scope.** Malware running under your account can read the data folder, the access key and the key that encrypts API keys.
- **The sign-in link is stored by the browser that opens it.** The desktop window keeps its history in Relay's own folder. If Relay has to fall back to your default browser, the link with the access key is saved in that browser's history, and a browser that syncs history may copy it to your other devices. The key only works on this computer.
- **Bypass mode lets an agent run commands.** The **Bypass All** permission mode starts the agent CLI with its own approval checks turned off. The agent can then edit files and run any command in the workspace without asking. Use it only in folders you can afford to lose and with prompts you trust.
- **A project's git filters still run.** Relay switches off hooks, monitors and diff programs set in a project's own `.git/config`, but not `filter` programs, because Git LFS needs them. Check that file before opening a project from someone you do not trust.
- **Secret scrubbing is best effort.** It matches common formats. It cannot catch every secret.
- **Agents connected through MCP are trusted.** Any app with the `relay-hub` MCP entry can read Relay threads, memories and the chats Relay has indexed from other tools.
- **The browser extension is experimental.** It depends on the providers' web pages and can break when they change.
