import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

export interface MockServer {
  baseUrl: string;
  requests: number;
  close(): Promise<void>;
}

const words = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
const normalized = (text: string): string => words(text).join(" ");

function between(text: string, start: string, end: string): string | null {
  const from = text.indexOf(start);
  if (from < 0) return null;
  const to = text.indexOf(end, from + start.length);
  return text.slice(from + start.length, to < 0 ? undefined : to);
}

export function mockReply(prompt: string): string {
  const nugget = /RUBRIC CRITERION \(what to check\): ([\s\S]*?)\n- RESPONSE TO EVALUATE: ([\s\S]*?)\n\n## EVALUATION RUBRIC:/.exec(prompt);
  if (nugget) {
    const score = normalized(nugget[2]).includes(normalized(nugget[1])) ? 1 : 0;
    return JSON.stringify({ score, reason: "mock containment check" });
  }
  const event = /^First snippet: ([\s\S]*?)\n\s+Second snippet: ([\s\S]*)/.exec(prompt);
  if (event) return normalized(event[2]).includes(normalized(event[1])) ? "YES" : "NO";
  const longMemEvalJudge = /\n\n(?:Correct Answer|Rubric|Explanation): ([\s\S]*?)\n\nModel Response: ([\s\S]*?)\n\n(?:Is|Does) the model/.exec(prompt);
  if (longMemEvalJudge) {
    const [, answer, response] = longMemEvalJudge;
    if (prompt.startsWith("I will give you an unanswerable question")) {
      return /no information|not mentioned|unanswerable|not available/i.test(response) ? "yes" : "no";
    }
    return normalized(response).includes(normalized(answer)) ? "yes" : "no";
  }
  const locomoJudge = /Gold answer: ([\s\S]*?)\nGenerated answer: ([\s\S]*?)\n\nFirst,/.exec(prompt);
  if (locomoJudge) {
    const correct = normalized(locomoJudge[2]).includes(normalized(locomoJudge[1]));
    return JSON.stringify({ reasoning: "mock containment check", label: correct ? "CORRECT" : "WRONG" });
  }
  const history = between(prompt, "History Chats:\n\n", "\n\nCurrent Date:") ?? between(prompt, "Conversation excerpts:\n", "\n\nQuestion:") ??
    between(prompt, "Session Content:\n", "\n\nQuestion Date:") ?? "";
  const question = [...prompt.matchAll(/Question: (.*)/g)].pop()?.[1] ?? "";
  if (prompt.startsWith("Answer using only") && prompt.includes("one event per line")) {
    return history.split("\n").filter((line) => line.startsWith("user: ")).map((line) => line.slice(6)).join("\n");
  }
  const terms = new Set(words(question).filter((w) => w.length > 3));
  let best = "";
  let bestScore = 0;
  for (const line of history.split(/\n|\\n|", "/)) {
    const score = words(line).filter((w) => terms.has(w)).length;
    if (score > bestScore) { best = line.trim(); bestScore = score; }
  }
  return bestScore ? best.slice(0, 300) : "No information available.";
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function startMockServer(reply: (prompt: string) => string = mockReply): Promise<MockServer> {
  const state = { requests: 0 };
  const server = createServer(async (request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return send(404, { error: "not found" });
    if (!/^Bearer \S+$/.test(request.headers.authorization ?? "")) return send(401, { error: "missing bearer token" });
    try {
      const body = JSON.parse(await readBody(request)) as { model?: unknown; messages?: Array<{ role?: unknown; content?: unknown }> };
      const prompt = body.messages?.find((message) => message.role === "user")?.content;
      if (typeof body.model !== "string" || typeof prompt !== "string") return send(400, { error: "model and messages are required" });
      state.requests++;
      const content = reply(prompt);
      send(200, {
        id: "mock-" + state.requests, object: "chat.completion", model: "mock:" + body.model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: Math.ceil(prompt.length / 4), completion_tokens: Math.ceil(content.length / 4) },
      });
    } catch {
      send(400, { error: "invalid JSON" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: "http://127.0.0.1:" + port + "/v1",
    get requests() { return state.requests; },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
