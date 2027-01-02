import { readFileSync, statSync } from "node:fs";
import { parseDocument } from "yaml";

export interface LegacyDockerEngineState {
  kind: "docker";
  composeFile?: string;
  projectName?: string;
  containerId?: string;
  restPort?: number;
}

const LEGACY_ENGINE_SERVICE = "iii-engine";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function composeFileDefinesLegacyService(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    const document = parseDocument(readFileSync(file, "utf8"), { merge: true });
    if (document.errors.length > 0) return false;
    const config = document.toJS() as { services?: unknown } | null;
    const services = config?.services;
    return services !== null && typeof services === "object" && Object.hasOwn(services, LEGACY_ENGINE_SERVICE);
  } catch {
    return false;
  }
}

function legacyDockerFallbackInstructions(state: LegacyDockerEngineState): string[] {
  const file = state.composeFile?.trim();
  if (!file || composeFileDefinesLegacyService(file)) return [];

  const problem = `The saved Compose file could not be read or does not define ${LEGACY_ENGINE_SERVICE}.`;
  const containerId = state.containerId?.trim();
  if (containerId) return [`${problem} Stop the saved container directly instead:`, `  docker stop ${shellQuote(containerId)}`];

  const project = state.projectName?.trim();
  const projectFilter = project ? ` --filter ${shellQuote(`label=com.docker.compose.project=${project}`)}` : "";
  return [
    `${problem} Find the legacy container by its Compose labels instead:`,
    `  docker ps${projectFilter} --filter ${shellQuote(`label=com.docker.compose.service=${LEGACY_ENGINE_SERVICE}`)}`,
    "Verify the container belongs to this installation, then run docker stop with its container ID.",
  ];
}

export function legacyDockerStopCommand(state: LegacyDockerEngineState): string {
  const project = state.projectName?.trim();
  const composeFile = state.composeFile?.trim();
  if (composeFile) {
    return `docker compose${project ? ` -p ${shellQuote(project)}` : ""} -f ${shellQuote(composeFile)} stop ${LEGACY_ENGINE_SERVICE}`;
  }
  if (project) return `docker compose -p ${shellQuote(project)} stop ${LEGACY_ENGINE_SERVICE}`;
  if (state.containerId?.trim()) return `docker stop ${shellQuote(state.containerId.trim())}`;
  return "Cannot construct a stop command: legacy lifecycle state has no Compose file, project, or container ID.";
}

export function legacyDockerStateMessage(state: LegacyDockerEngineState): string {
  const port = state.restPort && Number.isFinite(state.restPort)
    ? state.restPort
    : Number(state.projectName?.match(/^agentmemory-(\d+)$/)?.[1] ?? 3111);
  return [
    `This installation was started by an older Docker-based agentmemory CLI (REST port ${port}); Docker lifecycle management is no longer part of this CLI.`,
    "Stop the old container explicitly before switching to Worker Compose:",
    `  ${legacyDockerStopCommand(state)}`,
    ...(state.composeFile?.trim() || state.projectName?.trim()
      ? [`This stops only the ${LEGACY_ENGINE_SERVICE} service; other services in that Compose project are left running.`]
      : []),
    ...legacyDockerFallbackInstructions(state),
    "The legacy lifecycle state is preserved; no container or data was changed.",
  ].join("\n");
}
