// Builds the static files in dist/: the stylesheet, and view.js with the
// renderer. KaTeX and highlight.js go into chunks that view.js loads only for
// pastes that need them. wrangler runs this before `wrangler dev` and deploys.
import { build } from "esbuild";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";

await rm("dist", { recursive: true, force: true });
await mkdir("dist");

await build({
  entryPoints: ["client/view.js"],
  bundle: true,
  format: "esm",
  splitting: true,
  minify: true,
  target: "es2022",
  outdir: "dist",
  entryNames: "[name]",
  chunkNames: "chunks/[name]-[hash]",
  logLevel: "warning",
});

await copyFile("client/style.css", "dist/style.css");
// Chunk names change with their content, so browsers may keep them.
await writeFile(
  "dist/_headers",
  "/chunks/*\n  Cache-Control: public, max-age=31536000, immutable\n",
);
