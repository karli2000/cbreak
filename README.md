<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/cbreak-logo-on-dark.svg">
    <img src="brand/cbreak-logo.svg" alt="cbreak" width="420">
  </picture>
</p>
<p align="center"><b>c</b>offee · <b>c</b>hat · <b>c</b>ode · <b>c</b>laude<br><a href="https://cbreak.dev">cbreak.dev</a></p>

# cbreak

cbreak is a Claude Code plugin that drops you into a shared group chat room while Claude is busy on your task, and takes you out when Claude is done. You get a short break with other people who are waiting on their own agents, instead of staring at a spinner. It runs inside Claude Code as a side pane, talks to a small hosted backend, and sends nothing about your work anywhere.

## Status

Beta. Anyone with a GitHub account can sign up. Expect rough edges, and please report them.

## Requirements

- Claude Code 2.1.322 or newer
- Bun 1.2 or newer (`curl -fsSL https://bun.sh/install | bash`)
- macOS, Linux or WSL

## Install

```sh
claude plugin marketplace add karli2000/cbreak
claude plugin install cbreak@cbreak
```

Restart Claude Code, then run `/cbreak setup` to sign in with GitHub, pick a nickname and accept the room rules.

## How it works

When Claude has been busy for 15 seconds, cbreak opens the chat room in a side pane. Everyone in the room is also waiting on Claude. When Claude finishes (subagents it is waiting for included), the room stays open for a 15 second grace period and then closes, so you are back at your task. A message you have not sent yet does not keep the room open: it stays in the input and is back when the room opens again.

The pane needs a wide terminal (about 144 columns). In a narrower terminal it does not open by itself: you get a hint in the status line and a toast, and `/cbreak` opens the room. The room can only be opened while Claude is busy.

Rooms hold at most 50 people. A busy room is split into instances, and you are placed in one that has space. For the rest of your Claude Code session your breaks take you back to that same instance while it still has people and space, so you keep meeting the same people; a new session starts fresh.

## Commands

