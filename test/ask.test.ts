import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { onRequestPost, type Env } from "../functions/api/ask";
import { clientKey, takeSlot } from "../functions/_lib/ratelimit";

// A stand-in for the Claude API that records requests and streams one reply.
let server: Server;
let baseURL = "";
let requests: any[] = [];
let mode: "ok" | "refusal" | "error" | "hang" | "max_tokens" = "ok";
let hungUp: Promise<void>;
let onHangUp: () => void;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      requests.push({ headers: req.headers, body: JSON.parse(raw) });
      if (mode === "error") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "UPSTREAM-DETAIL-7f3a" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (data: any) => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
      send({
        type: "message_start",
        message: {
          id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-6", content: [],
          stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
        },
      });
      if (mode === "hang") {
        res.on("close", onHangUp);
        return;
      }
      if (mode !== "refusal") {
        send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "**What's known** cited." } });
        send({ type: "content_block_stop", index: 0 });
      }
      const stop_reason = mode === "ok" ? "end_turn" : mode;
      send({ type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } });
      send({ type: "message_stop" });
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
// Hold the clock still so a run can't cross into a new rate-limit window.
// Only Date is faked: the requests need real timers.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 1, 10, 30) });
});
afterEach(() => {
  vi.useRealTimers();
});
beforeEach(() => {
  requests = [];
  mode = "ok";
  hungUp = new Promise((r) => (onHangUp = r));
});

function fakeKV(fail?: "get" | "put") {
  const store = new Map<string, string>();
  const kv = {
    get: async (k: string) => {
      if (fail === "get") throw new Error("kv down");
      return store.get(k) ?? null;
    },
    put: async (k: string, v: string) => {
      if (fail === "put") throw new Error("kv down");
      store.set(k, v);
    },
  };
  return { store, kv: kv as unknown as KVNamespace };
}

