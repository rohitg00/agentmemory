import { describe, it, expect } from "vitest";
import { rejectedEntityReason } from "../src/functions/graph-entity-name.js";

function classify(names: string[]): Record<string, string | null> {
  return Object.fromEntries(names.map((name) => [name, rejectedEntityReason(name)]));
}

describe("rejectedEntityReason", () => {
  it("rejects identifiers, sentinels, bare numbers and flags", () => {
    const expected: Record<string, string> = {
      "t_544d1c28": "identifier",
      "mem_mu1x3tmb": "identifier",
      "obs_mxnu1q7n_0f3a9c2b7d1e": "identifier",
      "obs_mwgyxxpk_abcdefabcdef": "identifier",
      "import_access_mxnu1q7n_0f3a9c2b7d1e": "identifier",
      "mwgyxxpksuva7a": "identifier",
      "mvz0jfb6mpx8du": "identifier",
      "d79e92bf-1c2d-4e5f-8a9b-0c1d2e3f4a5b": "identifier",
      "5d41402abc4b2a76b9719d911017c592": "identifier",
      "Kanban task t_544d1c28": "identifier",
      "Kanban task (t_544d1c28)": "identifier",
      "see `t_544d1c28`,": "identifier",
      "  t_544d1c28  ": "identifier",
      "SILENT": "sentinel",
      "[SILENT]": "sentinel",
      "[none]": "sentinel",
      "n/a": "sentinel",
      "0.9.8": "number",
      "26.13.0": "number",
      "42": "number",
      "v1.2.3": "number",
      "v1.2.3-rc.1": "number",
      "1.2.3+build.7": "number",
      "1.2.3-rc.1+build.7": "number",
      "--no-spinner": "flag",
      "--no-spinner=true": "flag",
      "XFER_RC=0": "flag",
      "CI=1": "flag",
    };
    expect(classify(Object.keys(expected))).toEqual(expected);
  });

  it("keeps names of real libraries, files, concepts and people", () => {
    const names = [
      "microservices",
      "postgresql16",
      "web3provider",
      "max_tokens",
      "get_messages",
      "exit_code",
      "nf_resnet50",
      "opencv_python3",
      "use_kernel32",
      "cuda_12",
      "x86_64",
      "python3",
      "kiseen1",
      "null",
      "None",
      "noop",
      "C",
      "R",
      "JWT",
      "GPT-4o",
      "v8",
      "2FA",
      "Node.js 22",
      "src/index.ts",
      "./404",
      "404.html",
      "src/t_544d1c28.ts",
      ".",
      "..",
      "E=mc2",
      "心跳",
      "scheduled cron job",
    ];
    const kept = Object.fromEntries(names.map((name) => [name, null]));
    expect(classify(names)).toEqual(kept);
  });

  it("keeps number-shaped file names but not identifiers", () => {
    expect(rejectedEntityReason("404", "file")).toBeNull();
    expect(rejectedEntityReason("1.2.3", "file")).toBeNull();
    expect(rejectedEntityReason("t_544d1c28", "file")).toBe("identifier");
    expect(rejectedEntityReason("404", "concept")).toBe("number");
    expect(rejectedEntityReason("404")).toBe("number");
  });

  it("strips wrapping punctuation the same way as the old regex", () => {
    const oldWrapping = /^[([{<"'`]+|[)\]}>"'`,.;:!?]+$/g;
    const alphabet = "([{<\"'`)]}>,.;:!?ax1_";
    let seed = 1;
    const next = () => (seed = (seed * 48271) % 2147483647);
    const randomWord = () => {
      let word = "";
      for (let j = next() % 6; j > 0; j--) word += alphabet[next() % alphabet.length];
      return word;
    };
    const isId = (name: string) => rejectedEntityReason(name) === "identifier";
    for (let i = 0; i < 5000; i++) {
      const name = `${randomWord()}t_544d1c28${randomWord()}`;
      expect([name, isId(name)]).toEqual([name, isId(name.replace(oldWrapping, ""))]);
    }
  });

  it("classifies long punctuation runs in linear time", () => {
    const name = `${".".repeat(200_000)}a`;
    const start = performance.now();
    expect(rejectedEntityReason(name)).toBeNull();
    // The unanchored regex this replaced took about 14 s here.
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
