import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { imageVersion, pin, pinnedRef, surfaces } from "../scripts/release/status.mjs";

const ours = "d82d75da76a93c84a9be7044c8b8a4b18aa5168a";
const other = "0da38f1d5067a479a6e5c4653de342ba43ca22b2";

describe("release status", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("publishes only from the release tag", () => {
    const commands = surfaces("1.2.3", "0.1.0").map(({ fix }: { fix: string }) => fix).filter((fix: string) => /npm publish|clawhub/.test(fix));
    expect(commands).toHaveLength(5);
    for (const command of commands) expect(command).toMatch(/^git checkout v1\.2\.3 && /);
  });

  it("publishes the file it tested", () => {
    const fix = (name: string) => surfaces("1.2.3", "0.1.0").find((row: { name: string }) => row.name === name)!.fix;
    expect(fix("@agentmemory/agentmemory")).toContain("--tarball ./agentmemory-agentmemory-1.2.3.tgz && npm publish ./agentmemory-agentmemory-1.2.3.tgz ");
    expect(fix("@agentmemory/fs-watcher")).toContain("filesystem-watcher.mjs ./agentmemory-fs-watcher-1.2.3.tgz && npm publish ./agentmemory-fs-watcher-1.2.3.tgz ");
    expect(fix("@agentmemory/pi")).toContain("npm run plugin:pack:pi && npm publish ./dist/plugins/agentmemory-pi-1.2.3.tgz ");
  });

  it("separates a public catalog entry from one that waits in a pull request", async () => {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const catalog = { name: "Catalog", repo: "someone/catalog", file: "plugin.json", folders: ["plugin"], pr: 7 };
    const entry = `{"url":"https://github.com/rohitg00/agentmemory.git","sha":"${head}"}`;
    const serve = (ref: string) => vi.stubGlobal("fetch", async (url: string) => url.includes(`/${ref}/`) ? new Response(entry) : new Response("", { status: 404 }));
    serve("HEAD");
    expect(await pin(catalog, undefined, "1.2.3")).toMatchObject({ state: "ok", fix: "" });
    serve("refs/pull/7/head");
    expect(await pin(catalog, undefined, "1.2.3")).toMatchObject({ state: "review", fix: "up to date, waits for someone/catalog#7 to merge" });
    serve("nowhere");
    expect(await pin(catalog, undefined, "1.2.3")).toMatchObject({ state: "behind", found: "missing" });
  });

  it("reads our commit from a catalog file that also pins other plugins", () => {
    const catalog = JSON.stringify({ plugins: [
      { name: "first", source: { url: "https://github.com/someone/else.git", sha: other } },
      { name: "agentmemory", source: { url: "https://github.com/rohitg00/agentmemory.git", path: "plugin", sha: ours } },
    ] });
    expect(pinnedRef(catalog)).toBe(ours);
    expect(pinnedRef(`repo: https://github.com/rohitg00/agentmemory\nsha: ${ours}\n`)).toBe(ours);
    expect(pinnedRef(`https://github.com/rohitg00/agentmemory/tree/${ours}/plugin/skills`)).toBe(ours);
  });

  it("reads the ClawHub source commit, which comes before the repository", () => {
    expect(pinnedRef(JSON.stringify({ sourceCommit: ours, sourceRepo: "rohitg00/agentmemory" }))).toBe(ours);
  });

  it("reads a pinned MCP package when there is no commit", () => {
    expect(pinnedRef('{"command":"npx","args":["-y","@agentmemory/mcp@0.9.36"]}')).toBe("v0.9.36");
    expect(pinnedRef('{"command":"npx","args":["-y","@agentmemory/mcp@latest"]}')).toBeUndefined();
  });

  it("finds nothing when a catalog does not list us", () => {
    expect(pinnedRef(`{"url":"https://github.com/someone/else.git","sha":"${other}"}`)).toBeUndefined();
    expect(pinnedRef("")).toBeUndefined();
  });

  it("names the release behind the latest image tag", () => {
    const tags = [{ name: "latest", digest: "b" }, { name: "0.9.38", digest: "c" }, { name: "0.9.37", digest: "b" }];
    expect(imageVersion(tags)).toBe("0.9.37");
    expect(imageVersion([])).toBeUndefined();
  });
});
