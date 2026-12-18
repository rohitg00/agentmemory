import { describe, expect, it } from "vitest";
import { imageVersion, pinnedRef } from "../scripts/release/status.mjs";

const ours = "d82d75da76a93c84a9be7044c8b8a4b18aa5168a";
const other = "0da38f1d5067a479a6e5c4653de342ba43ca22b2";

describe("release status", () => {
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
