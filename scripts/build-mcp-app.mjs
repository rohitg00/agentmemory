import { build } from "esbuild";
import { readFile, writeFile } from "node:fs/promises";

const { outputFiles } = await build({
  entryPoints: ["src/mcp/app/explorer.ts"],
  platform: "browser",
  target: "es2022",
  bundle: true,
  minify: true,
  // The SDK's transport logs entire messages, including recalled memories.
  drop: ["console"],
  write: false,
});
const template = await readFile("src/mcp/app/explorer.html", "utf8");
const script = outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
await writeFile("dist/memory-explorer.html", template.replace("<!-- app -->", () => `<script>${script}</script>`));
