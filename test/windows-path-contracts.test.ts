import { expect, it, vi } from "vitest";
import { whichBinary } from "../src/cli/global-install.js";
import { envFileLabel } from "../src/config.js";

vi.mock("node:path", async (original) => (await original<typeof import("node:path")>()).win32);
vi.mock("node:os", () => ({ homedir: () => "C:\\Users\\Riley" }));
vi.mock("node:child_process", () => ({
  execFileSync: () => "  \r\nC:\\Program Files\\iii.exe\r\nC:\\other\\iii.exe\r\n",
}));

it("picks the first nonempty program in CRLF output without trimming internal spaces", () => {
  expect(whichBinary("iii")).toBe("C:\\Program Files\\iii.exe");
});

it("abbreviates Windows home paths independent of separator and case", () => {
  expect(envFileLabel("C:\\Users\\Riley\\.agentmemory\\.env")).toBe("~/.agentmemory/.env");
  expect(envFileLabel("c:/users/riley/..notes/.env")).toBe("~/..notes/.env");
});

it("keeps sibling paths, other drives and explicit parent traversals unchanged", () => {
  for (const path of [
    "C:/Users/Riley2/.env", "D:/Users/Riley/.env",
    "C:/Users/Riley/app/../.env", "C:\\Users\\Riley\\app\\..\\.env",
  ]) expect(envFileLabel(path)).toBe(path);
});