function ask(
  body: unknown,
  env: Partial<Env> = {},
  headers: Record<string, string> = {},
  signal?: AbortSignal,
) {
  const request = new Request("https://corpus.example/api/ask", {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.7", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const full = { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: baseURL, ASK_RATELIMIT: fakeKV().kv, ...env };
  return (onRequestPost as any)({ request, env: full }) as Promise<Response>;
}
const Q = { question: "How does the GFW use active probing?" };

describe("/api/ask", () => {
  it("answers from the matched findings", async () => {
    const res = await ask(Q);
    expect(res.status).toBe(200);
    const out: any = await res.json();
    expect(out.answer).toBe("**What's known** cited.");
    expect(out.bundle.findings.length).toBeGreaterThan(0);
    expect(requests[0].body.messages[0].content).toContain(out.bundle.findings[0].paper);
  });

  it("never gives the model tools", async () => {
    await ask(Q);
    const { body } = requests[0];
    expect(body).not.toHaveProperty("tools");
    expect(body).not.toHaveProperty("mcp_servers");
    expect(body.system).toContain("circumvention corpus");
    expect(body.max_tokens).toBe(8000);
    expect(body.messages[0].content).toContain("30 matching findings");
  });

  it.each([
    ["no API key", { ANTHROPIC_API_KEY: undefined }],
    ["no KV binding", { ASK_RATELIMIT: undefined }],
    ["daily limit is 0", { ASK_DAILY_LIMIT: "0" }],
    ["daily limit is a word", { ASK_DAILY_LIMIT: "off" }],
    ["daily limit is empty", { ASK_DAILY_LIMIT: "" }],
    ["KV reads fail", { ASK_RATELIMIT: fakeKV("get").kv }],
    ["KV writes fail", { ASK_RATELIMIT: fakeKV("put").kv }],
  ])("refuses with 503 and no model call: %s", async (_name, env) => {
    expect((await ask(Q, env)).status).toBe(503);
    expect(requests).toHaveLength(0);
  });

  it.each([
    ["not JSON", "{"],
    ["question isn't a string", { question: ["a"] }],
    ["null body", "null"],
    ["unsupported filter", { ...Q, censors: ["ir"] }],
    ["tools in the body", { ...Q, tools: [{ name: "x" }] }],
    ["empty question", { question: "  " }],
    ["question too long", { question: "a".repeat(501) }],
    ["body too large", JSON.stringify(Q) + " ".repeat(17_000)],
  ])("rejects with 400 and no model call: %s", async (_name, body) => {
    expect((await ask(body)).status).toBe(400);
    expect(requests).toHaveLength(0);
  });

  it("accepts the same body when the padding fits", async () => {
    expect((await ask(JSON.stringify(Q) + " ".repeat(1_000))).status).toBe(200);
  });

  it.each(["text/plain", "application/x-www-form-urlencoded", "text/plain; x=application/json"])(
    "rejects a content type other sites can send without permission: %s",
    async (type) => {
      expect((await ask(Q, {}, { "Content-Type": type })).status).toBe(415);
      expect(requests).toHaveLength(0);
    },
  );

  it("limits each client by the hour", async () => {
    const { kv } = fakeKV();
    for (let i = 0; i < 6; i++) expect((await ask(Q, { ASK_RATELIMIT: kv })).status).toBe(200);
    const res = await ask(Q, { ASK_RATELIMIT: kv });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await ask(Q, { ASK_RATELIMIT: kv }, { "cf-connecting-ip": "203.0.113.8" })).status).toBe(200);
    expect(requests).toHaveLength(7);
  });

  it("limits the whole site by the day", async () => {
    const { kv } = fakeKV();
    const env = { ASK_RATELIMIT: kv, ASK_DAILY_LIMIT: "1" };
    expect((await ask(Q, env)).status).toBe(200);
    expect((await ask(Q, env, { "cf-connecting-ip": "203.0.113.8" })).status).toBe(429);
    expect(requests).toHaveLength(1);
  });

  it("doesn't call the model or use up the limit when nothing matches", async () => {
    const { kv, store } = fakeKV();
    const out: any = await (await ask({ question: "zzzqqqxxx" }, { ASK_RATELIMIT: kv })).json();
    expect(out.answer).toContain("No findings");
    expect(requests).toHaveLength(0);
    expect(store.size).toBe(0);
  });

  it.each(["???", "Как работает блокировка", "防火长城如何检测加密流量", "what is this about"])(
    "doesn't call the model for a question with no search terms: %s",
    async (question) => {
      const res = await ask({ question }, {}, { Accept: "text/event-stream" });
      const text = await res.text();
      expect(text).toContain("no English keywords");
      expect(text).not.toContain("claude-start");
      expect(requests).toHaveLength(0);
    },
  );

  it("returns the same bundle fields with no search terms as with no matches", async () => {
    const bundle = async (question: string) => ((await (await ask({ question })).json()) as any).bundle;
    const { question: _a, ...noTerms } = await bundle("???");
    const { question: _b, ...noMatch } = await bundle("zzzqqqxxx");
    expect(noTerms).toEqual(noMatch);
  });

  it("doesn't use up a client's slot when the shared counter can't be written", async () => {
    const { kv, store } = fakeKV();
    const put = kv.put.bind(kv);
    kv.put = (async (k: string, v: string) => {
      if (k.startsWith("ask:d:")) throw new Error("429");
      return put(k, v);
    }) as typeof kv.put;
    expect((await ask(Q, { ASK_RATELIMIT: kv })).status).toBe(503);
    expect(store.size).toBe(0);
  });

  it("hides upstream error details", async () => {
    mode = "error";
    const res = await ask(Q);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("UPSTREAM-DETAIL-7f3a");
  });

  it("reports a refusal, and marks an answer cut off by the length limit", async () => {
    mode = "refusal";
    expect(((await (await ask(Q)).json()) as any).error).toContain("declined");
    mode = "max_tokens";
    expect(((await (await ask(Q)).json()) as any).answer).toContain("cut short");
  });

  it("streams the events the page expects", async () => {
    const res = await ask(Q, {}, { Accept: "text/event-stream" });
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    const names = [...(await res.text()).matchAll(/^event: (.+)$/gm)].map((m) => m[1]);
    expect(names).toEqual(["searching", "bundle", "claude-start", "answer"]);
  });

  it("streams an error event without upstream details", async () => {
    mode = "error";
    const text = await (await ask(Q, {}, { Accept: "text/event-stream" })).text();
    expect(text).toContain("event: error");
    expect(text).not.toContain("UPSTREAM-DETAIL-7f3a");
  });

  it("aborts the model call when a JSON caller disconnects", async () => {
    mode = "hang";
    const caller = new AbortController();
    const res = ask(Q, {}, {}, caller.signal);
    while (requests.length === 0) await new Promise((r) => setTimeout(r, 5));
    caller.abort();
    await hungUp;
    expect((await res).status).toBe(502);
  });

  it("aborts the model call when the visitor leaves", async () => {
    mode = "hang";
    const res = await ask(Q, {}, { Accept: "text/event-stream" });
    const reader = res.body!.getReader();
    await reader.read();
    while (requests.length === 0) await new Promise((r) => setTimeout(r, 5));
    await reader.cancel();
    await hungUp;
  });
});

describe("rate limit keys", () => {
  it("groups IPv6 by /64 and unwraps mapped IPv4", () => {
    expect(clientKey("2001:db8:1:2:3:4:5:6")).toBe(clientKey("2001:db8:1:2::9"));
    expect(clientKey("2001:db8:1:2::1")).not.toBe(clientKey("2001:db8:1:3::1"));
    expect(clientKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });

  it("starts a new window each hour and refuses a corrupt counter", async () => {
    const { kv, store } = fakeKV();
    const limits = { perClientHour: 1, perDay: 10 };
    const t = Date.UTC(2026, 0, 1, 10, 30);
    expect((await takeSlot(kv, "a", limits, t)).ok).toBe(true);
    expect(await takeSlot(kv, "a", limits, t)).toEqual({ ok: false, reason: "client", retryAfterSec: 1800 });
    expect((await takeSlot(kv, "a", limits, t + 3_600_000)).ok).toBe(true);
    for (const bad of ["junk", "", " ", "-1", "1.5", "0x1", "1e3"]) {
      for (const k of store.keys()) store.set(k, bad);
      await expect(takeSlot(kv, "a", limits, t)).rejects.toThrow();
    }
  });
});
