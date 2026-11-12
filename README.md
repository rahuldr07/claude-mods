# team-mods

Claude Code mods for the team.

| Mod | What it does |
|---|---|
| **prompt-enhancer** (Prompt Coach) | Scores your prompt as you type and rewrites it on request |

## Install

You need read access to this repo, the GitHub CLI signed in (`gh auth login`), and a recent Claude Code (`claude update`).

```bash
claude plugin marketplace add rahuldr07/claude-mods
claude plugin install prompt-enhancer@team-mods
```

Then start a new Claude session. Inside Claude, `/plugin` does the same.

Update later with `claude plugin update prompt-enhancer@team-mods`.
Remove with `claude plugin uninstall prompt-enhancer@team-mods`.

## Prompt Coach in one minute

**While you type**, a line above the prompt box shows a score and up to 3 hints (which file? what should happen instead? how do we know it's done?). It hides once the prompt scores 80.

**To rewrite**, start or end your prompt with a trigger:

| Trigger | Does | Model |
|---|---|---|
| `++ your request` | Quick rewrite, shaped for bug / feature / UI / question / review | Sonnet |
| `+++ your request` | Deep rewrite: approaches, edge cases, test plan | Opus |
| `++? your request` | Asks one question first (with up to 3 choices when it finds some), then rewrites | Sonnet |
| `++short your request` | Only tightens the wording | Haiku |
| `your request ++` | Same, written at the end: it rewrites when you pause typing or press Enter. Works with `+++`, `++?`, `++short` too | |

The raw `++` message is never sent to Claude, so a prompt that really ends in ` ++` (say "I know C ++") is taken as a trigger. To send it as typed, add the ` ++` again and press Enter; the second time it goes through. The trailing form can be switched off in the plugin's options (a leading `++` always works).

The rewrite opens in a preview pane: **a** accept · **e** edit · **r** regenerate · **u** undo · **x** close. Only one rewrite runs at a time.

**What a rewrite sends to the model**, besides your words:

- the git branch name and the names of changed files (for a review, the risky ones are called out: migrations, auth, lockfiles, anything under `secrets/`)
- files your request mentions, and recent commit subjects that touch them
- the last error or failing test output in the session
- the project's test, lint and build script names
- CLAUDE.md rules that match the request

It reads no file contents other than `package.json` and CLAUDE.md. Files such as `.env`, keys and credentials are never named, output from commands that read them is skipped, and token-looking values are redacted. Nothing is fetched from the network.

**It learns on your machine only**: shorthand you expand by hand twice joins your glossary, and sections you keep deleting stop being added.

### Commands

- `/coach on | off | status | reset | help`
- `/coach glossary add <alias> = <meaning>`, `list`, `remove <alias>`
- `/enhance <text>`, `/enhance show`, `/enhance undo`

### Good to know

- Each rewrite uses a little of your own Claude usage; `+++` uses Opus.
- The hint band and pane show in the terminal and the desktop app, not in VS Code or on mobile. On a narrow window the draft goes straight into the prompt box instead of the pane.
- Models and the trailing trigger can be changed in the plugin's options (`claude plugin configure prompt-enhancer@team-mods`).

## For maintainers

```bash
claude plugin test plugins/prompt-enhancer
claude plugin validate plugins/prompt-enhancer
claude plugin validate .
```

`plugins/*/.claude-plugin/types/` holds the mod API typings and is not in git. Tests and validation run without it; for type hints in an editor, copy that folder from any mod Claude Code has loaded on your machine (for example `~/.claude/mods/<name>/.claude-plugin/types/`).

Bump `version` in `plugins/prompt-enhancer/.claude-plugin/plugin.json` with every change, then push; teammates get it with `claude plugin update`.
