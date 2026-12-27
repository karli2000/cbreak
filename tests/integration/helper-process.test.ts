import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authFileName } from "../../plugin/helper/auth";
import { adminClient, bareUser, env, hasDb, runId, setup, teardown, testRoom, userClient } from "./_env";
import { cleanupHelpers, makeDataDir, startHelper } from "./_helper";

beforeAll(setup, 60_000);
afterAll(async () => {
  cleanupHelpers();
  await teardown();
});

const sessionOf = async (u: { auth: { getSession(): Promise<{ data: { session: any } }> } }) =>
  (await u.auth.getSession()).data.session!;

test("says hello and reports auth", async () => {
  const u = await userClient("hp1");
  const h = await startHelper({ session: await sessionOf(u) });
  expect(statSync(h.socket).isSocket()).toBe(true);
  const ev = await h.waitFor("auth");
  expect(ev).toMatchObject({ type: "auth", state: "ready", nickname: `hp1_${runId}` });
  expect(await h.stop()).toBe(0);

  const h2 = await startHelper();
  expect(await h2.waitFor("auth")).toMatchObject({ state: "signed_out" });
  await h2.stop();
});

test("ping and status work signed out; other routes do not", async () => {
  const h = await startHelper();
  expect(await h.call("/ping")).toEqual({ ok: true, data: {} });
  expect(await h.call("/status")).toEqual({ ok: true, data: { auth: { state: "signed_out" }, room: null } });
  expect(await h.call("/nickname/check", { nick: "abc" })).toMatchObject({ ok: false, code: "not_signed_in" });
  await h.stop();
});

test("unknown path is 404 and bad json is 400", async () => {
  const h = await startHelper();
  const res = await fetch("http://localhost/nope", { unix: h.socket, method: "POST", body: "{}" } as RequestInit);
  expect(res.status).toBe(404);
  const bad = await fetch("http://localhost/ping", { unix: h.socket, method: "POST", body: "{nope" } as RequestInit);
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({ ok: false, code: "bad_request" });
  await h.stop();
});

// a first claim needs a GitHub identity, which only a database connection can give a test user
test.skipIf(!hasDb())("claims a nickname and accepts rules", async () => {
  const u = await bareUser(true);
  const h = await startHelper({ session: await sessionOf(u) });
  expect(await h.waitFor("auth")).toMatchObject({ state: "needs_nickname" });
  const nick = `hp_${runId}`;
  expect(await h.call("/nickname/check", { nick })).toEqual({ ok: true, data: { available: true } });
  expect(await h.call("/nickname/claim", { nick })).toEqual({ ok: true, data: { nickname: nick } });
  expect(await h.waitFor("auth")).toMatchObject({ state: "needs_rules", nickname: nick });
  expect(await h.call("/rules/accept")).toEqual({ ok: true, data: {} });
  expect(await h.waitFor("auth")).toMatchObject({ state: "ready", nickname: nick });
  await h.stop();
});

test("maps RPC errors to codes", async () => {
  const u = await bareUser();
  const h = await startHelper({ session: await sessionOf(u) });
  await h.waitFor("auth");
  expect(await h.call("/nickname/claim", { nick: "admin" })).toMatchObject({ ok: false, code: "nickname_reserved" });
  // an auth user without a GitHub identity gets no profile (migration 20261117000100)
  expect(await h.call("/nickname/claim", { nick: `hpx_${runId}` })).toMatchObject({ ok: false, code: "github_required" });
  await h.stop();
});

