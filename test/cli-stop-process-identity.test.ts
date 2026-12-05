import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyEngineProcess,
  classifyWorkerProcess,
  mayStopProcess,
  planSignalTargets,
  splitWindowsCommandLine,
  type InspectedProcess,
} from "../src/cli/process-identity.js";

const DOCKER_BACKEND = "/Applications/Docker.app/Contents/MacOS/com.docker.backend";
const WORKER_ENTRY = "/opt/agentmemory/dist/index.mjs";
const proc = (command: string, executable = ""): InspectedProcess => ({ command, executable });

describe("engine process identity", () => {
  it.each([
    [proc(`${DOCKER_BACKEND} run`, DOCKER_BACKEND)],
    [proc("/usr/bin/docker-proxy -proto tcp -host-port 3111")],
    [proc("vpnkit --ethernet fd:3")],
    [proc("rootlessport")],
    [proc('"C:\\Windows\\System32\\wslrelay.exe" --mode 1')],
    [proc("ssh -N -L 3111:localhost:3111 host")],
    [proc("node /srv/other-app/server.js")],
  ])("treats %o as foreign", (inspected) => {
    expect(classifyEngineProcess(inspected)).toBe("foreign");
  });

  it.each([
    [proc("iii --config /home/u/.agentmemory/iii-config.runtime.yaml", "/home/u/.agentmemory/bin/iii")],
    [proc("/usr/local/bin/iii --config x.yaml")],
    [proc('"C:\\Users\\u\\.agentmemory\\bin\\iii.exe" --config x.yaml', "C:\\Users\\u\\.agentmemory\\bin\\iii.exe")],
    [proc("iii-engine --config x.yaml")],
    [proc("iii --config x.yaml", "/home/u/.agentmemory/bin/iii (deleted)")],
  ])("treats %o as the iii engine", (inspected) => {
    expect(classifyEngineProcess(inspected)).toBe("owned");
  });

  it("reports unknown when the process cannot be inspected", () => {
    expect(classifyEngineProcess(null)).toBe("unknown");
    expect(classifyEngineProcess(proc(""))).toBe("unknown");
  });
});

