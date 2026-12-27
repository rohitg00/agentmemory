import type { output } from "zod";
import type {
  CompressOutputSchema, ExportImportInputSchema, ObserveInputSchema, RelateInputSchema, RememberInputSchema,
} from "../../src/eval/schemas.js";
import type { MEMORY_TYPES } from "../../src/mcp/remember-arguments.js";
import type { ExportData, GraphNode, HookType, Memory, MemoryRelation, ObservationType } from "../../src/types.js";

type Same<A, B> = [A, B] extends [B, A] ? true : false;
declare function check<T extends true>(): void;

check<Same<output<typeof ObserveInputSchema>["hookType"], HookType>>();
check<Same<output<typeof CompressOutputSchema>["type"], ObservationType>>();
check<Same<output<typeof RelateInputSchema>["type"], MemoryRelation["type"]>>();
check<Same<output<typeof RememberInputSchema>["type"], Memory["type"] | undefined>>();
check<Same<(typeof MEMORY_TYPES)[number], Memory["type"]>>();
check<Same<output<typeof ExportImportInputSchema>["exportData"]["version"], ExportData["version"]>>();

const properties = { files: ["src/index.ts"], count: 2 } satisfies GraphNode["properties"];
void properties;
