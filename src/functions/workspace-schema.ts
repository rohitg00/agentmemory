import { z } from "zod";

export const name = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/);
const text = (max: number) => z.string().max(max).refine(value => value.trim().length > 0);

const target = { project: text(256), team: name.optional() };
const timestamp = z.number().int().min(-8640000000000000).max(8640000000000000);
const message = z.strictObject({
  role: text(64), content: text(128_000),
  timestamp: timestamp.optional(),
});
const time = z.number().int().nonnegative().max(8640000000000000);
const job = { ...target, id: z.string().regex(/^job_[0-9a-f]{64}$/) };
const lease = { ...job, receipt: z.string().uuid() };
const duration = z.number().int().min(1).max(3600).default(60);
const revision = z.number().int().positive();
const step = z.number().int().nonnegative();
const requirements = z.array(name).max(32).refine(items => new Set(items).size === items.length);
const checks = z.array(z.strictObject({ name, passed: z.boolean(), evidence: text(2048) }))
  .max(32).refine(items => new Set(items.map(c => c.name)).size === items.length);

const jobs = [
  z.strictObject({ ...target, op: z.literal("schedule"), eventId: text(512), runAt: time, expiresAt: time,
    content: text(32_000), requirements: requirements.default([]) }),
  z.strictObject({ ...target, op: z.literal("claim"), leaseSeconds: duration }),
  z.strictObject({ ...lease, op: z.literal("check") }),
  z.strictObject({ ...lease, op: z.literal("renew"), revision, leaseSeconds: duration }),
  z.strictObject({ ...lease, op: z.literal("checkpoint"), revision, step,
    progress: text(4096), next: text(4096), checks }),
  z.strictObject({ ...lease, op: z.literal("ack"), revision, step }),
  z.strictObject({ ...job, op: z.literal("steer"), revision, content: text(32_000), requirements: requirements.optional() }),
  z.strictObject({ ...job, op: z.literal("cancel") }),
  z.strictObject({ ...job, op: z.literal("status") }),
] as const;
export type JobRequest = z.infer<typeof jobs[number]>;

export const input = z.discriminatedUnion("op", [
  ...jobs,
  z.strictObject({ ...target, op: z.literal("save"), messages: z.array(message).min(1).max(512),
    session: text(256).optional(), eventId: text(512).optional(),
    summary: text(2048).optional(), supersedes: name.optional() }),
  z.strictObject({ ...target, op: z.literal("search"), query: text(4096),
    session: text(256).optional(), from: timestamp.optional(), until: timestamp.optional(),
    exclude: z.array(z.string().min(1).max(192)).max(100).optional(),
    ranking: z.enum(["lexical", "hybrid"]).default("lexical"), groupBy: z.literal("session").optional(),
    limit: z.number().int().min(1).max(100).default(10), expand: z.boolean().default(true) }),
  z.strictObject({ ...target, op: z.literal("get"), id: name,
    window: z.strictObject({ message: z.number().int().min(0).max(511), start: z.number().int().min(0).max(128_000).default(0),
      before: z.number().int().min(0).max(10).default(2), after: z.number().int().min(0).max(10).default(2) }).optional() }),
  z.strictObject({ ...target, op: z.literal("forget"), id: name }),
  z.strictObject({ ...target, op: z.literal("export") }),
]);
