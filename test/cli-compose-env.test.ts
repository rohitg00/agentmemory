import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import dotenv from "dotenv";
import { parse } from "yaml";
import { III_PINNED_VERSION } from "../src/version.js";
import { writeWorkerCompose } from "../src/cli/compose-project.js";
import { parseEnvContent } from "../src/config.js";

describe("CLI Compose env serialization", () => {
  it("sets the agentmemory worker heap limit without overwriting the env file's Node options", () => {
    const root = mkdtempSync(join(tmpdir(), "am-compose-heap-"));
    try {
      const envFile = join(root, ".env");
      writeFileSync(envFile, 'NODE_OPTIONS="--enable-source-maps --max-old-space-size=512"\n');
      const options = {
        ports: { restPort: 3111, viewerPort: 3113, enginePort: 49134 },
        dataDir: join(root, "data"),
        projectRoot: root,
        nodeBin: process.execPath,
        homeDir: root,
        envFile,
      };
      const readContainers = (workerEnvironment: NodeJS.ProcessEnv) => {
        const { file } = writeWorkerCompose({ ...options, workerEnvironment });
        return parse(readFileSync(file, "utf8")).containers;
      };
      const workers = readContainers({ AGENTMEMORY_WORKER_HEAP_MIB: "12288" });
      expect(workers.agentmemory.scripts.run).toContain("--max-old-space-size=12288");
      expect(workers.agentmemory.environment.NODE_OPTIONS).toBeUndefined();
      expect(parseEnvContent(readFileSync(workers.agentmemory.env_file[0], "utf8")).NODE_OPTIONS)
        .toBe("--enable-source-maps --max-old-space-size=512");
      expect(workers.http.scripts?.run ?? "").not.toContain("--max-old-space-size");
      expect(readContainers({}).agentmemory.scripts.run).not.toContain("--max-old-space-size");
      expect(() => readContainers({ AGENTMEMORY_WORKER_HEAP_MIB: "12 --require=untrusted" }))
        .toThrow("must be a positive integer");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("strips unquoted inline comments without changing values", () => {
    const root = mkdtempSync(join(tmpdir(), "am-compose-env-comments-"));
    try {
      const envFile = join(root, ".env");
      writeFileSync(envFile, [
        "AGENTMEMORY_LLM_PROVIDER=openai              # anthropic | openai | gemini",
        "OPENAI_BASE_URL=http://localhost:11434/v1      # OpenAI-compatible endpoint",
        "OPENAI_API_KEY=sk-test                       # Used by the OpenAI provider",
        "AGENTMEMORY_AUTO_COMPRESS=true                 # enable compression",
        'QUOTED_VALUE="keeps # inside quotes"          # trailing comment',
        "EMPTY_VALUE= # capture spool default",
        "TABBED_VALUE=value	# tab-separated comment",
        "WINDOWS_SINGLE_QUOTED='C:\\capture\\' # spool directory",
        "SINGLE_QUOTED='http://localhost/team's/v1'",
        'DOUBLE_QUOTED="say "hi" cleanly"',
        "III_NAMESPACE=wrong-namespace",
        "",
      ].join("\n"));
      const dataDir = join(root, "data");
      writeWorkerCompose({
        ports: { restPort: 3111, viewerPort: 3113, enginePort: 49134 },
        dataDir,
        projectRoot: root,
        nodeBin: process.execPath,
        homeDir: root,
        envFile,
      });
      const filtered = join(dataDir, "compose", ".agentmemory-filtered.env");
      const text = readFileSync(filtered, "utf8");
      expect(text).not.toContain("anthropic | openai | gemini");
      expect(text).not.toContain("OpenAI-compatible endpoint");
      expect(text).not.toContain("trailing comment");
      expect(text).toContain('QUOTED_VALUE="keeps # inside quotes"');
      expect(text).toContain("EMPTY_VALUE=\n");
      expect(text).toContain("TABBED_VALUE=value\n");
      expect(text).toContain("WINDOWS_SINGLE_QUOTED='C:\\capture\\'\n");
      expect(text).toContain("SINGLE_QUOTED='http://localhost/team's/v1'");
      expect(text).toContain('DOUBLE_QUOTED="say "hi" cleanly"');
      expect(text).not.toContain("tab-separated comment");
      expect(parseEnvContent(text)).toMatchObject({
        AGENTMEMORY_LLM_PROVIDER: "openai",
        OPENAI_BASE_URL: "http://localhost:11434/v1",
        OPENAI_API_KEY: "sk-test",
        AGENTMEMORY_AUTO_COMPRESS: "true",
        QUOTED_VALUE: "keeps # inside quotes",
        EMPTY_VALUE: "",
        TABBED_VALUE: "value",
        WINDOWS_SINGLE_QUOTED: "C:\\capture\\",
      });
      expect(dotenv.parse(text)).toMatchObject({
        QUOTED_VALUE: "keeps # inside quotes",
        WINDOWS_SINGLE_QUOTED: "C:\\capture\\",
        SINGLE_QUOTED: "http://localhost/team's/v1",
        DOUBLE_QUOTED: 'say "hi" cleanly',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === "win32")("CLI Compose environment", () => {
  it.each(["", "AGENTMEMORY_EXTRACT_CACHE=true\n"])("forwards the shell opt-out with selected profile %j", async (setting) => {
    const root = mkdtempSync(join(tmpdir(), "am-cli-compose-env-"));
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const binDir = join(home, ".agentmemory", "bin");
    const customEnv = join(root, "custom.env");
    const listeners = Array.from({ length: 3 }, () => createServer());
    try {
      const ports = await Promise.all(listeners.map((server) => new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
      })));
      await Promise.all(listeners.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, "iii"), [
        "#!/bin/sh",
        `if [ "$1" = "--version" ]; then printf '%s\\n' 'iii ${III_PINNED_VERSION}'; exit 0; fi`,
        "exit 1", "",
      ].join("\n"), { mode: 0o755 });
      writeFileSync(join(home, ".agentmemory", ".env"), "CUSTOM_SETTING=wrong-profile\n");
      writeFileSync(customEnv, setting + "CUSTOM_SETTING=selected-profile\nIII_NAMESPACE=wrong-namespace\n");
      const result = await promisify(execFile)(process.execPath, ["--import", "tsx", "src/cli.ts"], {
        cwd: resolve(import.meta.dirname, ".."),
        env: {
          HOME: home, USERPROFILE: home,
          PATH: [binDir, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
          CI: "1", NO_COLOR: "1",
          AGENTMEMORY_DATA_DIR: dataDir,
          AGENTMEMORY_ENV_FILE: customEnv,
          AGENTMEMORY_EXTRACT_CACHE: "false",
          AGENTMEMORY_VECTOR_BACKEND: "rust",
          CUDA_VISIBLE_DEVICES: "",
          AGENTMEMORY_ENGINE_READY_TIMEOUT_MS: "1000",
          AGENTMEMORY_READY_TIMEOUT_MS: "1000",
          III_REST_PORT: String(ports[0]), III_VIEWER_PORT: String(ports[1]), III_ENGINE_PORT: String(ports[2]),
        },
        timeout: 10_000,
      }).then(() => ({ code: 0 }), (error: { code: unknown; stdout?: string; stderr?: string }) => error);
      expect(result.code).toBe(1);
      const filtered = join(dataDir, "compose", ".agentmemory-filtered.env");
      expect(readFileSync(filtered, "utf8")).toBe(setting + "CUSTOM_SETTING=selected-profile\n\n");
      const compose = parse(readFileSync(join(dataDir, "compose", "worker-compose.yaml"), "utf8"));
      expect(compose.containers.agentmemory.env_file).toEqual([filtered]);
      expect(compose.containers.agentmemory.environment.AGENTMEMORY_ENV_FILE).toBe(filtered);
      expect(compose.containers.agentmemory.environment.AGENTMEMORY_EXTRACT_CACHE).toBe("false");
      expect(compose.containers.agentmemory.environment.AGENTMEMORY_VECTOR_BACKEND).toBe("rust");
      expect(compose.containers.agentmemory.environment.CUDA_VISIBLE_DEVICES).toBe("");
    } finally {
      for (const server of listeners) server.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});
