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
    return err;
  }
  return sanitizeUtf16Deep(err);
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
