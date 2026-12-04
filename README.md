# Papershelf

A Chrome extension that saves research papers in one click and keeps them in a folder on your own computer, with a library and a PDF reader for highlighting.

<p align="center">
  <img src="shots/save.gif" alt="Saving a paper with one click" width="80%">
</p>

## Features

- One-click save from arXiv, etc.
- A library in a local folder.
- A PDF reader with highlights, outline, etc.
- Optional: sync with your own Google Drive, access it on your phone, and ask Claude about the paper.

## Install

Needs Google Chrome 123 or newer on a desktop computer.

```bash
git clone https://github.com/Jn-Huang/papershelf.git
```

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and choose the `papershelf/` folder inside the clone.
3. Pin the Papershelf icon (puzzle-piece menu, then the pin).
4. In the library that opens, click **Choose folder…** and pick a folder such as `Documents/Papers`. Chrome does not allow `Documents`, `Desktop` or `Downloads` themselves.

After a Chrome restart the library shows **Reconnect**. Click it and pick **Allow on every visit**.

Have a coding agent? Ask it to follow [AGENTS.md](AGENTS.md).

## Optional features

- **Google Drive sync.** A copy of the library in your own Drive.
- **Access it on your phone.** The library and reader as a web page, behind Google sign-in.
- **Ask Claude about the paper.** Questions about the open paper, answered by your Claude Code.

Setup and privacy notes are in [docs/](docs/).

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY.md](THIRD_PARTY.md).
