import { expectTypeOf } from "vitest";
import type { output } from "zod";
import type {
  CompressOutputSchema, ExportImportInputSchema, ObserveInputSchema, RelateInputSchema, RememberInputSchema,
} from "../../src/eval/schemas.js";
import type { MEMORY_TYPES } from "../../src/mcp/remember-arguments.js";
import type { ExportData, GraphNode, HookType, Memory, MemoryRelation, ObservationType } from "../../src/types.js";

expectTypeOf<output<typeof ObserveInputSchema>["hookType"]>().toEqualTypeOf<HookType>();
expectTypeOf<output<typeof CompressOutputSchema>["type"]>().toEqualTypeOf<ObservationType>();
expectTypeOf<output<typeof RelateInputSchema>["type"]>().toEqualTypeOf<MemoryRelation["type"]>();
expectTypeOf<output<typeof RememberInputSchema>["type"]>().toEqualTypeOf<Memory["type"] | undefined>();
expectTypeOf<(typeof MEMORY_TYPES)[number]>().toEqualTypeOf<Memory["type"]>();
expectTypeOf<output<typeof ExportImportInputSchema>["exportData"]["version"]>().toEqualTypeOf<ExportData["version"]>();

const properties = { files: ["src/index.ts"], count: 2 } satisfies GraphNode["properties"];
void properties;
