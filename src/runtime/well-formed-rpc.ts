import { hasLoneSurrogate, sanitizeUtf16Deep, toWellFormedUtf16 } from "../utils/utf16.js";

type RegisterFunction = (id: string, handler: unknown, ...rest: unknown[]) => unknown;
type TriggerFunction = (req: unknown, ...rest: unknown[]) => unknown;

function sanitizeThrown(err: unknown): unknown {
  if (err instanceof Error) {
    if (hasLoneSurrogate(err.message)) {
      try {
        err.message = toWellFormedUtf16(err.message);
      } catch {}
    }
    if (typeof err.name === "string" && hasLoneSurrogate(err.name)) {
      try {
        err.name = toWellFormedUtf16(err.name);
      } catch {}
    }
    if (typeof err.stack === "string" && hasLoneSurrogate(err.stack)) {
      try {
        err.stack = toWellFormedUtf16(err.stack);
      } catch {}
    }
    if (
      hasLoneSurrogate(err.message) ||
      (typeof err.name === "string" && hasLoneSurrogate(err.name)) ||
      (typeof err.stack === "string" && hasLoneSurrogate(err.stack))
    ) {
      const replacement = new Error(toWellFormedUtf16(err.message));
      if (typeof err.name === "string") {
        replacement.name = toWellFormedUtf16(err.name);
      }
      if (typeof err.stack === "string") {
        replacement.stack = toWellFormedUtf16(err.stack);
      }
      return replacement;
    }
    return err;
  }
  const sanitized = sanitizeUtf16Deep(err);
  if (typeof sanitized === "object" && sanitized !== null) {
    try {
      const text = String(sanitized);
      if (hasLoneSurrogate(text)) return toWellFormedUtf16(text);
    } catch {}
  }
  return sanitized;
}

export function withWellFormedRpc<T extends object>(sdk: T): T {
  return new Proxy(sdk, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "trigger") {
        const trigger = value as TriggerFunction;
        return (req: unknown, ...rest: unknown[]) =>
          trigger.call(target, sanitizeUtf16Deep(req), ...rest);
      }
      if (prop === "registerFunction") {
        const register = value as RegisterFunction;
        return (id: string, handler: unknown, ...rest: unknown[]) => {
          if (typeof handler !== "function") {
            return register.call(target, id, handler, ...rest);
          }
          const original = handler as (...args: unknown[]) => unknown;
          const wrapped = (...args: unknown[]) => {
            let result: unknown;
            try {
              result = original(...args);
            } catch (err) {
              throw sanitizeThrown(err);
            }
            if (result && typeof (result as PromiseLike<unknown>).then === "function") {
              return (result as Promise<unknown>).then(
                (resolved) => sanitizeUtf16Deep(resolved),
                (err) => {
                  throw sanitizeThrown(err);
                },
              );
            }
            return sanitizeUtf16Deep(result);
          };
          return register.call(target, id, wrapped, ...rest);
        };
      }
      return value.bind(target);
    },
  });
}
