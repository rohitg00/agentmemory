import { createHash } from "node:crypto";
import type { CodexGraphObservationResult, CompressedObservation, Session } from "../types.js";

const fields = [
  "semanticGraphAnalyzer", "semanticGraphBootstrapSkipped", "semanticGraphDeferredReason",
  "semanticGraphLastAttemptAt", "semanticGraphLastError", "semanticGraphThroughObservationId",
] as const;

export function codexGraphTransferMetadata(session: Session): Partial<Pick<Session, typeof fields[number]>> {
  return Object.fromEntries(fields.flatMap(key => session[key] === undefined ? [] : [[key, session[key]]]));
}

export function clearCodexGraphTransferMetadata(session: Session): Session {
  const next = { ...session };
  for (const key of fields) delete next[key];
  return next;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function date(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function label(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 512 && !value.includes("\0");
}

function matchesCoverage(coverage: NonNullable<CodexGraphObservationResult["coverage"]>, source: string): boolean {
  if (!coverage || typeof coverage !== "object" || Array.isArray(coverage) ||
      Object.keys(coverage).some(key => key !== "version" && key !== "nextOffset" && key !== "totalLength")) return false;
  const { version, nextOffset, totalLength } = coverage;
  return version === 1 && totalLength === source.length &&
    Number.isSafeInteger(nextOffset) && nextOffset > 0 && nextOffset <= totalLength &&
    // r306 never splits a surrogate pair between two excerpts.
    !/[\uDC00-\uDFFF]/.test(source.charAt(nextOffset));
}

const resultFields = new Set([
  "version", "id", "sessionId", "project", "inputDigest", "sourceKeyDigest", "graphEpoch", "completedAt",
  "analyzer", "extractionRunId", "outcome", "importedGraphVerified", "coverage",
]);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function validateCodexGraphTransfer(
  session: Session,
  observations: readonly CompressedObservation[],
  rows: readonly unknown[],
): CodexGraphObservationResult[] | undefined {
  const metadata = codexGraphTransferMetadata(session);
  if (Object.keys(session).some(key => key.startsWith("semanticGraph") &&
      key !== "semanticGraphCompletionVersion" && key !== "semanticGraphStatus" && !Object.hasOwn(metadata, key))) {
    return undefined;
  }
  if (rows.length > observations.length || (rows.length === 0 && Object.keys(metadata).length !== 0)) return undefined;
  if (metadata.semanticGraphAnalyzer !== undefined && !label(metadata.semanticGraphAnalyzer) ||
      metadata.semanticGraphLastAttemptAt !== undefined && !date(metadata.semanticGraphLastAttemptAt) ||
      metadata.semanticGraphLastError !== undefined && metadata.semanticGraphLastError !== "" ||
      metadata.semanticGraphDeferredReason !== undefined && metadata.semanticGraphDeferredReason !== "" ||
      metadata.semanticGraphBootstrapSkipped !== undefined &&
        (!Number.isSafeInteger(metadata.semanticGraphBootstrapSkipped) || metadata.semanticGraphBootstrapSkipped < 0)) return undefined;

  const originals = new Map(observations.map(row => [row.id, row]));
  const results = new Map<string, CodexGraphObservationResult>();
  for (const candidate of rows) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate) ||
        Object.keys(candidate).some(key => !resultFields.has(key))) return undefined;
    const result = candidate as CodexGraphObservationResult;
    if (!label(result.id) || result.version !== 1 || result.sessionId !== session.id || result.project !== session.project ||
        !date(result.completedAt) || !label(result.analyzer) || result.outcome !== "extracted" ||
        typeof result.importedGraphVerified !== "boolean" ||
        (result.extractionRunId !== undefined &&
          (typeof result.extractionRunId !== "string" || !uuid.test(result.extractionRunId))) ||
        (result.graphEpoch !== "" && !date(result.graphEpoch) &&
          (typeof result.graphEpoch !== "string" || !result.graphEpoch.startsWith("generation:") ||
            !uuid.test(result.graphEpoch.slice("generation:".length)))) || results.has(result.id)) return undefined;
    const original = originals.get(result.id);
    if (!original?.codexSource) return undefined;
    const { id, title, narrative, concepts, files, type } = original;
    // Match r306's ordered extraction payload. Runtime capture metadata is outside this digest.
    const source = { id, title, narrative, concepts, files, type };
    const input = { version: 1, sessionId: session.id, ...source };
    if (result.inputDigest !== digest(JSON.stringify(input)) ||
        result.sourceKeyDigest !== digest(original.codexSource.key) ||
        (result.coverage !== undefined && !matchesCoverage(result.coverage, JSON.stringify(source)))) return undefined;
    results.set(result.id, { ...result, importedGraphVerified: false });
  }
  const through = metadata.semanticGraphThroughObservationId;
  if (through !== undefined && (!label(through) || !results.has(through))) return undefined;
  return [...results.values()];
}
