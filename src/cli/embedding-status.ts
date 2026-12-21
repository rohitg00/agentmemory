// Only an explicit "none" confirms that the server runs without embeddings.
export function embeddingStatusLabel(provider: unknown): string | null | undefined {
  if (typeof provider !== "string") return undefined;
  const value = provider.trim();
  if (value === "none") return null;
  return value && value !== "bm25-only" ? value : undefined;
}
