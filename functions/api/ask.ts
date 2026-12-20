// /api/ask — public-facing proxy that turns a free-form question into a
// cited LLM answer over the corpus.
//
// (deploy-marker: bump to redeploy after adding env vars)
//
// Request:  POST /api/ask  { "question": "...", "censors": [], ... }
// Response: { "question", "answer", "bundle", "elapsed_ms" }
//
// Architecture:
//   browser POST /api/ask  →  this Pages Function (rate-limit + auth)
//                          →  POST crawl.lantern.io/ask (CF Tunnel)
//                          →  corpus-crawl serve on the mini
//                          →  fetch synthesize bundle from corpus.lantern.io/mcp
//                          →  shell out to `claude -p` (auth via mini's keychain)
//                          →  return { question, answer, bundle }
//
// The bearer token to the tunnel lives in CF Pages env as
// CORPUS_CRAWL_TOKEN — never exposed to the browser. The browser hits
// this function anonymously; rate limiting per IP keeps quota bounded.
// The function is off (503) unless ASK_PUBLIC_ENABLED is "1" and the
// ASK_RATELIMIT KV binding exists.
//
// Rate limit: each IP gets RATE_LIMIT_PER_WINDOW requests per clock hour.
// The counter key names the hour, so a request never extends its own window.
// If KV can't be read or written the request is refused (503): without a
// working limit nothing is forwarded. IPv6 clients are counted per /64.

interface Env {
  // The public form stays off unless this is "1". This function holds the
  // bearer token, so while it is on, anyone can reach /ask through it.
  ASK_PUBLIC_ENABLED?: string;
  CORPUS_CRAWL_TOKEN?: string;
  CRAWL_TUNNEL_URL?: string; // override for staging; defaults to crawl.lantern.io
  ASK_RATELIMIT?: KVNamespace;
}

const DEFAULT_TUNNEL = "https://crawl.lantern.io";
const RATE_WINDOW_SEC = 60 * 60; // 1 hour
const RATE_LIMIT_PER_WINDOW = 6;
const MAX_BODY_BYTES = 16 * 1024;

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function unavailable(): Response {
  return new Response(
    JSON.stringify({ error: "ask is temporarily unavailable" }),
    { status: 503, headers: { "Content-Type": "application/json", ...corsHeaders() } },
  );
}

