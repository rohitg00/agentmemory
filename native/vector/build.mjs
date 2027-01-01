import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import assert from "node:assert/strict";

const backend = process.argv[2];
assert(["rust", "blood", "cuda"].includes(backend), "Usage: node native/vector/build.mjs rust|blood|cuda");
const { arch, platform } = process;
assert(["linux", "darwin"].includes(platform) && ["arm64", "x64"].includes(arch),
  "Native vector builds support macOS and Linux on arm64 and x64");
if (backend === "cuda") assert.equal(platform, "linux", "CUDA scoring requires Linux x64 or arm64");
const root = dirname(fileURLToPath(import.meta.url));
const headers = resolve(process.env.NODE_INCLUDE_DIR || join(dirname(process.execPath), "../include/node"));
assert(existsSync(join(headers, "node_api.h")), "Set NODE_INCLUDE_DIR to the folder containing node_api.h");
const dest = join(root, "dist");
mkdirSync(dest, { recursive: true });
const cwd = mkdtempSync(join(dest, "build-"));
// Resolve caller-relative paths before the compiler switches to the scratch directory.
const env = { ...process.env };
if (env.PATH !== undefined) env.PATH = env.PATH.split(delimiter).map(dir => resolve(dir)).join(delimiter);
const run = (tool, args, stdio = "inherit") =>
  execFileSync(tool.includes("/") ? resolve(tool) : tool, args, { cwd, env, stdio, encoding: "utf8" });
try {
  const flags = ["-O3", "-fPIC", "-fvisibility=hidden", "-I", headers, "-I", cwd, join(root, backend === "cuda" ? "cuda.c" : "bridge.c")];
  if (backend === "cuda") {
    flags.push("-std=c11", "-l:libcuda.so.1");
  } else if (backend === "rust") {
    run("rustc", ["--edition=2021", "--crate-type=lib", "--emit=obj", "-C", "panic=abort", "-C",
      "relocation-model=pic", "-O", join(root, "scan.rs"), "-o", "scan.o"]);
    flags.push("scan.o");
  } else {
    const blood = process.env.BLOOD || "blood";
    assert.match(run(blood, ["--version"], "pipe"), /^blood 0\.0\.23\b/);
    for (const file of ["main.blood", "package.blood"]) copyFileSync(join(root, file), join(cwd, file));
    run(blood, ["build", "--release", "--emit", "staticlib", "--emit-header", "am.h", "-o", "am.a"]);
    flags.push("-DAM_BLOOD", "am.a");
  }
  if (platform === "darwin") flags.push("-bundle", "-undefined", "dynamic_lookup", "-Wl,-dead_strip");
  else flags.push("-shared", "-pthread", "-ldl", "-lm", "-Wl,--exclude-libs,ALL");
  run(process.env.CC || "cc", [...flags, "-o", "scan.node"]);
  const built = join(cwd, "scan.node");
  const addon = createRequire(import.meta.url)(built);
  const q = Float32Array.of(1, 2, -3), out = new Float64Array(6);
  if (backend === "cuda") {
    const scan = addon();
    const matrix = Float32Array.from({ length: 18 }, (_, i) => q[i % 3]);
    assert.equal(scan(q, matrix, out), true, "CUDA scoring failed");
    assert(out.every(value => value === 14));
    out.fill(0);
    assert.equal(scan(q, null, out), true);
    scan();
  } else {
    assert.equal(addon(q, q, q, q, q, q, q, out), true);
  }
  assert(out.every(value => value === 14));
  const file = join(dest, `${platform}-${arch}-${backend}.node`);
  renameSync(built, file);
  console.log("Verified", file);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