describe("worker process identity", () => {
  const checkout = join(tmpdir(), "agentmemory-checkout");
  const checkoutEntries = [join(checkout, "dist", "cli.mjs")];
  const npxEntry = resolve("/home/u/.npm/_npx/1/node_modules/@agentmemory/agentmemory/dist/index.mjs");
  const globalEntry = resolve("/usr/lib/node_modules/@agentmemory/agentmemory/dist/cli.mjs");
  const files = new Map<string, string>([
    [npxEntry, npxEntry],
    [resolve("/usr/local/bin/agentmemory"), globalEntry],
    [resolve("/srv/tools/agentmemory"), resolve("/srv/tools/agentmemory")],
    [resolve(checkout, "node_modules/.bin/agentmemory"), resolve(checkout, "node_modules/@agentmemory/agentmemory/dist/cli.mjs")],
  ]);
  const resolveFile = (path: string) => files.get(path) ?? null;

  it("accepts the agentmemory worker entry and installed CLI", () => {
    expect(classifyWorkerProcess(proc(`node ${WORKER_ENTRY}`), [WORKER_ENTRY])).toBe("owned");
    expect(classifyWorkerProcess(proc(`node --import tsx ${WORKER_ENTRY} --verbose`), [WORKER_ENTRY])).toBe("owned");
    expect(classifyWorkerProcess(proc(`node ${npxEntry}`), [], resolveFile)).toBe("owned");
    expect(classifyWorkerProcess(proc("node /usr/local/bin/agentmemory stop"), [], resolveFile)).toBe("owned");
  });

  it("accepts a relative npm launcher that resolves into the package", () => {
    expect(classifyWorkerProcess({ command: "node ./node_modules/.bin/agentmemory", executable: "", cwd: checkout }, [], resolveFile)).toBe("owned");
  });

  it("does not accept a script that is merely named agentmemory", () => {
    expect(classifyWorkerProcess(proc("node /srv/tools/agentmemory"), [], resolveFile)).toBe("unknown");
  });

  it("uses the inspected argv so a path with spaces stays one argument", () => {
    const entry = resolve("/tmp/agent memory/src/index.ts");
    const command = `node --import tsx ${entry}`;
    expect(classifyWorkerProcess({ command, executable: "", argv: ["node", "--import", "tsx", entry] }, [entry])).toBe("owned");
    expect(classifyWorkerProcess(proc(command), [entry])).toBe("unknown");
  });

  it("keeps the runtime token boundary when the executable is an alias target", () => {
    expect(classifyWorkerProcess(proc(`/usr/bin/nodejs ${WORKER_ENTRY}`, "/usr/bin/node"), [WORKER_ENTRY])).toBe("owned");
  });

  it("treats a flattened ps command as ambiguous when two readings exist", () => {
    const entry = resolve("/opt/x/index.mjs");
    const command = `node ${entry} other`;
    const both = (path: string) => (path === entry || path === `${entry} other` ? path : null);
    const onlyEntry = (path: string) => (path === entry ? path : null);
    expect(classifyWorkerProcess({ command, executable: "", flattened: true }, [entry], both)).toBe("unknown");
    expect(classifyWorkerProcess({ command, executable: "", flattened: true }, [entry], onlyEntry)).toBe("owned");
  });

  it("finds a spaced script path in a flattened ps command when only one reading exists", () => {
    const entry = resolve("/tmp/agent memory/src/index.ts");
    const command = `node --import tsx ${entry}`;
    expect(classifyWorkerProcess({ command, executable: "", flattened: true }, [entry], (path) => (path === entry ? path : null))).toBe("owned");
  });

  it("splits a Windows command line with escaped quotes like the C runtime", () => {
    const command = 'node.exe --title x\\" C:\\other.js \\"y C:\\agentmemory\\dist\\index.mjs';
    expect(splitWindowsCommandLine(command)).toEqual(["node.exe", "--title", 'x"', "C:\\other.js", '"y', "C:\\agentmemory\\dist\\index.mjs"]);
    expect(splitWindowsCommandLine('"C:\\Program Files\\nodejs\\node.exe" "a b" c\\\\"d e"')).toEqual(["C:\\Program Files\\nodejs\\node.exe", "a b", "c\\d e"]);
  });

  it("does not take a later argument named agentmemory as the worker", () => {
    expect(classifyWorkerProcess(proc("node /srv/app/server.js /tmp/agentmemory"), [], (path) => path)).toBe("unknown");
  });

  it("keeps a quoted script operand whole", () => {
    const command = '"C:\\Program Files\\nodejs\\node.exe" "C:\\work\\agentmemory dashboard\\server.js"';
    expect(classifyWorkerProcess(proc(command), [], (path) => (/agentmemory$/i.test(path) ? path : null))).toBe("unknown");
  });

  it.skipIf(process.platform !== "win32")("accepts a quoted Windows install path", () => {
    const entry = "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@agentmemory\\agentmemory\\dist\\index.mjs";
    expect(classifyWorkerProcess(proc(`"C:\\Program Files\\nodejs\\node.exe" "${entry}"`), [], (path) => (path.toLowerCase() === entry.toLowerCase() ? entry : null))).toBe("owned");
  });

  it("resolves a relative entry against the worker's working directory", () => {
    for (const operand of ["dist/cli.mjs", "./dist/cli.mjs", "dist/../dist/cli.mjs"]) {
      expect(classifyWorkerProcess({ command: `node ${operand} --no-engine`, executable: "", cwd: checkout }, checkoutEntries)).toBe("owned");
    }
    expect(classifyWorkerProcess({ command: "node dist/cli.mjs --no-engine", executable: "", cwd: join(tmpdir(), "other-app") }, checkoutEntries)).toBe("unknown");
    expect(classifyWorkerProcess(proc("node dist/cli.mjs --no-engine"), checkoutEntries)).toBe("unknown");
  });

  it("does not trust a relative install path when the working directory is unknown", () => {
    const always = (path: string) => path;
    expect(classifyWorkerProcess(proc("node ./node_modules/@agentmemory/agentmemory/dist/index.mjs"), [], always)).toBe("unknown");
    expect(classifyWorkerProcess(proc("node ./agentmemory"), [], always)).toBe("unknown");
  });

  it("only looks at the script the runtime runs, not its arguments", () => {
    expect(classifyWorkerProcess({ command: "node server.js dist/cli.mjs", executable: "", cwd: checkout }, checkoutEntries)).toBe("unknown");
    expect(classifyWorkerProcess(proc(`node /srv/app.js ${WORKER_ENTRY}`), [WORKER_ENTRY])).toBe("unknown");
    expect(classifyWorkerProcess(proc(`node /srv/app.js ${npxEntry}`), [], resolveFile)).toBe("unknown");
  });

  it("rejects a reused pid that belongs to a different program", () => {
    expect(classifyWorkerProcess(proc(`${DOCKER_BACKEND} run`, DOCKER_BACKEND), [WORKER_ENTRY])).toBe("foreign");
    expect(classifyWorkerProcess(proc("/usr/bin/python3 agentmemory_notes.py"), [WORKER_ENTRY])).toBe("foreign");
    expect(classifyWorkerProcess(proc(`/usr/bin/python3 /srv/analyze.py ${WORKER_ENTRY}`), [WORKER_ENTRY])).toBe("foreign");
  });

  it("leaves an unrelated node process unverified rather than owned", () => {
    expect(classifyWorkerProcess(proc("node /srv/other-app/server.js"), [WORKER_ENTRY])).toBe("unknown");
    expect(classifyWorkerProcess(proc("node /srv/agentmemory-dashboard/server.js"), [WORKER_ENTRY], (path) => path)).toBe("unknown");
    expect(classifyWorkerProcess(proc(`node ${WORKER_ENTRY}.bak`), [WORKER_ENTRY])).toBe("unknown");
    expect(classifyWorkerProcess(proc(`node ${npxEntry}`), [], () => null)).toBe("unknown");
    expect(classifyWorkerProcess(null, [WORKER_ENTRY])).toBe("unknown");
  });
});



