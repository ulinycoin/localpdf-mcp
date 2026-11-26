/**
 * pdfjs-dist v6 uses Promise.withResolvers (Node 22+) and dies on Node 20 with a
 * stack trace inside its own bundle. Fail here instead, before any import of the engine.
 */
const [major] = process.versions.node.split('.').map(Number);
if (major < 22) {
  console.error(
    `[localpdf-mcp] Node 22 or newer is required, found ${process.versions.node}. ` +
      'pdfjs-dist needs Promise.withResolvers. Install Node 22+ and run again.',
  );
  process.exit(78);
}