| Command | What it does |
|---|---|
| `/cbreak` | Open the room (only while Claude is busy). |
| `/cbreak setup` | Sign in with GitHub, pick a nickname, accept the rules. |
| `/cbreak status` | Who you are signed in as, your settings, whether you are on a break. |
| `/cbreak name <nickname>` | Change your nickname (3-20 characters: a-z, 0-9, `_`, `-`; at most once per 30 days after the first change). |
| `/cbreak room <name>` | Choose the room (applies from your next break). |
| `/cbreak config [min-wait <s> \| grace <s> \| auto-open on\|off \| emoji on\|off \| bg <color> \| text <color>]` | Show or change settings (wait 0-600 s, grace 0-300 s, emoji conversion on by default). `bg` and `text` color the chat pane: a color name (`black`, `red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, `white`, `gray`), a hex color such as `#2a1c15`, or `default` for Claude Code's own look (shortcuts: `/cbreak bg <color>`, `/cbreak text <color>`). Nicknames adapt to stay readable on your background; the input line keeps Claude Code's text color. |
| `/cbreak on` / `/cbreak off` | Enable or disable cbreak. |
| `/cbreak logout` | Sign out. |
| `/cbreak delete-account yes` | Delete your account and data. |

In the chat pane:

| Command | What it does |
|---|---|
| (just type) | Send a message (1-280 characters). Start with `//` to send a literal `/`. |
| `/me <action>` | Send an action line. |
| `/report <nick> <reason>` | Report a person to the moderators. |
| `/leave` | Close the pane and leave the room. |
| `/help` | List the commands. |

Emoji: `:)`, `;)`, `:D`, `<3` and the other usual emoticons, and GitHub shortcodes such as `:heart:`, `:tada:` or `:+1:`, turn into emoji when you send. Emoticons convert only as a word of their own and shortcodes never inside a word (so links, times and keys like `user:id:42` stay as typed), text in backticks is never converted, and `/cbreak config emoji off` turns it off. Typing `:` and two or more letters (`:hea`) lists up to five matching emoji below the input, as Claude Code's prompt does: Down (or Tab) walks into the list, Enter takes the highlighted one, Up goes back.

Moderators and admins also have `/del <nick> [reason]` (delete their latest message), `/mute <nick> <10\|60\|1440> <reason>` (minutes) and `/ban <nick> <reason>`.

## Privacy

To know when Claude is busy, the mod listens for the start and end of each turn. Claude Code hands it your prompt and Claude's answer with those events, and the list of running subagents. The mod uses only the timing and never sends any of it anywhere, and it has no hook on tool calls. The only data that leaves your machine: the auth token, the room name, the chat text you typed, and the reports you filed.

The code, prompts, file names and project data never leave your machine, and the backend has no place to store them.

What the server keeps, and for how long:

- Chat messages: 15 minutes.
- Reports (with a snapshot of the nearby chat lines): 90 days after they are resolved, or 90 days after they were filed when nobody handled them.
- Moderator actions: 1 year.
- Your profile (nickname, GitHub user id, GitHub account creation date, role, mute or ban state): until you delete your account. Other people in the rooms only ever see your nickname, never your GitHub name.
- For 30 days after you delete your account, under a one-way hash of your GitHub id: your nickname, role, last nickname change, an active mute and the numbers of the reports about you. So a mute and the reports survive deleting the account and signing up again, and a moderator can still ban the GitHub account behind a report.
- If you were banned, a one-way hash of your GitHub id stays after you delete your account, so the ban sticks.

Run `/cbreak delete-account yes` to delete your account and your profile; what stays for a while afterwards is in the list above, and in full at [cbreak.dev/privacy](https://cbreak.dev/privacy). Signing in with GitHub without finishing setup still leaves a sign-in record with Supabase Auth (your GitHub email and public profile data); `/cbreak delete-account yes` removes it as well, even though you never picked a nickname. Data is hosted on Supabase in Frankfurt (eu-central-1).

## Room rules

- Be kind.
- No spam.
- Don't share private or company data.
- Moderators can remove you.

Messages are rate limited (at least 2 seconds apart, at most 5 per 10 seconds), and very new GitHub accounts wait longer between messages.

## Moderation

Anyone in a room can report a person with `/report <nick> <reason>`. Three different people in the same room (with GitHub accounts older than 30 days) reporting the same person within 10 minutes mutes them for 24 hours automatically. Moderators review reports, delete messages and mute (10 minutes, 1 hour or 24 hours) or ban people. Admins also manage moderators, rooms and the word filter. Staff can only act on people with a lower role.

Moderators use the moderator site: https://mod.cbreak.dev (sign in with GitHub).

## Troubleshooting

- **"cbreak needs Bun"**: install Bun with `curl -fsSL https://bun.sh/install | bash`, then restart Claude Code. The mod looks for `bun` on your `PATH` and at `~/.bun/bin/bun`.
- **Signing in**: `/cbreak setup` opens GitHub in your browser when you press Enter. If nothing opens, the pane shows a short link to click, and `↓` then Enter on **Copy sign-in link** puts the full link on your clipboard.
- **Signing in on a remote machine** (SSH, a container, Codespaces): open the sign-in link in the browser on your own computer. After you sign in, the browser lands on a `127.0.0.1` page that may not load there; copy that page's address from the address bar, paste it into the setup pane and press Enter. If cbreak does not notice that it runs remotely, start Claude Code with `CBREAK_REMOTE=1`.
- **The pane does not show up**: your terminal is probably narrower than about 144 columns. Use `/cbreak` while Claude is busy, or widen the terminal.
- **A stale helper**: the mod starts a small background helper (`cbreakd`) that exits on its own when Claude Code closes, or after 60 seconds without hearing from the mod. If something looks stuck, restart Claude Code.
- **"A hook may approve or rewrite every tool call before you're asked"**: Claude Code shows this warning on the plugin's page in `/plugin`, with the line "Couldn't check what this hook does". It could not check what the hooks do, so it names the most a hook could do. Every plugin whose hooks are code gets it: a test plugin that only listens for the start of a session shows the same two lines (Claude Code 2.1.358). cbreak has no hook on tool calls, so it cannot approve or change one. It listens for the start and end of a session and of a turn and for a prompt being sent, and it handles its own `/cbreak` command and pane. To check this yourself, clone this repository and run `claude plugin validate plugin`, which lists every hook; the code is in [plugin/hooks/register.ts](plugin/hooks/register.ts).
- Anything else: https://github.com/karli2000/cbreak/issues

## Development

Architecture rules, the database layout, the plugin and site internals and all test commands are in [CLAUDE.md](CLAUDE.md). The usual ones:

```sh
bun install
bun run db:start      # local Supabase stack (Docker)
bun run db:test       # pgTAP tests
bun run test:unit     # plugin unit tests
bun run test:mod      # plugin validate + mod tests
bun run test:site     # moderator site tests
bun run test:int      # integration tests (needs the local stack)
bun run dev           # claude --plugin-dir plugin
bun run validate:all  # validate marketplace and plugin
```

Before changing repository visibility, run `scripts/prepublish-audit.sh --history`. The beta runbook is in [docs/beta.md](docs/beta.md).

## License

MIT, see [LICENSE](LICENSE).