test("writes the auth file with mode 600; logout leaves no token in it and ends the session on the server", async () => {
  const u = await userClient("hp2");
  const session = await sessionOf(u);
  const h = await startHelper({ session });
  await h.waitFor("auth");
  const f = join(h.dataDir, authFileName(env().url)); // auth-127.0.0.1_54321.json: the local stack's own file
  expect(statSync(f).mode & 0o777).toBe(0o600);
  expect(readFileSync(f, "utf8")).toContain(session.refresh_token);
  expect(await h.call("/logout")).toEqual({ ok: true, data: {} });
  expect(await h.waitFor("auth")).toMatchObject({ state: "signed_out" });
  // 0.3.12: a marker naming the ended session stays (no token), so no other helper writes the login back
  const left = JSON.parse(readFileSync(f, "utf8"));
  expect(left.session).toBeNull();
  expect(left.ended).toHaveLength(1);
  expect(JSON.stringify(left)).not.toContain(session.refresh_token);
  expect(JSON.stringify(left)).not.toContain(session.access_token);
  expect(statSync(f).mode & 0o777).toBe(0o600);
  expect(await h.call("/status")).toMatchObject({ ok: true, data: { auth: { state: "signed_out" } } });
  // the server ended the session: its refresh token is dead
  const res = await fetch(`${env().url}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: { apikey: env().anonKey, "content-type": "application/json" },
    body: JSON.stringify({ refresh_token: session.refresh_token }),
  });
  expect(res.status).toBeGreaterThanOrEqual(400);
  await h.stop();
});

test("a logout in one helper signs out a second helper of the same login, and the login is not written back", async () => {
  const u = await userClient("hp2b");
  const session = await sessionOf(u);
  const a = await startHelper({ session });
  const b = await startHelper({ env: { CBREAK_DATA_DIR: a.dataDir, CBREAK_TICK_MS: "300" } }); // the same data folder
  expect(await a.waitFor("auth")).toMatchObject({ state: "ready" });
  expect(await b.waitFor("auth")).toMatchObject({ state: "ready" });
  expect(await b.call("/join", { room: testRoom })).toMatchObject({ ok: true, data: { room: testRoom } }); // b is on a break
  expect(await a.call("/logout")).toEqual({ ok: true, data: {} });
  expect(await b.waitFor("auth", (e) => e.state === "signed_out", 5000)).toMatchObject({ state: "signed_out" });
  // the mod is told that the room is gone, so the break ends instead of showing a dead room
  expect(await b.waitFor("room_lost", undefined, 5000)).toMatchObject({ code: "not_signed_in" });
  expect(await b.call("/status")).toMatchObject({ ok: true, data: { auth: { state: "signed_out" }, room: null } });
  expect(await b.call("/nickname/check", { nick: "whoever" })).toMatchObject({ ok: false, code: "not_signed_in" });
  await Bun.sleep(700); // two more ticks of b
  const f = join(a.dataDir, authFileName(env().url));
  expect(JSON.parse(readFileSync(f, "utf8")).session).toBeNull();
  await a.stop();
  await b.stop();
});

test("a helper that lost its login follows a new login made in another helper, and says so", async () => {
  const first = await userClient("hp2c");
  const second = await userClient("hp2d");
  const a = await startHelper({ session: await sessionOf(first) });
  const b = await startHelper({ env: { CBREAK_DATA_DIR: a.dataDir, CBREAK_TICK_MS: "300" } });
  expect(await a.waitFor("auth")).toMatchObject({ state: "ready", nickname: first.nickname });
  expect(await b.waitFor("auth")).toMatchObject({ state: "ready", nickname: first.nickname });
  expect(await a.call("/logout")).toEqual({ ok: true, data: {} });
  expect(await b.waitFor("auth", (e) => e.state === "signed_out", 5000)).toMatchObject({ state: "signed_out" });
  // someone signs in anew (here: the file gets another account's login, as a login in `a` would write it)
  const f = join(a.dataDir, authFileName(env().url));
  const was = JSON.parse(readFileSync(f, "utf8"));
  writeFileSync(f, JSON.stringify({ ...was, session: await sessionOf(second) }), { mode: 0o600 });
  expect(await b.waitFor("auth", (e) => e.state === "ready", 5000)).toMatchObject({ nickname: second.nickname });
  expect(await b.call("/status")).toMatchObject({ ok: true, data: { auth: { state: "ready", nickname: second.nickname } } });
  // the first login stays ended next to the new one
  expect(JSON.parse(readFileSync(f, "utf8")).ended).toEqual(was.ended);
  await a.stop();
  await b.stop();
});

test("without a network, logout still answers and leaves no token behind", async () => {
  const u = await userClient("hp2e");
  const session = await sessionOf(u);
  // a backend nobody listens on: every request is refused
  const dead = "http://127.0.0.1:1";
  const dataDir = makeDataDir();
  const f = join(dataDir, authFileName(dead));
  writeFileSync(f, JSON.stringify({ version: 1, url: dead, session }), { mode: 0o600 });
  const h = await startHelper({ env: { CBREAK_DATA_DIR: dataDir, CBREAK_SUPABASE_URL: dead } });
  await h.waitFor("auth"); // signed_out: the login could not be checked
  const started = Date.now();
  expect(await h.call("/logout")).toEqual({ ok: true, data: {} });
  expect(Date.now() - started).toBeLessThan(10_000);
  const left = readFileSync(f, "utf8");
  expect(left).not.toContain(session.refresh_token);
  expect(JSON.parse(left).session).toBeNull();
  await h.stop();
}, 30_000);

test("exits and leaves after idle timeout", async () => {
  const u = await userClient("hp3");
  const h = await startHelper({ session: await sessionOf(u), env: { CBREAK_IDLE_EXIT_MS: "1500" } });
  await h.waitFor("auth");
  const a = adminClient();
  expect(await h.call("/join", { room: testRoom })).toMatchObject({ ok: true, data: { room: testRoom } });
  const { data: joined } = await a.from("occupancy").select("user_id").eq("user_id", u.userId);
  expect(joined).toHaveLength(1);
  const code = await Promise.race([h.proc.exited, Bun.sleep(5000).then(() => "timeout")]);
  expect(code).toBe(0);
  const { data } = await a.from("occupancy").select("user_id").eq("user_id", u.userId);
  expect(data).toEqual([]);
});

test("exits when its parent dies", async () => {
  const main = join(import.meta.dir, "../../plugin/helper/main.ts");
  const out = join(makeDataDir(), "out.ndjson");
  const sh = Bun.spawn(["sh", "-c", `bun ${main} >${out} & echo $!; wait`], {
    stdout: "pipe",
    env: { ...process.env, CBREAK_DATA_DIR: makeDataDir(), CBREAK_NO_BROWSER: "1" },
  });
  const reader = (sh.stdout as ReadableStream<Uint8Array>).getReader();
  const pid = Number(new TextDecoder().decode((await reader.read()).value).trim());
  expect(pid).toBeGreaterThan(1);
  for (let i = 0; i < 100 && !(await Bun.file(out).text().catch(() => "")).includes("hello"); i++) await Bun.sleep(100);
  process.kill(pid, 0); // alive
  sh.kill("SIGKILL");
  const deadline = Date.now() + 5000;
  let dead = false;
  while (Date.now() < deadline && !dead) {
    try {
      process.kill(pid, 0);
      await Bun.sleep(100);
    } catch {
      dead = true;
    }
  }
  if (!dead) process.kill(pid, "SIGKILL");
  expect(dead).toBe(true);
});

test("SIGTERM exits 0 and removes the socket", async () => {
  const h = await startHelper();
  expect(statSync(h.socket).isSocket()).toBe(true);
  expect(await h.stop()).toBe(0);
  expect(() => statSync(h.socket)).toThrow();
});
