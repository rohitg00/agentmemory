import { build } from "esbuild";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";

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
const require = createRequire(import.meta.url);
async function font(family) {
  const file = path => require.resolve(`@fontsource-variable/${family}/${path}`);
  const bytes = await readFile(file(`files/${family}-latin-wght-normal.woff2`));
  const license = await readFile(file("LICENSE"), "utf8");
  return `/* ${license} */
    @font-face { font-family: ${family}; font-weight: 100 900; font-display: swap;
      src: url(data:font/woff2;base64,${bytes.toString("base64")}) format("woff2"); }`;
}

const [template, style, logo, sans, mono] = await Promise.all([
  readFile("src/mcp/app/explorer.html", "utf8"),
  readFile("src/mcp/app/explorer.css", "utf8"),
  readFile("website/public/icon.svg", "utf8"),
  font("geist"),
  font("geist-mono"),
]);
const script = outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const html = template
  .replace("<!-- logo -->", () => logo)
  .replace("<!-- styles -->", () => `<style>${sans}${mono}${style}</style>`)
  .replace("<!-- app -->", () => `<script>${script}</script>`);
await writeFile("dist/memory-explorer.html", html);
