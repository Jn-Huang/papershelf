# Ask Claude about a paper

On macOS, the reader's side panel can have a third tab, **Ask**. Type a question about the open paper and Claude answers in the panel, with math typeset. Select a passage first and **Ask about the selected text** attaches it. **New conversation** starts over; earlier conversations stay saved and are shown whenever the paper is opened. The phone page does not have this tab.

![The Ask tab](../shots/ask.png)

## Setup

You need macOS, Google Chrome, Node.js, and [Claude Code](https://claude.com/claude-code) installed and signed in (run `claude` once). There is no API key; questions count against your Claude plan like any other use of Claude Code.

```bash
node host/install.mjs
```

Then reload the extension (or click **Finish update** in the Ask tab). The script registers a small helper, `host/ask-host.mjs`, that Chrome may start for this extension only. Run it again after moving the project folder or reinstalling Node. Flags (`--papers`, `--claude`, `--target-dir`, `--uninstall`) are listed in [AGENTS.md](../AGENTS.md#phase-4-ask-tab-optional-macos-only).

## What Claude is given

The paper's text, converted once per paper: from arXiv's HTML version when there is one (equations arrive as LaTeX), otherwise from the PDF page by page. Claude can also open pages of the PDF itself when a question depends on a figure or table. It runs with one tool, reading files, confined to that paper's own folder, and without your Claude Code settings, plugins or connectors.

Asking sends the paper's text, your question and any pages Claude opens to Anthropic, the same as using Claude Code on that PDF yourself. Nothing is sent until you ask.

## Where it is kept

| Place | What |
| --- | --- |
| `Chats/<paper name>.md` in your papers folder | Every conversation about the paper, readable in any editor |
| `~/Library/Application Support/Papershelf/ask/<paper>/` | The paper's text, a link to its PDF, and the conversations as data |
| `~/Library/Application Support/Papershelf/config.json` | Model (`claude-opus-5-5` by default), effort, papers folder |

`node host/install.mjs --uninstall` removes the registration and keeps the conversations.