describe("stop signal policy", () => {
  it("never signals a foreign process, even with --force", () => {
    expect(mayStopProcess("foreign", false)).toBe(false);
    expect(mayStopProcess("foreign", true)).toBe(false);
  });

  it("signals an unverifiable process only with --force", () => {
    expect(mayStopProcess("unknown", false)).toBe(false);
    expect(mayStopProcess("unknown", true)).toBe(true);
    expect(mayStopProcess("owned", false)).toBe(true);
  });

  it("plans the Docker Desktop port-holder scenario without touching Docker", () => {
    const processes = new Map<number, InspectedProcess>([
      [501, proc(`${DOCKER_BACKEND} run`, DOCKER_BACKEND)],
      [502, proc(`node ${WORKER_ENTRY}`, "/usr/local/bin/node")],
    ]);
    for (const force of [false, true]) {
      const plan = planSignalTargets([501, 503], [502], force, {
        alive: (pid) => pid !== 503,
        inspect: (pid) => processes.get(pid) ?? null,
        workerEntryPaths: [WORKER_ENTRY],
      });
      expect(plan.workers).toEqual([502]);
      expect(plan.engines).toEqual([]);
      expect(plan.refused.map((target) => [target.pid, target.identity, target.label])).toEqual([
        [501, "foreign", "com.docker.backend"],
      ]);
    }
  });
});

