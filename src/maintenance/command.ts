import { z } from "zod";

export const maintenanceCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.enum(["retry", "run"]), id: z.string().regex(/^maint_[a-f0-9]{16}$/) }),
  z.strictObject({ action: z.literal("retry_failed") }),
]);

export type MaintenanceCommand = z.infer<typeof maintenanceCommand>;
