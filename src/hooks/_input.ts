import { text } from "node:stream/consumers";

export async function readHookInput(stream: NodeJS.ReadableStream = process.stdin) {
  const input = await text(stream);
  try {
    const data: unknown = JSON.parse(input);
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    // SessionEnd hands the original payload to its detached worker.
    return { input, data: data as Record<string, unknown> };
  } catch {
    return null;
  }
}
