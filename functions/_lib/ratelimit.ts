// Request limits for /api/ask, counted in Workers KV.
//
// The counts are approximate. KV has no atomic increment, and a location can
// read a value up to a minute or so old, so concurrent requests, or requests
// from different places, can be undercounted. KV also accepts only about one
// write a second to a key, so two answers starting in the same second can get
// the second one refused. The spend limit on the API key is the hard ceiling.

const HOUR_SEC = 60 * 60;
const DAY_SEC = 24 * HOUR_SEC;

export type LimitResult =
  | { ok: true }
  | { ok: false; reason: "client" | "daily"; retryAfterSec: number };

// takeSlot counts one request against the client's hourly limit and the
// site-wide daily limit. It throws if KV can't be read or written, and the
// caller must then refuse the request.
export async function takeSlot(
  kv: KVNamespace,
  ip: string,
  limits: { perClientHour: number; perDay: number },
  nowMs: number,
): Promise<LimitResult> {
  const now = Math.floor(nowMs / 1000);
  const hour = Math.floor(now / HOUR_SEC);
  const day = Math.floor(now / DAY_SEC);
  // The period is part of the key, so a request never extends its own window.
  const clientSlot = `ask:c:${clientKey(ip)}:${hour}`;
  const daySlot = `ask:d:${day}`;

  const [clientCount, dayCount] = await Promise.all([readCount(kv, clientSlot), readCount(kv, daySlot)]);
  if (clientCount >= limits.perClientHour) {
    return { ok: false, reason: "client", retryAfterSec: (hour + 1) * HOUR_SEC - now };
  }
  if (dayCount >= limits.perDay) {
    return { ok: false, reason: "daily", retryAfterSec: (day + 1) * DAY_SEC - now };
  }
  // The shared key is the one likely to be refused, so write it first: a
  // refusal then doesn't use up one of the client's own slots.
  await kv.put(daySlot, String(dayCount + 1), { expiration: (day + 2) * DAY_SEC });
  await kv.put(clientSlot, String(clientCount + 1), { expiration: (hour + 2) * HOUR_SEC });
  return { ok: true };
}

async function readCount(kv: KVNamespace, key: string): Promise<number> {
  const raw = await kv.get(key);
  if (raw === null) return 0;
  // Accept only what takeSlot writes. Number("") is 0, which would reopen the limit.
  if (!/^[1-9]\d{0,8}$/.test(raw)) throw new Error("corrupt rate-limit counter");
  return Number(raw);
}

// clientKey groups IPv6 clients by /64, since one host usually has a whole
// /64 to rotate through. IPv4 addresses, plain or IPv4-mapped, are used as is.
export function clientKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const groups = expandIPv6(ip);
  if (!groups) return ip;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");
  }
  return groups.slice(0, 4).map((g) => g.toString(16)).join(":") + "::/64";
}

// expandIPv6 returns the eight 16-bit groups of an IPv6 address, including
// one ending in a dotted IPv4 part, or null if it doesn't parse.
function expandIPv6(ip: string): number[] | null {
  const parts = ip.split("::");
  if (parts.length > 2) return null;
  const toGroups = (s: string): number[] | null => {
    if (s === "") return [];
    const out: number[] = [];
    const fields = s.split(":");
    for (let k = 0; k < fields.length; k++) {
      const f = fields[k];
      if (k === fields.length - 1 && f.includes(".")) {
        const o = f.split(".").map(Number);
        if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push((o[0] << 8) | o[1], (o[2] << 8) | o[3]);
      } else if (/^[0-9a-f]{1,4}$/i.test(f)) {
        out.push(parseInt(f, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  const head = toGroups(parts[0]);
  const tail = parts.length === 2 ? toGroups(parts[1]) : [];
  if (!head || !tail) return null;
  const fill = 8 - head.length - tail.length;
  if (parts.length === 2 ? fill < 1 : fill !== 0) return null;
  return [...head, ...Array(fill).fill(0), ...tail];
}
