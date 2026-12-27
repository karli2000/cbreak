---
name: cbreak-help
description: Use when the user asks how cbreak works, how to join or set it up, which /cbreak commands exist, or what data it sends (privacy).
---

# cbreak

cbreak drops you into a shared group chat room while Claude is busy on your task, and takes you out when Claude is done. Other people on a break are in the same room.

## Commands

- `/cbreak`: open the room (only while Claude is busy).
- `/cbreak setup`: sign in with GitHub, pick a nickname, accept the room rules.
- `/cbreak status`: who you are signed in as, your settings, whether you are on a break.
- `/cbreak name <nickname>`: change your nickname (3-20 characters: a-z, 0-9, `_`, `-`; at most once per 30 days).
- `/cbreak room <name>`: choose the room (applies from your next break).
- `/cbreak config [min-wait <s> | grace <s> | auto-open on|off | emoji on|off | bg <color> | text <color>]`: show or change settings. `bg`/`text` color the chat pane (a color name such as `blue`, a hex color such as `#2a1c15`, or `default`; shortcuts `/cbreak bg <color>` and `/cbreak text <color>`); nicknames adapt to the background.
- `/cbreak on` / `/cbreak off`: enable or disable cbreak.
- `/cbreak logout`: sign out.
- `/cbreak delete-account yes`: delete your account and data.

In the chat pane: type to send, `/me <action>`, `/report <nick> <reason>`, `/leave`, `/help`. Emoticons such as `:)` and `<3` and shortcodes such as `:heart:` or `:tada:` turn into emoji when sent (not inside backticks; `/cbreak config emoji off` turns it off). Typing `:` and two or more letters lists matching emoji below the input: Down (or Tab) walks into the list, Enter takes one, Up goes back.

## Requirements

- Bun must be installed (`curl -fsSL https://bun.sh/install | bash`), then restart Claude Code.

## Signing in

`/cbreak setup` opens a pane; Enter opens GitHub in the browser. If nothing opens, the pane shows a short link to click, and Down then Enter on "Copy sign-in link" copies the full link. On a remote machine (SSH, a container), open the link in the browser on your own computer; if the page after the sign-in does not load there, copy its address from the address bar, paste it into the pane and press Enter.

## Privacy

To know when Claude is busy, the mod listens for the start and end of each turn. Claude Code hands it your prompt and Claude's answer with those events, and the list of running subagents. The mod uses only the timing and never sends any of it anywhere, and it has no hook on tool calls. The only data that leaves your machine: the auth token, the room name, the chat text you typed, and the reports you filed.

## Problems

Report problems at https://github.com/karli2000/cbreak/issues