// readLimited reads at most limit bytes of the body, cancelling the stream as
// soon as it is exceeded, so a body without Content-Length can't be buffered
// whole first.
async function readLimited(req: Request, limit: number): Promise<Uint8Array> {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error("too large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

// clientKey groups IPv6 clients by /64, since one host usually has a whole
// /64 to rotate through. IPv4 addresses, plain or IPv4-mapped, are used as
// they are.
function clientKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const groups = expandIPv6(ip);
  if (!groups) return ip;
  // ::ffff:0:0/96 is IPv4-mapped, in any spelling: key on the IPv4 address.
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

export const onRequestOptions: PagesFunction = () =>
  new Response(null, { status: 204, headers: corsHeaders() });

export const onRequestPost: PagesFunction<Env> = async (ctx) => {
  const env = ctx.env;
  const ip = ctx.request.headers.get("cf-connecting-ip") || "anon";

  // Fail closed: no public proxying without the opt-in flag, the token,
  // and a rate-limit binding.
  if (env.ASK_PUBLIC_ENABLED !== "1" || !env.CORPUS_CRAWL_TOKEN || !env.ASK_RATELIMIT) {
    return unavailable();
  }

  // Per-IP rate limit, one counter per clock hour.
  const hour = Math.floor(Date.now() / 1000 / RATE_WINDOW_SEC);
  const client = clientKey(ip);
  const key = `ask:${client}:${hour}`;
  let cur: number;
  try {
    cur = parseInt((await env.ASK_RATELIMIT.get(key)) || "0", 10) || 0;
  } catch {
    return unavailable();
  }
  if (cur >= RATE_LIMIT_PER_WINDOW) {
    const retryAfter = (hour + 1) * RATE_WINDOW_SEC - Math.floor(Date.now() / 1000);
    return new Response(
      JSON.stringify({
        error: `rate limit reached (${RATE_LIMIT_PER_WINDOW}/hr per IP); try again later`,
      }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": String(Math.max(retryAfter, 1)),
          ...corsHeaders(),
        },
      },
    );
  }
  // KV has no atomic increment, so a burst of concurrent requests can all
  // pass before any write lands; the origin caps concurrent runs, which bounds
  // that. The key expires an hour after its own hour ends.
  try {
    await env.ASK_RATELIMIT.put(key, String(cur + 1), { expiration: (hour + 2) * RATE_WINDOW_SEC });
  } catch {
    return unavailable();
  }

  // Forward to the tunnel. The mini's corpus-crawl will do the heavy
  // lifting (synthesize → claude -p) and return JSON. We pass through
  // the upstream status so the UI can render fallback copy on 502/500.
  // Bound the body by bytes before parsing; the origin applies the same
  // 16 KiB limit and does all question normalization and length checks.
  let body: { question: string; censors?: unknown; techniques?: unknown; defenses?: unknown; limit?: unknown };
  try {
    const declared = Number(ctx.request.headers.get("Content-Length") || "0");
    if (declared > MAX_BODY_BYTES) throw new Error("too large");
    const bytes = await readLimited(ctx.request, MAX_BODY_BYTES);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof parsed?.question !== "string") throw new Error("bad question");
    body = {
      question: parsed.question,
      censors: parsed.censors,
      techniques: parsed.techniques,
      defenses: parsed.defenses,
      limit: parsed.limit,
    };
  } catch (e) {
    return new Response(JSON.stringify({ error: "bad request" }), {
      status: 400,
      headers: { "Content-Type": "application/json", ...corsHeaders() },
    });
  }
  const tunnelURL = (env.CRAWL_TUNNEL_URL || DEFAULT_TUNNEL).replace(/\/+$/, "") + "/ask";
  // Pass through the client's Accept header so SSE clients get streamed
  // events. Browser /ask/ sends "text/event-stream"; curl/MCP get JSON.
  const accept = ctx.request.headers.get("Accept") || "application/json";
  let upstream: Response;
  try {
    upstream = await fetch(tunnelURL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + env.CORPUS_CRAWL_TOKEN,
        // The origin limits how many requests each client runs at once.
        "X-Ask-Client": client,
        Accept: accept,
      },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return new Response(
      JSON.stringify({ error: "ask backend unreachable" }),
      {
        status: 502,
        headers: { "Content-Type": "application/json", ...corsHeaders() },
      },
    );
  }
  const upstreamCT = upstream.headers.get("Content-Type") || "application/json";
  // Stream the body through unchanged for SSE responses; buffer-and-
  // forward for JSON. Returning `upstream.body` directly lets CF Pages
  // pipe events to the browser as the mini emits them.
  if (upstreamCT.includes("text/event-stream")) {
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        ...corsHeaders(),
      },
    });
  }
  // Error bodies are not passed on: 4xx are the client's own (bad request,
  // busy), anything else becomes a generic 502.
  if (!upstream.ok) {
    // A busy reply still counts against the hourly quota: KV can't decrement
    // atomically, and writing back an earlier count would let a client reset
    // its own counter by provoking busy replies.
    const status = upstream.status === 400 || upstream.status === 503 ? upstream.status : 502;
    const error = status === 400 ? "bad request" : status === 503 ? "ask is busy, try again shortly" : "ask backend failed";
    return new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", ...corsHeaders() },
    });
  }
  const text = await upstream.text();
  return new Response(text, {
    status: upstream.status,
    headers: {
      "Content-Type": upstream.headers.get("Content-Type") || "application/json",
      ...corsHeaders(),
    },
  });
};
