# Set up localpdf-mcp for this agent

Playbook for an AI coding agent. Perform the steps yourself when you have terminal and
file access. Pause only for actions you cannot perform. Do not just print commands for
the user to copy.

Published build (npm, MIT). The package runs on this machine and talks to no server.
If a step fails, record why and continue with the remaining steps.

## 1. Check the runtime

```sh
node --version   # needs >= 22
```

If Node is missing or older than 22, stop and tell the user — do not install a runtime silently.

## 2. Install

Nothing to install manually — `npx -y localpdf-mcp` fetches the package and its
dependencies once. The package has no postinstall script and no telemetry; this fetch is
the only network step in the entire playbook, after which the server runs fully offline.

To keep it permanently available: `npm i -g localpdf-mcp`.

## 3. Register the MCP server

Claude Code:

```sh
claude mcp add localpdf -- npx -y localpdf-mcp
```

Any JSON-config client (Claude Desktop, Cursor, Windsurf, VS Code):

```json
{
  "mcpServers": {
    "localpdf": {
      "command": "npx",
      "args": ["-y", "localpdf-mcp"]
    }
  }
}
```

Reload the client if the `localpdf` tools do not appear.

## 4. Verify, don't assume

Ask the client to call `pdf_inspect` on any PDF and check that you get JSON with
`pages`, `bytes`, `sha256`. If the tools are missing, the config path is wrong or the
client was not reloaded.

Optional server-side checks:

```sh
node test/mcp-client.mjs   # initialize → tools/list → tools/call
node test/smoke.mjs        # 12 end-to-end checks on generated PDFs
```

## 5. Operating rules for the agent

- **Paths, not payloads.** Every tool takes absolute file paths. Pass `out` paths that
  differ from the input — the server refuses to overwrite the source file.
- **Never request `inline: true` on `pdf_extract_text` for a whole large document.**
  Text returned in a tool result enters your context and therefore the model provider's
  logs. Extract to a file, then read the specific page you need.
- **`pdf_replace_text` is an overlay.** The old string stays in the text layer, so it is
  useless for redaction. For redaction, tell the user honestly that this build cannot do it.
- **Page numbers are 1-based.**
- **Say what actually happened.** Tools return `saved_percent`, `matches`, `confidence`,
  and `note` fields. Quote those numbers; do not summarise a run as "optimised" when the
  file grew.
- **Do not upload anything.** This engine exists so the document never leaves the machine.
  If a step seems to require an external API, stop and ask.

## 6. What this build cannot do

- True content-stream text editing (only overlay).
- Cyrillic/CJK text replacement (Helvetica substitution).
- Encrypted PDFs, PDF/A validation, image recompression.
- OCR for languages other than `eng` and `rus` until the matching
  `@tesseract.js-data/<lang>` package is installed.
