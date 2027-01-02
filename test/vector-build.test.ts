import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const supported = ["linux", "darwin"].includes(process.platform) && ["arm64", "x64"].includes(process.arch);

describe.runIf(supported)("native vector build", () => {
  it.each(["./tool bin/", ""])("resolves compiler prefix %j and headers from the caller", prefix => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "vector-build-")));
    try {
      const trace = join(cwd, "commands");
      const bin = join(cwd, "tool bin");
      mkdirSync(bin);
      copyFileSync("native/vector/build.mjs", join(cwd, "build.mjs"));
      for (const file of ["package.blood", "main.blood", "node_api.h"]) writeFileSync(join(cwd, file), "");
      writeFileSync(join(bin, "blood"), `#!/bin/sh
echo "$1" >> "$TRACE"
echo 'blood 0.0.23'
`, { mode: 0o700 });
      // Stop before loading an addon. CI can verify invocation without a native toolchain.
      writeFileSync(join(bin, "cc"), `#!/bin/sh
printf '%s\\n' "$@" >> "$TRACE"
exit 1
`, { mode: 0o700 });
      const result = spawnSync(process.execPath, ["build.mjs", "blood"], {
        cwd, encoding: "utf8",
        env: { PATH: "tool bin", NODE_INCLUDE_DIR: ".", BLOOD: prefix + "blood", CC: prefix + "cc", TRACE: trace },
      });
      const commands = readFileSync(trace, "utf8").split("\n");
      expect(commands.slice(0, 2), result.stderr).toEqual(["--version", "build"]);
      expect(commands[commands.indexOf("-I") + 1], result.stderr).toBe(cwd);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
