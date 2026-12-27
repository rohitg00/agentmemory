export function retainExportVersion(source: string, previous: string): string {
  const start = source.indexOf("export const EXPORT_VERSIONS = [");
  const anchor = /^  VERSION,$/m;
  const end = source.search(anchor);
  if (start < 0 || end < start) throw new Error("Cannot retain the previous export version in src/version.ts");

  // A retry may see the new source file before docs-sync.state.json has advanced.
  const literal = JSON.stringify(previous);
  if (source.slice(start, end).includes(literal)) return source;
  return source.replace(anchor, () => `  ${literal},\n  VERSION,`);
}