const sandboxes: string[] = [];
afterEach(() => {
  for (const path of sandboxes.splice(0)) rmSync(path, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to allocate a free port");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

const DOCKER_PID = 424250;
const WORKER_PID = 424251;

async function runStopAgainstDockerPortHolder(options: { pidfile: "docker" | "none"; force: boolean; portHolder?: "docker" | "iii" | "iii-then-docker"; workerCommand?: string }) {
  const startsAsIii = options.portHolder === "iii" || options.portHolder === "iii-then-docker";
  const portHolderCommand = startsAsIii ? "/home/u/.agentmemory/bin/iii --config x.yaml" : `${DOCKER_BACKEND} run`;
  const portHolderExe = startsAsIii ? "/home/u/.agentmemory/bin/iii" : DOCKER_BACKEND;
  const workerCommand = options.workerCommand ?? `node ${join(process.cwd(), "src", "index.ts")}`;
  const root = mkdtempSync(join(tmpdir(), "agentmemory-stop-identity-"));
  sandboxes.push(root);
  const home = join(root, "home");
  const runtime = join(home, ".agentmemory");
  const bin = join(root, "bin");
  const killLog = join(root, "kill.log");
  const preload = join(root, "fake-processes.mjs");
  const reusedMarker = join(root, options.portHolder === "iii-then-docker" ? "engine-pid-reused" : "never-created");
  const port = await freePort();
  mkdirSync(runtime, { recursive: true });
  mkdirSync(bin, { recursive: true });

  writeFileSync(join(runtime, "worker.pid"), `${WORKER_PID}\n`);
  if (options.pidfile === "docker") {
    writeFileSync(join(runtime, "iii.pid"), `${DOCKER_PID}\n`);
    writeFileSync(join(runtime, "engine-state.json"), JSON.stringify({ kind: "native", configPath: "", attached: true, restPort: port }));
  }

  writeFileSync(join(bin, "lsof"), `#!/bin/sh
case "$*" in
  *"-p ${DOCKER_PID}"*) if [ -f "${reusedMarker}" ]; then printf 'p${DOCKER_PID}\\nn${DOCKER_BACKEND}\\n'; else printf 'p${DOCKER_PID}\\nn${portHolderExe}\\n'; fi ;;
  *"-p ${WORKER_PID} -d cwd"*) printf 'p${WORKER_PID}\\nn${process.cwd()}\\n' ;;
  *"-p ${WORKER_PID}"*) printf 'p${WORKER_PID}\\nn/usr/local/bin/node\\n' ;;
  *":${port}"*) echo ${DOCKER_PID} ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(bin, "ps"), `#!/bin/sh
case "$*" in
  *"-p ${DOCKER_PID}"*) if [ -f "${reusedMarker}" ]; then echo "${DOCKER_BACKEND} run"; else echo "${portHolderCommand}"; fi ;;
  *"-p ${WORKER_PID}"*) echo "${workerCommand}" ;;
  *) exec /bin/ps "$@" ;;
esac
`, { mode: 0o755 });
  writeFileSync(preload, `import { appendFileSync, writeFileSync } from "node:fs";
const alive = new Set([${DOCKER_PID}, ${WORKER_PID}]);
const originalKill = process.kill.bind(process);
process.kill = (pid, signal) => {
  if (!alive.has(pid) && pid !== ${DOCKER_PID} && pid !== ${WORKER_PID}) return originalKill(pid, signal);
  if (signal !== 0) {
    appendFileSync(process.env.KILL_LOG, pid + ":" + signal + "\\n");
    if (pid === ${WORKER_PID}) writeFileSync(${JSON.stringify(reusedMarker)}, "");
    if (pid === ${WORKER_PID}) alive.delete(pid);
  }
  if (!alive.has(pid)) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
  return true;
};
globalThis.fetch = async () => new Response("{}", { status: 404 });
`);

  const result = spawnSync(
    process.execPath,
    ["--import", pathToFileURL(preload).href, "--import", "tsx", "src/cli.ts", "stop", ...(options.force ? ["--force"] : []), "--port", String(port)],
    {
      cwd: process.cwd(),
      encoding: "utf-8",
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        AGENTMEMORY_RUNTIME_DIR: runtime,
        AGENTMEMORY_URL: "",
        III_REST_PORT: String(port),
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        KILL_LOG: killLog,
        CI: "1",
      },
    },
  );
  return {
    result,
    output: `${result.stdout}\n${result.stderr}`,
    signals: existsSync(killLog) ? readFileSync(killLog, "utf-8").trim().split("\n") : [],
    pidfile: join(runtime, "iii.pid"),
  };
}

describe.skipIf(process.platform === "win32")("agentmemory stop with Docker Desktop holding the REST port (#1151)", () => {
  it.each([
    { pidfile: "none" as const, force: false },
    { pidfile: "docker" as const, force: false },
    { pidfile: "docker" as const, force: true },
  ])("stops only the agentmemory worker (pidfile=$pidfile, force=$force)", async (options) => {
    const run = await runStopAgainstDockerPortHolder(options);

    expect(run.signals).toEqual([`${WORKER_PID}:SIGTERM`]);
    expect(run.signals.some((line) => line.startsWith(`${DOCKER_PID}:`))).toBe(false);
    expect(run.result.status).toBe(1);
    expect(run.output).toContain(`pid ${DOCKER_PID}  com.docker.backend  (not the agentmemory engine)`);
    expect(existsSync(run.pidfile)).toBe(false);
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("agentmemory stop with an unverifiable worker", () => {
  it("keeps the engine running so the worker can still flush through it", async () => {
    const run = await runStopAgainstDockerPortHolder({
      pidfile: "none",
      force: false,
      portHolder: "iii",
      workerCommand: "node /srv/other-app/server.js",
    });

    expect(run.signals).toEqual([]);
    expect(run.result.status).toBe(1);
    expect(run.output).toContain(`pid ${WORKER_PID}`);
    expect(run.output).toContain("re-run with --force");
  }, 30_000);
});

describe.skipIf(process.platform !== "darwin")("agentmemory stop with a checkout worker started by npm start", () => {
  it("verifies the relative dist entry against the worker's working directory", async () => {
    const run = await runStopAgainstDockerPortHolder({ pidfile: "none", force: false, workerCommand: "node src/cli.ts --no-engine" });

    expect(run.signals).toEqual([`${WORKER_PID}:SIGTERM`]);
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("agentmemory stop when the engine pid is reused during the flush wait", () => {
  it("rechecks the engine identity before signalling it", async () => {
    const run = await runStopAgainstDockerPortHolder({ pidfile: "none", force: false, portHolder: "iii-then-docker" });

    expect(run.signals).toEqual([`${WORKER_PID}:SIGTERM`]);
    expect(run.output).toContain(`pid ${DOCKER_PID} is no longer the iii engine`);
  }, 30_000);
});
