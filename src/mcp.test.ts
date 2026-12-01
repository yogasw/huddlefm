import { expect, test } from "bun:test";
import { mcpResponse, type McpHost } from "./mcp.ts";
import type { IntegrationCommand } from "./integration.ts";

const ran: { userId: string; command: IntegrationCommand }[] = [];
const joined: { channel: string; threadTs: string; userId: string }[] = [];
const host = (change: Partial<McpHost> = {}): McpHost => ({
  token: "secret",
  actorId: "U01TESTADMIN",
  version: "1",
  session: (channel, threadTs) =>
    channel === "C01ALLOWED" && threadTs === "1.0"
      ? {
          id: "session",
          run: async (userId, command) => {
            ran.push({ userId, command });
            return { ok: true, type: command.type };
          },
        }
      : undefined,
  check: async (channel) =>
    channel === "C01ALLOWED"
      ? { ok: true, added: [] }
      : { ok: false, reason: "bot_invite_refused", error: "Add it first." },
  join: async (channel, threadTs, userId) => {
    joined.push({ channel, threadTs, userId });
    return { ok: true, joined: true };
  },
  ...change,
});
const post = (body: unknown, token = "secret") =>
  new Request("http://localhost/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
const call = async (name: string, args: Record<string, unknown>) => {
  const response = await mcpResponse(
    post({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    host(),
  );
  const { result } = (await response.json()) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  return {
    isError: !!result.isError,
    value: JSON.parse(result.content[0]!.text),
  };
};

test("is off without a token and refuses a wrong one", async () => {
  expect((await mcpResponse(post({}), host({ token: undefined }))).status).toBe(
    404,
  );
  expect((await mcpResponse(post({}, "wrong"), host())).status).toBe(401);
});

test("lists its tools", async () => {
  const response = await mcpResponse(
    post({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    host(),
  );
  const { result } = (await response.json()) as {
    result: { tools: { name: string }[] };
  };
  expect(result.tools.map((item) => item.name)).toContain("skip");
  expect(result.tools.map((item) => item.name)).toContain("move");
  for (const name of ["remove", "shuffle", "clear"])
    expect(result.tools.map((item) => item.name)).toContain(name);
});

test("acts on the session of the named thread, as the configured user", async () => {
  ran.length = 0;
  expect((await call("skip", {})).isError).toBe(true);
  expect((await call("skip", { channel: "C01ALLOWED" })).isError).toBe(true);
  expect(
    (await call("skip", { channel: "C01ALLOWED", thread_ts: "2.0" })).isError,
  ).toBe(true);
  expect(ran).toHaveLength(0);
  expect(
    await call("volume", {
      channel: "C01ALLOWED",
      thread_ts: "1.0",
      percent: 40,
    }),
  ).toEqual({
    isError: false,
    value: { ok: true, type: "volume" },
  });
  expect(ran).toEqual([
    {
      userId: "U01TESTADMIN",
      command: { type: "volume", channel: "C01ALLOWED", percent: 40 },
    },
  ]);
  expect((await call("sessions", {})).isError).toBe(true);
});

test("leaves by ending the thread's session", async () => {
  ran.length = 0;
  expect(
    await call("leave", { channel: "C01ALLOWED", thread_ts: "1.0" }),
  ).toEqual({ isError: false, value: { ok: true, type: "end" } });
  expect(ran[0]!.command.type).toBe("end");
});

test("joins a Huddle only with its thread and who asked", async () => {
  joined.length = 0;
  expect((await call("join", { channel: "C01ALLOWED" })).isError).toBe(true);
  expect(
    await call("join", { channel: "C01ALLOWED", thread_ts: "1.0", user: "U1" }),
  ).toEqual({ isError: false, value: { ok: true, joined: true } });
  expect(joined).toEqual([
    { channel: "C01ALLOWED", threadTs: "1.0", userId: "U1" },
  ]);
});

test("checks a channel by its id alone", async () => {
  expect((await call("check", {})).isError).toBe(true);
  expect(await call("check", { channel: "C01ALLOWED" })).toEqual({
    isError: false,
    value: { ok: true, added: [] },
  });
  expect((await call("check", { channel: "C01OTHER" })).isError).toBe(true);
});

test("changes only the settings it is given, dropping unknown modes", async () => {
  ran.length = 0;
  expect(
    (
      await call("settings", {
        channel: "C01ALLOWED",
        thread_ts: "1.0",
        autoplay: true,
        loopMode: "queue",
        duckingMode: "loud",
      })
    ).isError,
  ).toBe(false);
  expect(ran[0]!.command).toMatchObject({
    type: "settings",
    autoplay: true,
    loopMode: "queue",
  });
  expect(ran[0]!.command.duckingMode).toBeUndefined();
  expect(ran[0]!.command.autoplayMode).toBeUndefined();
});

test("credits a song to who asked the agent for it", async () => {
  ran.length = 0;
  for (const requested_by of [
    "U01TESTUSER",
    "<@U01TESTUSER>",
    "<@U01TESTUSER|dev>",
    "u01testuser",
  ])
    await call("add", {
      channel: "C01ALLOWED",
      thread_ts: "1.0",
      reference: "ref",
      requested_by,
    });
  expect(ran.map(({ command }) => command.requestedBy)).toEqual(
    Array(4).fill("U01TESTUSER"),
  );
  // Without who asked, the song still goes in, as a recommendation.
  const missing = await call("add", {
    channel: "C01ALLOWED",
    thread_ts: "1.0",
    reference: "ref",
  });
  expect(missing.isError).toBe(false);
  expect(missing.value.note).toContain("recommendation");
});

test("moves several songs in one call", async () => {
  ran.length = 0;
  const result = await call("move", {
    channel: "C01ALLOWED",
    thread_ts: "1.0",
    track_ids: ["t1", "t2", 3, ""],
    play_next: true,
  });
  expect(result.isError).toBe(false);
  expect(ran.at(-1)!.command).toMatchObject({
    type: "move",
    trackIds: ["t1", "t2"],
    playNext: true,
  });
  await call("move", {
    channel: "C01ALLOWED",
    thread_ts: "1.0",
    track_ids: ["t3"],
    position: 4,
  });
  expect(ran.at(-1)!.command).toMatchObject({ trackIds: ["t3"], position: 4 });
});

test("removes several songs one at a time, each once", async () => {
  ran.length = 0;
  const result = await call("remove", {
    channel: "C01ALLOWED",
    thread_ts: "1.0",
    track_ids: ["t1", "t2", "t1", 3, ""],
  });
  expect(result.isError).toBe(false);
  expect(ran.map(({ command }) => command)).toEqual([
    { type: "remove", channel: "C01ALLOWED", trackId: "t1" },
    { type: "remove", channel: "C01ALLOWED", trackId: "t2" },
  ]);
  expect(result.value.removed).toHaveLength(2);
  const empty = await call("remove", {
    channel: "C01ALLOWED",
    thread_ts: "1.0",
    track_ids: [],
  });
  expect(empty.isError).toBe(true);
});

test("shuffles and clears the queue", async () => {
  ran.length = 0;
  await call("shuffle", { channel: "C01ALLOWED", thread_ts: "1.0" });
  await call("clear", { channel: "C01ALLOWED", thread_ts: "1.0" });
  expect(ran.map(({ command }) => command.type)).toEqual(["shuffle", "clear"]);
});

test("passes how much history to return", async () => {
  ran.length = 0;
  expect(
    await call("history", {
      channel: "C01ALLOWED",
      thread_ts: "1.0",
      limit: 5,
    }),
  ).toEqual({ isError: false, value: { ok: true, type: "history" } });
  expect(ran).toEqual([
    {
      userId: "U01TESTADMIN",
      command: { type: "history", channel: "C01ALLOWED", limit: 5 },
    },
  ]);
});

test("song and strategy tools work without a Huddle thread", async () => {
  const { Database } = await import("bun:sqlite");
  const { SmartRecs } = await import("./smart.ts");
  const smart = new SmartRecs(new Database(":memory:"));
  const ask = async (name: string, args: Record<string, unknown>) => {
    const response = await mcpResponse(
      post({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
      host({ smart }),
    );
    const { result } = (await response.json()) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
    return {
      isError: !!result.isError,
      value: JSON.parse(result.content[0]!.text),
    };
  };
  const listed = await mcpResponse(
    post({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    host({ smart }),
  );
  const names = (
    (await listed.json()) as { result: { tools: { name: string }[] } }
  ).result.tools.map((item) => item.name);
  for (const name of [
    "recommend",
    "profile_set",
    "strategy_set",
    "strategy_eval",
    "strategy_rollback",
    "outcomes",
  ])
    expect(names).toContain(name);
  expect(
    (
      await ask("profile_set", {
        title: "Song",
        artist: "Band",
        genres: ["pop"],
      })
    ).isError,
  ).toBe(false);
  expect(
    (await ask("profile_get", { title: "Song", artist: "Band" })).value,
  ).toMatchObject({
    ok: true,
    profile: { genres: ["pop"] },
  });
  expect(
    (await ask("strategy_set", { weights: { shared: 2 }, note: "more shared" }))
      .value,
  ).toMatchObject({
    ok: true,
    status: "trial",
  });
  expect((await ask("strategy_get", {})).value).toMatchObject({
    active: { version: 0 },
    trial: { version: 1 },
  });
  expect((await ask("strategy_rollback", { version: 1 })).value).toEqual({
    ok: true,
    active: 1,
  });
});

test("sets and checks YouTube cookies without echoing them", async () => {
  const saved: string[] = [];
  const youtube: NonNullable<McpHost["youtube"]> = {
    status: () => ({ signedIn: saved.length > 0 }),
    setCookies: async (text) => {
      saved.push(text);
      return { ok: true, verdict: "works" };
    },
    check: async () => ({ ok: false, verdict: "blocked", reason: "refused" }),
  };
  const ask = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await mcpResponse(
      post({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
      host({ youtube }),
    );
    const { result } = (await response.json()) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
    return { isError: !!result.isError, text: result.content[0]!.text };
  };
  expect((await ask("youtube_cookies_set")).isError).toBe(true);
  const set = await ask("youtube_cookies_set", { cookies: "secret-line" });
  expect(set.isError).toBe(false);
  expect(set.text).not.toContain("secret-line");
  expect(JSON.parse(set.text).verdict).toBe("works");
  expect(saved).toEqual(["secret-line"]);
  expect(JSON.parse((await ask("youtube_cookies_status")).text)).toEqual({
    ok: true,
    signedIn: true,
  });
  const check = await ask("youtube_cookies_check");
  expect(check.isError).toBe(true);
  expect(JSON.parse(check.text).verdict).toBe("blocked");
});

test("lists YouTube cookie tools only when the host has them", async () => {
  const names = async (change: Partial<McpHost>) => {
    const response = await mcpResponse(
      post({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      host(change),
    );
    const { result } = (await response.json()) as {
      result: { tools: { name: string }[] };
    };
    return result.tools.map((tool) => tool.name);
  };
  expect(await names({})).not.toContain("youtube_cookies_set");
  expect(
    await names({
      youtube: {
        status: () => ({}),
        setCookies: async () => ({}),
        check: async () => ({}),
      },
    }),
  ).toContain("youtube_cookies_set");
});
