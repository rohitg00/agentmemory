export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
}

export type RequestHandler = (
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown>;

let activeStdioTransports = 0;

export interface StdioTransportOptions {
  /** Called when the client closes the stdout pipe (EPIPE). Defaults to a clean exit. */
  onDisconnect?: () => void;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

// A client that closes the pipe while a response is in flight is a normal
// shutdown, not a crash.
export function isClientDisconnectError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED";
}

export class JsonRpcError extends Error {
  constructor(public readonly code: number, message: string, public readonly data?: unknown) {
    super(message);
    this.name = "JsonRpcError";
  }
}

export interface StdioMessageParser {
  push: (chunk: Buffer | string) => void;
  isFramed: () => boolean;
}

// JSON-RPC 2.0 notifications are messages without an `id` field. The spec
// (and the MCP transport contract) requires the server to NOT send a
// response for notifications. Some clients tolerate spurious responses;
// stricter clients (e.g. Codex CLI) treat them as protocol violations and
// close the transport. See agentmemory#129.
function isNotification(req: JsonRpcRequest): boolean {
  return req.id === undefined || req.id === null;
}

// Per JSON-RPC 2.0 §4, a valid request id must be a String, Number, or Null
// (Null is technically only allowed in responses; in requests, omitting id
// is the convention for notifications, which we treat the same as null).
// Any other runtime type (object, array, boolean) is an Invalid Request.
function isValidId(id: unknown): id is string | number | null | undefined {
  return (
    id === undefined ||
    id === null ||
    typeof id === "string" ||
    typeof id === "number"
  );
}

// Exported for unit tests so the line-handling logic is exercised
// independently of process.stdin / process.stdout.
export async function processLine(
  line: string,
  handler: RequestHandler,
  writeOut: (response: JsonRpcResponse) => void,
  writeErr: (msg: string) => void = (msg) => process.stderr.write(msg),
): Promise<void> {
  const trimmed = line.trim();
  if (!trimmed) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    writeOut({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
    return;
  }

  const request = parsed as JsonRpcRequest;
  const rawId = (request as { id?: unknown } | null)?.id;

  // Invalid request shape (missing/wrong jsonrpc, non-string method).
  if (
    !request ||
    typeof request !== "object" ||
    request.jsonrpc !== "2.0" ||
    typeof request.method !== "string"
  ) {
    // Echo the id back only if it's a valid string/number. Notifications
    // (missing/null id) and malformed ids both drop silently — we don't
    // want to respond to something that could be a notification, and we
    // can't invent an id for a malformed one.
    if (typeof rawId === "string" || typeof rawId === "number") {
      writeOut({
        jsonrpc: "2.0",
        id: rawId,
        error: { code: -32600, message: "Invalid Request" },
      });
    }
    return;
  }

  // Request shape is valid but id may still be of the wrong type
  // (object, array, boolean). Per the spec, that's an Invalid Request.
  // Respond with id: null because we can't safely echo a non-JSON-RPC id.
  if (!isValidId(rawId)) {
    writeOut({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request: id must be string, number, or null" },
    });
    return;
  }

  const notification = isNotification(request);

  try {
    const result = await handler(request.method, request.params || {});
    if (notification) return;
    writeOut({
      jsonrpc: "2.0",
      id: request.id as string | number,
      result,
    });
  } catch (err) {
    if (notification) {
      writeErr(
        `[mcp-transport] notification handler error for ${request.method}: ${
          err instanceof Error ? err.message : String(err)
        }\n`,
      );
      return;
    }
    writeOut({
      jsonrpc: "2.0",
      id: request.id as string | number,
      error: {
        code: err instanceof JsonRpcError ? err.code : -32603,
        message: err instanceof Error ? err.message : String(err),
        ...(err instanceof JsonRpcError && err.data !== undefined && { data: err.data }),
      },
    });
  }
}

function findHeaderEnd(buffer: Buffer, offset: number): { headerEnd: number; bodyStart: number } | null {
  const crlf = buffer.indexOf("\r\n\r\n", offset);
  const lf = buffer.indexOf("\n\n", offset);
  if (crlf === -1 && lf === -1) return null;
  if (crlf !== -1 && (lf === -1 || crlf <= lf)) {
    return { headerEnd: crlf, bodyStart: crlf + 4 };
  }
  return { headerEnd: lf, bodyStart: lf + 2 };
}

function parseContentLength(header: string): number | null {
  for (const line of header.split(/\r?\n/)) {
    const match = line.match(/^content-length:\s*(\d+)\s*$/i);
    if (match) return Number(match[1]);
  }
  return null;
}

export function formatResponse(
  response: JsonRpcResponse | JsonRpcNotification,
  framed: boolean,
): string | Buffer[] {
  const body = JSON.stringify(response);
  if (!framed) return `${body}\n`;
  const bytes = Buffer.from(body, "utf8");
  return [Buffer.from(`Content-Length: ${bytes.length}\r\n\r\n`, "ascii"), bytes];
}

export function createMessageParser(
  onMessage: (message: string) => void,
  writeErr: (msg: string) => void = (msg) => process.stderr.write(msg),
): StdioMessageParser {
  const empty = Buffer.alloc(0);
  let storage: Buffer = empty;
  let buffer: Buffer = empty;
  let start = 0;
  let scanned = 0;
  let bodyStart = 0;
  let frameEnd = 0;
  let framed = false;

  function consume(end: number): void {
    start = end;
    scanned = 0;
    frameEnd = 0;
  }

  function processBuffer(): void {
    while (start < buffer.length) {
      const first = buffer[start];
      if (first === 10 || first === 13) {
        consume(start + 1);
        continue;
      }

      if (!frameEnd && first !== "{".charCodeAt(0) &&
        /^content-length:/i.test(buffer.toString("ascii", start, start + 32))) {
        const header = findHeaderEnd(buffer, start + Math.max(0, scanned - 3));
        if (!header) {
          scanned = buffer.length - start;
          return;
        }

        const contentLength = parseContentLength(buffer.toString("ascii", start, header.headerEnd));
        if (contentLength === null) {
          writeErr("[mcp-transport] missing Content-Length header\n");
          consume(header.bodyStart);
          continue;
        }

        bodyStart = header.bodyStart - start;
        frameEnd = bodyStart + contentLength;
      }

      if (frameEnd) {
        const messageEnd = start + frameEnd;
        if (buffer.length < messageEnd) return;

        framed = true;
        const message = buffer.toString("utf8", start + bodyStart, messageEnd);
        consume(messageEnd);
        onMessage(message);
        continue;
      }

      const newline = buffer.indexOf(10, start + scanned);
      if (newline === -1) {
        scanned = buffer.length - start;
        return;
      }
      const line = buffer.toString("utf8", start, buffer[newline - 1] === 13 ? newline - 1 : newline);
      consume(newline + 1);
      onMessage(line);
    }
  }

  return {
    push(chunk) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      const pending = buffer.length - start;
      if (pending === 0) {
        storage = buffer = Buffer.isBuffer(chunk) ? Buffer.from(bytes) : bytes;
        start = 0;
      } else {
        let end = buffer.length;
        if (end + bytes.length > storage.length) {
          if (start >= storage.length / 2 && pending + bytes.length <= storage.length) {
            storage.copyWithin(0, start, end);
          } else {
            const grown = Buffer.allocUnsafe(Math.max(pending + bytes.length, storage.length * 2));
            buffer.copy(grown, 0, start);
            storage = grown;
          }
          start = 0;
          end = pending;
        }
        bytes.copy(storage, end);
        buffer = storage.subarray(0, end + bytes.length);
      }
      processBuffer();
      if (start === buffer.length) {
        storage = buffer = empty;
        start = 0;
      }
    },
    isFramed() {
      return framed;
    },
  };
}

export function createStdioTransport(
  handler: RequestHandler,
  options: StdioTransportOptions = {},
): {
  start: () => void;
  stop: () => void;
  notify: (method: string) => void;
} {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const onDisconnect = options.onDisconnect ?? (() => process.exit(0));
  let parser: StdioMessageParser | null = null;
  let queue = Promise.resolve();
  let active = false;
  let disconnected = false;

  const writeResponse = (response: JsonRpcResponse | JsonRpcNotification) => {
    if (disconnected) return;
    const formatted = formatResponse(response, parser?.isFramed() ?? false);
    if (typeof formatted === "string") {
      stdout.write(formatted);
      return;
    }
    for (const chunk of formatted) {
      stdout.write(chunk);
    }
  };

  const onData = (chunk: Buffer) => parser?.push(chunk);
  const onStdoutError = (err: Error) => {
    if (!isClientDisconnectError(err)) throw err;
    if (disconnected) return;
    disconnected = true;
    onDisconnect();
  };
  // Nothing useful can be done when stderr is gone; keep serving stdout.
  const onStderrError = (err: Error) => {
    if (!isClientDisconnectError(err)) throw err;
  };

  return {
    start() {
      if (active) return;
      active = true;
      activeStdioTransports += 1;
      process.env["AGENTMEMORY_MCP_STDIO__"] = "1";
      parser = createMessageParser((message) => {
        queue = queue.then(() => processLine(message, handler, writeResponse));
        void queue.catch((err) => {
          process.stderr.write(
            `[mcp-transport] request processing failed: ${
              err instanceof Error ? err.message : String(err)
            }\n`,
          );
        });
      });
      stdout.on("error", onStdoutError);
      stderr.on("error", onStderrError);
      process.stdin.on("data", onData);
    },
    stop() {
      process.stdin.off("data", onData);
      stdout.off("error", onStdoutError);
      stderr.off("error", onStderrError);
      if (active) {
        active = false;
        activeStdioTransports -= 1;
        if (activeStdioTransports === 0) {
          delete process.env["AGENTMEMORY_MCP_STDIO__"];
        }
      }
      parser = null;
    },
    notify(method) {
      writeResponse({ jsonrpc: "2.0", method });
    },
  };
}
