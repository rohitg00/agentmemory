export interface MaintenancePolicy {
  enabled: boolean;
  timezone: string;
  windows: string[];
  healthUrl?: string;
  retryMs: number;
  dailyLimit?: number;
  monthlyLimit?: number;
  error?: string;
  clock(now: number): { day: string; open: boolean };
}

function minutes(text: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(text)) throw new Error("Invalid maintenance window. Use HH:mm-HH:mm.");
  return Number(text.slice(0, 2)) * 60 + Number(text.slice(3));
}

function positiveInteger(raw: string | undefined, name: string, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (!raw?.trim()) return;
  const n = Number(raw);
  if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`Invalid ${name}: expected an integer from ${min} to ${max}.`);
  }
  return n;
}

export function maintenancePolicy(env: NodeJS.ProcessEnv = process.env): MaintenancePolicy {
  const explicit = env.AGENTMEMORY_MAINTENANCE_ENABLED?.trim().toLowerCase();
  const windows = env.AGENTMEMORY_MAINTENANCE_WINDOWS?.trim();
  const health = env.AGENTMEMORY_MAINTENANCE_HEALTH_URL?.trim();
  const daily = env.AGENTMEMORY_MAINTENANCE_DAILY_TOKENS;
  const monthly = env.AGENTMEMORY_MAINTENANCE_MONTHLY_TOKENS;
  const off: MaintenancePolicy = {
    enabled: false, timezone: "UTC", windows: [], retryMs: 30_000,
    clock: now => ({ day: new Date(now).toISOString().slice(0, 10), open: true }),
  };
  if (explicit === "false" || explicit === "0" ||
      !(explicit || windows || health || daily?.trim() || monthly?.trim())) return off;

  try {
    if (explicit && explicit !== "true" && explicit !== "1") throw new Error("Invalid AGENTMEMORY_MAINTENANCE_ENABLED.");
    const timezone = env.AGENTMEMORY_MAINTENANCE_TIMEZONE?.trim() || "UTC";
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    const labels = windows ? windows.split(",").map(w => w.trim()) : [];
    if (labels.length > 24) throw new Error("Configure at most 24 maintenance windows.");
    const ranges = labels.map(label => {
      const parts = label.split("-");
      if (parts.length !== 2 || parts[0] === parts[1]) throw new Error("Maintenance windows need distinct start and end times.");
      return { start: minutes(parts[0]), end: parts[1] === "24:00" ? 1440 : minutes(parts[1]) };
    });
    if (health) {
      const url = URL.canParse(health) ? new URL(health) : null;
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
        throw new Error("Maintenance health URL must be HTTP(S), without credentials, a query or a fragment.");
      }
    }
    return {
      enabled: true, timezone, windows: labels, healthUrl: health || undefined,
      retryMs: positiveInteger(env.AGENTMEMORY_MAINTENANCE_RETRY_MS, "maintenance retry interval", 1000, 3_600_000) ?? off.retryMs,
      dailyLimit: positiveInteger(daily, "daily maintenance token limit"),
      monthlyLimit: positiveInteger(monthly, "monthly maintenance token limit"),
      clock(now) {
        // Use local calendar fields rather than assuming every day lasts 24 hours.
        const fields = Object.fromEntries(formatter.formatToParts(now).map(p => [p.type, p.value]));
        const minute = Number(fields.hour) * 60 + Number(fields.minute);
        const open = !ranges.length || ranges.some(({ start, end }) => start < end
          ? start <= minute && minute < end
          : start <= minute || minute < end);
        return { day: `${fields.year}-${fields.month}-${fields.day}`, open };
      },
    };
  } catch (error) {
    // A typo must not turn a cost control into unrestricted model calls or prevent capture.
    const message = error instanceof RangeError ? "Invalid maintenance time zone." : (error as Error).message;
    return { ...off, enabled: true, error: message };
  }
}
