import { describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

function opensslConfig(path: string): void {
  writeFileSync(path, `[req]
distinguished_name=dn
req_extensions=req_ext
[dn]
[req_ext]
subjectAltName=DNS:localhost
[server_ext]
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost
`);
}

function writeCertificate(dir: string): void {
  const config = join(dir, "openssl.cnf");
  opensslConfig(config);
  const quiet = { stdio: "ignore" as const };
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", join(dir, "ca-key.pem"),
    "-out", join(dir, "ca.pem"),
    "-days", "1",
    "-subj", "/CN=agentmemory test ca",
    "-addext", "basicConstraints=critical,CA:TRUE",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign",
  ], quiet);
  execFileSync("openssl", [
    "req", "-newkey", "rsa:2048", "-nodes",
    "-keyout", join(dir, "server-key.pem"),
    "-out", join(dir, "server.csr"),
    "-subj", "/CN=localhost",
    "-config", config,
  ], quiet);
  execFileSync("openssl", [
    "x509", "-req",
    "-in", join(dir, "server.csr"),
    "-CA", join(dir, "ca.pem"),
    "-CAkey", join(dir, "ca-key.pem"),
    "-CAcreateserial",
    "-out", join(dir, "server.pem"),
    "-days", "1",
    "-extensions", "server_ext",
    "-extfile", config,
  ], quiet);
}

describe("localhost. TLS pinning", () => {
  it("keeps the DNS certificate identity while connecting to loopback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "am-loopback-tls-"));
    writeCertificate(dir);
    const requests: Array<{ host: string | undefined; authorization: string | undefined }> = [];
    const server = createServer({
      key: readFileSync(join(dir, "server-key.pem"), "utf8"),
      cert: readFileSync(join(dir, "server.pem"), "utf8"),
    }, (req, res) => {
      req.resume();
      req.on("end", () => {
        requests.push({ host: req.headers.host, authorization: req.headers.authorization });
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: dir,
        USERPROFILE: dir,
        NODE_EXTRA_CA_CERTS: join(dir, "ca.pem"),
        AGENTMEMORY_URL: `https://LOCALHOST.:${port}`,
        AGENTMEMORY_SECRET: "synthetic-tls-secret",
        AGENTMEMORY_INJECT_CONTEXT: "true",
      };
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [join(process.cwd(), "plugin", "scripts", "session-start.mjs")], {
          env,
          stdio: ["pipe", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", reject);
        child.on("exit", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`hook exited with ${code}: ${stderr}`));
        });
        child.stdin.end(JSON.stringify({ session_id: "ses_loopback_tls", cwd: dir }));
      });
      expect(requests).toEqual([{
        host: `localhost.:${port}`,
        authorization: "Bearer synthetic-tls-secret",
      }]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});
