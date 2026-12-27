import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerCompressFileFunction } from "../src/functions/compress-file.js";
import { mockSdk } from "./helpers/mocks.js";

describe("file compression on disk", () => {
  let root: string;
  let filePath: string;
  const summarize = vi.fn<() => Promise<string>>();
  const sdk = mockSdk({ looseTrigger: true });
  registerCompressFileFunction(sdk as never, { get: async () => null, set: async () => {} } as never, {
    name: "fixture", summarize,
  } as never);
  const compress = () => sdk.trigger("mem::compress-file", { filePath });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "am-md-"));
    filePath = join(root, "doc.md");
    vi.stubEnv("AGENTMEMORY_IMPORT_ROOT", root);
    summarize.mockReset().mockResolvedValue("Short");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("refuses invalid UTF-8 before sending any bytes to a model", async () => {
    const data = Buffer.concat([Buffer.from("Longer text "), Buffer.from([0x80])]);
    await writeFile(filePath, data);
    expect(await compress()).toMatchObject({ success: false, error: expect.stringMatching(/UTF-8/) });
    expect(summarize).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual(["doc.md"]);
    expect(await readFile(filePath)).toEqual(data);
  });

  it("checks the exact bytes when a replacement character changes to invalid UTF-8", async () => {
    await writeFile(filePath, "Longer text \uFFFD");
    const changed = Buffer.concat([Buffer.from("Longer text "), Buffer.from([0x81])]);
    summarize.mockImplementationOnce(async () => { await writeFile(filePath, changed); return "Short"; });
    expect(await compress()).toMatchObject({ success: false, error: expect.stringMatching(/changed/) });
    expect(await readdir(root)).toEqual(["doc.md"]);
    expect(await readFile(filePath)).toEqual(changed);
  });

  it("leaves a different file at the same path alone even when its bytes match", async () => {
    const other = join(root, "replacement.md");
    await writeFile(filePath, "Longer original");
    await writeFile(other, "Longer original");
    summarize.mockImplementationOnce(async () => { await rename(other, filePath); return "Short"; });
    expect(await compress()).toMatchObject({ success: false, error: expect.stringMatching(/changed/) });
    expect(await readdir(root)).toEqual(["doc.md"]);
    expect(await readFile(filePath, "utf8")).toBe("Longer original");
  });

  it("keeps a byte-exact backup including BOM, CRLF and non-ASCII text", async () => {
    const data = Buffer.from("\uFEFFLonger text\r\n文字\r\n");
    await writeFile(filePath, data);
    expect(await compress()).toMatchObject({ success: true });
    expect(await readFile(join(root, "doc.original.md"))).toEqual(data);
  });
});
