export type ConnectOptions = {
  dryRun: boolean;
  force: boolean;
  withHooks?: boolean;
  withMcp?: boolean;
  /**
   * When true (default), after wiring the agent's MCP/hooks, also write a
   * memory-usage guideline into the agent's native rules file so hook-less
   * agents proactively call memory_recall / memory_save. Disabled with
   * `--no-guidelines`. No-op for agents without a guideline target.
   */
  guidelines?: boolean;
};

export type AutoCapture =
  | "built-in"
  | "with-hooks"
  | "plugin"
  | "plugin-or-with-hooks"
  | "by-agent";

export type ConnectAdapter = {
  name: string;
  displayName: string;
  docs?: string;
  /**
   * One-line explanation of which protocol this adapter wires (REST hooks vs
   * MCP) and why. Printed above the install summary so users see — before
   * any config mutation — that REST is the primary surface and MCP is the
   * opt-in bridge for MCP-only clients.
   */
  protocolNote?: string;
  category?: "native" | "mcp";
  autoCapture?: AutoCapture;
  detect(warn?: (message: string) => void): boolean;
  install(opts: ConnectOptions): Promise<ConnectResult>;
};

export type HookState = "installed" | "skipped";

// `next` is what the user does now, for an adapter where restarting an agent isn't it.
export type ConnectResult =
  | { kind: "installed"; mutatedPath?: string; backupPath?: string; hooks?: HookState; next?: string }
  | { kind: "already-wired"; mutatedPath?: string; hooks?: HookState; next?: string }
  | { kind: "stub"; reason: string }
  | { kind: "skipped"; reason: string };
