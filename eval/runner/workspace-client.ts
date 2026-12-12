import { createHash, randomBytes } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LocalSandbox } from "./sandbox.js";

export function identity(id: string) {
  const token = randomBytes(32).toString("base64url");
  return { id, token };
}

type Grant = { team: string; permissions: string[] };
type Principal = ReturnType<typeof identity> & { grants?: Grant[]; expiresAt?: number };

export async function provision(server: LocalSandbox, identities: Principal[]) {
  const principals = identities.map(({ token, ...actor }) => ({
    ...actor, tokenSha256: createHash("sha256").update(token).digest("hex"),
  }));
  const path = join(server.directory, "state", "workspaces.json");
  await writeFile(path + ".tmp", JSON.stringify({ principals }), { mode: 0o600 });
  await rename(path + ".tmp", path);
}

export async function workspace(server: LocalSandbox, actor: Principal, request: object) {
  const response = await fetch(server.baseUrl + "/workspace", {
    method: "POST", headers: { Authorization: "Bearer " + actor.token, "Content-Type": "application/json" },
    body: JSON.stringify(request), signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, body: await response.json() as any };
}
