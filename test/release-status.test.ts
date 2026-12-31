import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import convex from "../integrations/convex/package.json";
import { check, imageVersion, pin, pinnedRef, surfaces } from "../scripts/release/status.mjs";

vi.mock("node:fs", { spy: true });

const ours = "d82d75da76a93c84a9be7044c8b8a4b18aa5168a";
const other = "0da38f1d5067a479a6e5c4653de342ba43ca22b2";

describe("release status", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("publishes only the files of the release tag", () => {
    const commands = surfaces("1.2.3", "0.1.0").map(({ fix }: { fix: string }) => fix).filter((fix: string) => /npm publish|clawhub/.test(fix));
    expect(commands).toHaveLength(5);
    for (const command of commands.filter((fix: string) => fix.includes("npm pack"))) expect(command).toContain("npm pack --pack-destination . ");
    for (const command of commands) expect(command).toMatch(/^git checkout v1\.2\.3 && ! git status --porcelain \| grep \. && /);
  });

  it("publishes the file it tested", () => {
    const fix = (name: string) => surfaces("1.2.3", "0.1.0").find((row: { name: string }) => row.name === name)!.fix;
    expect(fix("@agentmemory/agentmemory")).toContain("--tarball ./agentmemory-agentmemory-1.2.3.tgz && npm publish ./agentmemory-agentmemory-1.2.3.tgz ");
    expect(fix("@agentmemory/mcp")).toContain("--mcp-tarball ./agentmemory-mcp-1.2.3.tgz && npm publish ./agentmemory-mcp-1.2.3.tgz ");
    expect(fix("@agentmemory/fs-watcher")).toContain("filesystem-watcher.mjs ./agentmemory-fs-watcher-1.2.3.tgz && npm publish ./agentmemory-fs-watcher-1.2.3.tgz ");
    expect(fix("@agentmemory/pi")).toContain("pi.mjs ./dist/plugins/agentmemory-pi-1.2.3.tgz && npm publish ./dist/plugins/agentmemory-pi-1.2.3.tgz ");
  });

  it("tests the MCP package with the main package that npm serves", () => {
    const mcp = surfaces("1.2.3", "0.1.0").find((row: { name: string }) => row.name === "@agentmemory/mcp")!.fix;
    expect(mcp).toContain("npm pack --pack-destination . @agentmemory/agentmemory@1.2.3 ./packages/mcp && npm run release:gate -- --only mcp --tarball ./agentmemory-agentmemory-1.2.3.tgz ");
  });

  it("moves the latest tag when npm already has the version", async () => {
    const mcp = surfaces("1.2.3", "0.1.0").find((row: { name: string }) => row.name === "@agentmemory/mcp")!;
    const serve = (...versions: string[]) => vi.stubGlobal("fetch", async (url: string) =>
      versions.some((version) => url.endsWith(`/@agentmemory/mcp/${version}`)) ? new Response('{"version":"1.2.2"}') : new Response("", { status: 404 }));
    serve("latest");
    expect(await check(mcp, "1.2.3")).toEqual({ name: mcp.name, state: "behind", found: "1.2.2", fix: mcp.fix });
    serve("latest", "1.2.3");
    expect(await check(mcp, "1.2.3")).toMatchObject({ state: "behind", found: "1.2.2", fix: expect.stringMatching(/npm dist-tag add @agentmemory\/mcp@1\.2\.3 latest$/) });
  });

  it("never moves a public place back to the version of an old checkout", async () => {
    const row = { name: "npm", fix: "publish", diagnose: async () => "move the tag back" };
    expect(await check({ ...row, find: async () => "1.10.0" }, "1.9.0")).toEqual({ name: "npm", state: "behind", found: "1.10.0", fix: "this checkout is older, so update it first" });
    expect(await check({ ...row, diagnose: undefined, find: async () => undefined }, "1.9.0")).toMatchObject({ found: "missing", fix: "publish" });
  });

  it("isolates a malformed MCP manifest to the registry check", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const file = resolve("packages/mcp/package.json");
    const read = vi.mocked(readFileSync);
    read.mockImplementation((path, options) => path === file ? "{" : actual.readFileSync(path, options));
    try {
      const rows = surfaces("1.2.3", "0.1.0");
      expect(rows.some((row: { name: string }) => row.name === "@agentmemory/agentmemory")).toBe(true);
      const registry = rows.find((row: { name: string }) => row.name === "MCP Registry")!;
      await expect(registry.find()).rejects.toThrow(SyntaxError);
    } finally {
      read.mockRestore();
    }
  });

  it("requires the active MCP Registry release to install the matching npm package over stdio", async () => {
    const registry = surfaces("1.2.3", "0.1.0").find((row: { name: string }) => row.name === "MCP Registry")!;
    const pkg = { registryType: "npm", identifier: "@agentmemory/mcp", version: "1.2.3", transport: { type: "stdio" } };
    const server = { name: "io.github.rohitg00/agentmemory", version: pkg.version, packages: [pkg] };
    const serve = (entry = server, status = "active", isLatest = true) => vi.stubGlobal("fetch", vi.fn(async () =>
      Response.json({ server: entry, _meta: { "io.modelcontextprotocol.registry/official": { status, isLatest } } })));
    serve();
    expect(await check(registry, "1.2.3")).toMatchObject({ state: "ok", found: "1.2.3" });
    expect(fetch).toHaveBeenCalledWith("https://registry.modelcontextprotocol.io/v0.1/servers/io.github.rohitg00%2Fagentmemory/versions/latest", expect.anything());
    expect(await check(registry, "1.2.4")).toMatchObject({ state: "behind", found: "1.2.3" });
    serve({ ...server, name: "io.github.other/agentmemory" });
    expect(await check(registry, "1.2.3")).toMatchObject({ state: "behind", found: "wrong server" });
    for (const override of [{ version: "1.2.2" }, { identifier: "@other/mcp" }, { registryType: "oci" }, { transport: { type: "streamable-http" } }]) {
      serve({ ...server, packages: [{ ...pkg, ...override }] });
      expect(await check(registry, "1.2.3")).toMatchObject({ state: "behind", found: "package mismatch" });
    }
    serve(server, "deprecated");
    expect(await check(registry, "1.2.3")).toMatchObject({ state: "behind" });
    serve(server, "active", false);
    expect(await check(registry, "1.2.3")).toMatchObject({ state: "behind" });
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    expect(await check(registry, "1.2.3")).toMatchObject({ state: "behind", found: "missing" });
  });

  it("checks Convex against its own manifest without suggesting a server publish or rollback", async () => {
    const row = surfaces("1.2.3", "9.8.7").find((entry: { name: string }) => entry.name === convex.name)!;
    const serve = (version?: string) => vi.stubGlobal("fetch", vi.fn(async () =>
      version ? Response.json({ version }) : new Response(null, { status: 404 })));
    serve(convex.version);
    expect(await check(row, "1.2.3")).toEqual({ name: convex.name, state: "ok", found: convex.version, fix: "" });
    expect(fetch).toHaveBeenCalledWith(`https://registry.npmjs.org/${convex.name}/latest`, expect.anything());
    for (const version of ["0.0.0", "999.0.0", undefined]) {
      serve(version);
      const result = await check(row, "1.2.3");
      expect(result).toMatchObject({ state: "behind", found: version ?? "missing" });
      expect(result.fix).toContain(`${convex.name}@${convex.version}`);
      expect(result.fix).not.toMatch(/npm publish|npm dist-tag|git checkout/);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("checks the latest Orca plugin version independently of the repository tag", async () => {
    const orca = surfaces("1.2.3", "0.1.0").find((row: { name: string }) => row.name === "Orca directory")!;
    const serve = (versions: string[]) => vi.stubGlobal("fetch", async () => Response.json({
      plugins: [
        { id: "someone.agentmemory", releases: [{ version: orca.want }] },
        { id: "rohitg00.agentmemory", source: { ref: "v1.2.3" }, releases: versions.map((version) => ({ version })) },
      ],
    }));
    serve([orca.want, "0.0.1"]);
    expect(await check(orca, "1.2.3")).toMatchObject({ state: "ok", found: orca.want });
    serve(["0.0.1"]);
    expect(await check(orca, "1.2.3")).toMatchObject({ state: "behind", found: "0.0.1" });
    serve([]);
    expect(await check(orca, "1.2.3")).toMatchObject({ state: "behind", found: "missing" });
  });

  it("reports a held Orca update while the previous version remains listed", async () => {
    const orca = surfaces("1.2.3", "0.1.0").find((row: { name: string }) => row.name === "Orca directory")!;
    const update = { ref: "v1.2.3", reasons: [{ category: "under-review", detail: "code, update" }] };
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({ plugins: [{ id: "rohitg00.agentmemory", releases: [{ version: "0.0.1" }] }] }))
      .mockResolvedValueOnce(Response.json({ repos: { "rohitg00/agentmemory": { state: "listed", update } } }));
    vi.stubGlobal("fetch", request);
    expect(await check(orca, "1.2.3")).toMatchObject({
      state: "behind", found: "0.0.1", fix: expect.stringMatching(/update.*under-review/),
    });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("explains Orca indexer failures without mistaking a locked release for a listing", async () => {
    const orca = surfaces("1.2.3", "0.1.0").find((row: { name: string }) => row.name === "Orca directory")!;
    const files: Record<string, unknown> = {
      "orca-catalog.json": { plugins: [] },
      "status.json": { repos: {} },
      "releases.lock.json": { [`rohitg00.agentmemory@${orca.want}`]: { commit: ours } },
    };
    const request = vi.fn(async (url: string) => Response.json(files[url.split("/").at(-1)!]));
    vi.stubGlobal("fetch", request);
    expect(await check(orca, "1.2.3")).toMatchObject({
      state: "behind", found: "missing", fix: expect.stringContaining("reindex"),
    });

    files["releases.lock.json"] = { [`other.agentmemory@${orca.want}`]: { commit: other }, "rohitg00.agentmemory@0.0.1": { commit: ours } };
    expect((await check(orca, "1.2.3")).fix).toBe(orca.fix);

    files["status.json"] = { repos: { "rohitg00/agentmemory": { state: "rejected", ref: "v1.2.3", reasons: [{ category: "fetch-failed" }] } } };
    request.mockClear();
    expect(await check(orca, "1.2.3")).toMatchObject({
      state: "behind", found: "missing", fix: expect.stringContaining("fetch-failed"),
    });
    expect(request).toHaveBeenCalledTimes(2);

    request.mockImplementationOnce(async () => Response.json(files["orca-catalog.json"]));
    request.mockImplementationOnce(async () => new Response("invalid JSON"));
    expect(await check(orca, "1.2.3")).toMatchObject({ state: "behind", found: "missing", fix: orca.fix });

    files["orca-catalog.json"] = { plugins: [{ id: "rohitg00.agentmemory", releases: [{ version: orca.want }] }] };
    request.mockClear();
    expect(await check(orca, "1.2.3")).toMatchObject({ state: "ok", fix: "" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("keeps the advice for the Docker kit when it has a newer engine", async () => {
    const kit = surfaces("1.2.3", "0.1.0").find((row: { name: string }) => row.name === "Docker kit engine")!;
    vi.stubGlobal("fetch", async () => new Response("ARG III_VERSION=0.2.0\n"));
    expect(await check(kit, "1.2.3")).toEqual({ name: kit.name, state: "behind", found: "0.2.0", fix: kit.fix });
  });

  it("separates a public catalog entry from one that waits in a pull request", async () => {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"; // Every file changed since this one.
    const catalog = { name: "Catalog", repo: "someone/catalog", file: "plugin.json", folders: ["plugin"], pr: 7 };
    const serve = (ref: string, sha = head) => vi.stubGlobal("fetch", async (url: string) =>
      url.includes(`/${ref}/`) ? new Response(`{"url":"https://github.com/rohitg00/agentmemory.git","sha":"${sha}"}`) : new Response("", { status: 404 }));
    serve("HEAD");
    expect(await pin(catalog, undefined, "1.2.3")).toMatchObject({ state: "ok", fix: "" });
    serve("HEAD", emptyTree);
    expect(await pin(catalog, undefined, "1.2.3")).toMatchObject({ state: "older", fix: expect.stringContaining("in someone/catalog") });
    serve("refs/pull/7/head");
    expect(await pin(catalog, undefined, "1.2.3")).toMatchObject({ state: "review", fix: "up to date, waits for someone/catalog#7 to merge" });
    serve("refs/pull/7/head", emptyTree);
    expect(await pin(catalog, undefined, "1.2.3")).toMatchObject({ state: "review", fix: expect.stringContaining("in someone/catalog#7") });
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

  it("checks and publishes the same owner-qualified ClawHub package", async () => {
    const surface = surfaces("1.2.3", "0.1.0").find((row: { name: string }) => row.name === "ClawHub plugin")!;
    const request = vi.fn(async () => Response.json({ package: { latestVersion: "1.2.3" } }));
    vi.stubGlobal("fetch", request);
    expect(await surface.find()).toBe("1.2.3");
    expect(request).toHaveBeenCalledWith(
      "https://clawhub.ai/api/v1/packages/%40agentmemory%2Fagentmemory", expect.anything(),
    );
    expect(surface.fix).toContain("--owner agentmemory ");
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
