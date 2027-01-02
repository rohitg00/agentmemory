import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { legacyDockerStateMessage, legacyDockerStopCommand } from "../src/cli/legacy-docker-state.js";

const state = {
  kind: "docker" as const,
  composeFile: "/tmp/old project's/docker-compose.yml",
  projectName: "agentmemory-3111",
  restPort: 3111,
};

const command = `docker compose -p 'agentmemory-3111' -f '/tmp/old project'"'"'s/docker-compose.yml' stop iii-engine`;

// A released port can be taken by another test before the CLI probes it.
async function offlinePort(): Promise<number> {
  const server = createServer(socket => socket.destroy());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => new Promise<void>((resolve, reject) =>
    server.close(error => error ? reject(error) : resolve()),
  ));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to reserve a REST port");
  return address.port;
}

describe("legacy Docker state migration notice", () => {
  it("builds a scoped Compose stop command from the saved project and file", () => {
    expect(legacyDockerStopCommand(state)).toBe(command);
  });

  it("warns without changing state and explains the exact next action", () => {
    const message = legacyDockerStateMessage(state);
    expect(message).toContain("older Docker-based agentmemory CLI (REST port 3111)");
    expect(message).toContain(command);
    expect(message).toContain("no container or data was changed");
    expect(message).toContain("stops only the iii-engine service");
  });

  it("falls back to the saved container ID only when Compose metadata is absent", () => {
    expect(legacyDockerStopCommand({ kind: "docker", containerId: "old-engine-1" })).toBe("docker stop 'old-engine-1'");
    expect(legacyDockerStateMessage({ kind: "docker", containerId: "old-engine-1" })).not.toContain("iii-engine service");
  });

  it.each([
    ["missing", undefined],
    ["replaced", "services:\n  # iii-engine:\n  agentmemory: {image: agentmemory}\n"],
    ["invalid", "services: [\n"],
    ["using a scalar engine definition", "services:\n  iii-engine: not-a-mapping\n"],
    ["using a null engine definition", "services:\n  iii-engine: null\n"],
    ["using a sequence engine definition", "services:\n  iii-engine: []\n"],
  ])("includes the saved container fallback when the Compose file is %s", (_scenario, contents) => {
    const composeFile = composeFixture(contents);
    const message = legacyDockerStateMessage({ ...state, composeFile, containerId: "old-engine-1" });
    const lookup = "docker ps --filter 'label=com.docker.compose.project=agentmemory-3111' --filter 'label=com.docker.compose.service=iii-engine'";
    expect(message).toContain(`docker compose -p 'agentmemory-3111' -f '${composeFile}' stop iii-engine`);
    expect(message).toContain("docker stop 'old-engine-1'");
    expect(message).toContain(lookup);
    expect(message.indexOf("docker stop 'old-engine-1'")).toBeLessThan(message.indexOf(lookup));
  });

  it("offers a project-scoped container lookup when the saved file is gone and no ID was saved", () => {
    const message = legacyDockerStateMessage({ ...state, composeFile: composeFixture() });
    expect(message).toContain("docker ps --filter 'label=com.docker.compose.project=agentmemory-3111' --filter 'label=com.docker.compose.service=iii-engine'");
  });

  it("can list candidate engine containers when both the container ID and project are absent", () => {
    const message = legacyDockerStateMessage({ kind: "docker", composeFile: composeFixture() });
    expect(message).toContain("docker ps --filter 'label=com.docker.compose.service=iii-engine'");
  });

  it("uses just the scoped Compose instruction when that file defines the engine service", () => {
    const composeFile = composeFixture('services: {"iii-engine": {image: iiidev/iii}}\n');
    const message = legacyDockerStateMessage({ ...state, composeFile, containerId: "old-engine-1" });
    expect(message).toContain(`docker compose -p 'agentmemory-3111' -f '${composeFile}' stop iii-engine`);
    expect(message).not.toContain("docker stop 'old-engine-1'");
    expect(message).not.toContain("docker ps");
  });
});


const sandboxes: string[] = [];

function composeFixture(contents?: string): string {
  const root = mkdtempSync(join(tmpdir(), "agentmemory-legacy-compose-"));
  sandboxes.push(root);
  const composeFile = join(root, "docker-compose.yml");
  if (contents !== undefined) writeFileSync(composeFile, contents);
  return composeFile;
}

afterEach(() => {
  for (const path of sandboxes.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("legacy Docker lifecycle CLI compatibility", () => {
  it.each(["start", "stop", "status", "remove"] as const)(
    "reports recovery instructions on %s without calling Docker or clearing state/data",
    async (command) => {
      const root = mkdtempSync(join(tmpdir(), "agentmemory-legacy-cli-"));
      sandboxes.push(root);
      const home = join(root, "home");
      const runtime = join(home, ".agentmemory");
      const port = await offlinePort();
      const legacyStateForPort = { ...state, restPort: port, projectName: `agentmemory-${port}` };
      const dataDir = join(root, "data");
      const binDir = join(root, "bin");
      const dockerLog = join(root, "docker.log");
      mkdirSync(runtime, { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(join(dataDir, "legacy-data.txt"), "preserve me");
      mkdirSync(binDir, { recursive: true });
      const docker = join(binDir, "docker");
      writeFileSync(docker, `#!/bin/sh\nprintf called >> "$DOCKER_LOG"\nexit 90\n`, { mode: 0o755 });
      const statePath = join(runtime, "engine-state.json");
      const legacyState = legacyStateForPort;
      writeFileSync(statePath, JSON.stringify(legacyState));
      const args = command === "start"
        ? ["--port", String(port), "--data-dir", dataDir, "--reset"]
        : [command, ...(command === "remove" ? ["--force"] : []), "--port", String(port), "--data-dir", dataDir];
      const child = spawn(process.execPath, ["--dns-result-order=ipv4first", "--import", "tsx", "src/cli.ts", ...args], {
        cwd: process.cwd(),
        timeout: 15000,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          AGENTMEMORY_RUNTIME_DIR: runtime,
          CI: "1",
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          DOCKER_LOG: dockerLog,
          AGENTMEMORY_URL: `http://127.0.0.1:${port}`,
          III_REST_PORT: String(port),
        },
      });
      const [[status], stdout, stderr] = await Promise.all([
        once(child, "close"),
        text(child.stdout),
        text(child.stderr),
      ]);
      const output = `${stdout}\n${stderr}`;

      expect(status, output).toBe(1);
      expect(output).toContain(`older Docker-based agentmemory CLI (REST port ${port})`);
      if (command !== "remove") expect(output).toContain(command);
      expect(output).toContain(`docker compose -p 'agentmemory-${port}'`);
      expect(readFileSync(statePath, "utf8")).toBe(JSON.stringify(legacyState));
      expect(readFileSync(join(dataDir, "legacy-data.txt"), "utf8")).toBe("preserve me");
      expect(existsSync(dockerLog)).toBe(false);
    },
    20000,
  );
});
