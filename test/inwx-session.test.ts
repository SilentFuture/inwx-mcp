// INFRA-142: re-login after a dead session. A local HTTP server plays the DomRobot with the session behaviour measured
// against INWX live on 2026-11-29 (INFRA-121):
// - account.login without a cookie: 1000, tfa GOOGLE-AUTH, Set-Cookie domrobot=<new session>.
// - account.unlock with the cookie of the locked session and an unused TOTP code: 1000.
// - every call on a dead session (expired or logged out): 2002 "Command use error".
// - account.login WITH the cookie of a dead session: 1000 and tfa, but NO Set-Cookie; domrobot-client then sets its
//   cookie to null, account.unlock goes out without a session and gets 2002.
// Assumptions of the fake, not measured: a TOTP code used a second time gets 2200 (seen in 2026-09, not re-measured), account.logout
// ends a live session with 1500 (measured for an active one only) and answers 2002 on a dead one, domain.bad is a
// method error with 2002 on a live session, and an account without 2FA (fake.tfa false) answers account.login with
// tfa "0", a session that is active at once and, with the cookie of a dead session, no Set-Cookie either. No call goes
// to INWX.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createInwx, INCOMPLETE_BASE32, INVALID_BASE32, sharedSecretProblem } from "../src/inwx.js";

// Test secret (Base32, 20 bytes), not a real one.
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

type State = "locked" | "active" | "dead";
const sessions = new Map<string, State>();
const usedTans = new Set<string>();
const fake = { unlock: "ok" as "ok" | "reject", tfa: true };
let nextId = 1;
type Seen = { method: string; cookie: string | null; code: number; at: number };
const seen: Seen[] = [];

const sessionOf = (cookie: string | undefined) => /domrobot=([^;,\s]+)/.exec(cookie ?? "")?.[1] ?? null;

function handler(req: IncomingMessage, res: ServerResponse) {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const { method, params } = JSON.parse(body) as { method: string; params: Record<string, unknown> };
    const sid = sessionOf(req.headers.cookie);
    const answer = (o: { code: number; msg?: string; resData?: unknown }, headers: Record<string, string> = {}) => {
      seen.push({ method, cookie: sid, code: o.code, at: Date.now() });
      res.writeHead(200, { "content-type": "application/json", ...headers }).end(JSON.stringify(o));
    };
    if (method === "account.login") {
      const tfa = fake.tfa ? "GOOGLE-AUTH" : "0";
      if (sid && sessions.has(sid)) {
        if (fake.tfa) sessions.set(sid, "locked");
        return answer({ code: 1000, resData: { tfa } });
      }
      const id = `s${nextId++}`;
      sessions.set(id, fake.tfa ? "locked" : "active");
      return answer({ code: 1000, resData: { tfa } }, { "set-cookie": `domrobot=${id}; path=/` });
    }
    if (method === "account.unlock") {
      if (!sid || sessions.get(sid) !== "locked") return answer({ code: 2002, msg: "Command use error" });
      const tan = String(params.tan);
      if (fake.unlock === "reject" || usedTans.has(tan)) return answer({ code: 2200, msg: "Authentication error" });
      usedTans.add(tan);
      sessions.set(sid, "active");
      return answer({ code: 1000 });
    }
    if (method === "account.logout") {
      if (!sid || !sessions.has(sid) || sessions.get(sid) === "dead") return answer({ code: 2002, msg: "Command use error" });
      sessions.set(sid, "dead");
      return answer({ code: 1500, msg: "Command completed successfully; ending session" });
    }
    if (!sid || sessions.get(sid) !== "active") return answer({ code: 2002, msg: "Command use error" });
    if (method === "domain.bad") return answer({ code: 2002, msg: "Command use error" });
    return answer({ code: 1000, resData: { method } });
  });
}

// As after a day without calls: INWX has ended every session.
const expireAll = () => {
  for (const id of sessions.keys()) sessions.set(id, "dead");
};
const trace = () => seen.map((s) => `${s.method} ${s.cookie ?? "-"} ${s.code}`);

describe("INWX: re-login after a dead session (INFRA-142)", () => {
  let server: Server;
  let url: string;
  const inwx = (secret = SECRET) => createInwx({ apiUrl: url, username: "test-only-user", password: "test-only-password", sharedSecret: secret });
  beforeAll(async () => {
    server = createServer(handler);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/jsonrpc/`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
  });
  beforeEach(() => {
    sessions.clear();
    usedTans.clear();
    seen.length = 0;
    nextId = 1;
    fake.unlock = "ok";
    fake.tfa = true;
  });

  it("session dead after a day: the next call logs in again without the old cookie and succeeds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { call } = inwx();
      vi.setSystemTime(Date.UTC(2026, 10, 28, 10, 48, 59));
      expect(await call("domain.list")).toEqual({ method: "domain.list" });
      expireAll();
      vi.setSystemTime(Date.UTC(2026, 10, 29, 10, 48, 59));
      expect(await call("domain.list")).toEqual({ method: "domain.list" });
      expect(trace()).toEqual([
        "account.login - 1000",
        "account.unlock s1 1000",
        "domain.list s1 1000",
        "domain.list s1 2002",
        "account.info s1 2002",
        "account.logout s1 2002",
        "account.login - 1000",
        "account.unlock s2 1000",
        "domain.list s2 1000",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("three parallel calls on the dead session: exactly one re-login, all succeed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { call } = inwx();
      vi.setSystemTime(Date.UTC(2026, 10, 28, 12, 0, 5));
      await call("domain.check");
      expireAll();
      vi.setSystemTime(Date.UTC(2026, 10, 29, 12, 0, 5));
      const rs = await Promise.all([call("domain.check"), call("domain.info"), call("domain.log")]);
      expect(rs).toEqual([{ method: "domain.check" }, { method: "domain.info" }, { method: "domain.log" }]);
      const logins = seen.filter((s) => s.method === "account.login");
      expect(logins).toHaveLength(2);
      expect(logins.every((s) => s.cookie === null)).toBe(true);
      // One shared probe and one logout of the dead session, not one per call.
      expect(seen.filter((s) => s.method === "account.info")).toHaveLength(1);
      expect(seen.filter((s) => s.method === "account.logout")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("unlock rejected: the login in the next TOTP window runs on a new client without a cookie", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { call } = inwx();
      vi.setSystemTime(Date.UTC(2026, 10, 29, 12, 0, 5));
      fake.unlock = "reject";
      await expect(call("domain.info")).rejects.toThrow("INWX login failed: 2200 Authentication error");
      // Same TOTP window: the failure is shared, no second login with the same code.
      await expect(call("domain.info")).rejects.toThrow("INWX login failed: 2200 Authentication error");
      fake.unlock = "ok";
      vi.setSystemTime(Date.UTC(2026, 10, 29, 12, 0, 35));
      expect(await call("domain.info")).toEqual({ method: "domain.info" });
      expect(trace()).toEqual([
        "account.login - 1000",
        "account.unlock s1 2200",
        "account.logout s1 1500",
        "account.login - 1000",
        "account.unlock s2 1000",
        "domain.info s2 1000",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("2002 on a live session (method error): account.info confirms it, the error goes to the caller, no re-login", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { call } = inwx();
      vi.setSystemTime(Date.UTC(2026, 10, 29, 12, 0, 5));
      await call("domain.info");
      await expect(call("domain.bad")).rejects.toThrow("INWX domain.bad failed: 2002 Command use error");
      expect(await call("domain.info")).toEqual({ method: "domain.info" });
      // If it dies afterwards after all, the next error probes again (the positive result does not stick to the session).
      expireAll();
      vi.setSystemTime(Date.UTC(2026, 10, 29, 12, 1, 5));
      expect(await call("domain.info")).toEqual({ method: "domain.info" });
      expect(trace()).toEqual([
        "account.login - 1000",
        "account.unlock s1 1000",
        "domain.info s1 1000",
        "domain.bad s1 2002",
        "account.info s1 1000",
        "domain.info s1 1000",
        "domain.info s1 2002",
        "account.info s1 2002",
        "account.logout s1 2002",
        "account.login - 1000",
        "account.unlock s2 1000",
        "domain.info s2 1000",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("session dies in the TOTP window of its login: the re-login waits for the next window and sends a new code", async () => {
    // Date keeps running with real time (shouldAdvanceTime), from 300 ms before the window changes.
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    try {
      const { call } = inwx();
      vi.setSystemTime(Date.UTC(2026, 10, 29, 12, 0, 29, 700));
      await call("domain.info");
      expireAll();
      expect(await call("domain.info")).toEqual({ method: "domain.info" });
      const unlocks = seen.filter((s) => s.method === "account.unlock");
      expect(unlocks.map((s) => s.code)).toEqual([1000, 1000]);
      expect(Math.floor(unlocks[1]!.at / 30_000)).toBe(Math.floor(unlocks[0]!.at / 30_000) + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("account without 2FA, session dies in the window of its login: the re-login does not wait, no account.unlock", async () => {
    // No secret means no TOTP code that could be sent twice, so there is nothing to wait for. Date runs with real time.
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    try {
      fake.tfa = false;
      const { call } = inwx("");
      vi.setSystemTime(Date.UTC(2026, 10, 29, 12, 0, 1));
      await call("domain.info");
      expireAll();
      const t0 = performance.now();
      expect(await call("domain.info")).toEqual({ method: "domain.info" });
      expect(performance.now() - t0).toBeLessThan(1000);
      expect(trace()).toEqual([
        "account.login - 1000",
        "domain.info s1 1000",
        "domain.info s1 2002",
        "account.info s1 2002",
        "account.logout s1 2002",
        "account.login - 1000",
        "domain.info s2 1000",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("INWX_SHARED_SECRET check (domrobot-client 4 / otplib 13)", () => {
  it("accepts a 20-byte Base32 secret", () => {
    expect(sharedSecretProblem(SECRET)).toBeNull();
  });

  it("rejects a 10-byte secret, naming lengths only", () => {
    const secret = "JBSWY3DPEHPK3PXP";
    expect(sharedSecretProblem(secret)).toBe("Secret must be at least 16 bytes (128 bits), got 10 bytes");
  });

  it("rejects a secret over 64 bytes, naming lengths only", () => {
    expect(sharedSecretProblem("A".repeat(120))).toBe("Secret must not exceed 64 bytes, got 75 bytes");
  });

  // The Base32 decoder names the offending character; the reason is a fixed text instead, also for a quote.
  for (const last of ["1", '"', " ", "-"]) {
    it(`rejects invalid Base32 ending in ${JSON.stringify(last)} with a fixed text`, () => {
      expect(sharedSecretProblem(`JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PX${last}`)).toBe(INVALID_BASE32);
    });
  }

  // Only Base32 characters (any case), but the length gives no whole bytes, there is too much padding or the unused bits
  // of the last character are not zero: a text about length and last character, not about the character set.
  for (const [label, secret] of [
    ["30 of 32 characters (no whole bytes)", "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3P"],
    ["31 of 32 characters (wrong last character)", "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PX"],
    ["31 of 32 characters, lowercase", "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PX".toLowerCase()],
    ["excess padding", "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP===="],
    ["wrong last character at a valid length", "JBSWY3DPEHPK3PXPJBSWY3DPEF"],
  ]) {
    it(`rejects ${label} with the incomplete-length text`, () => {
      expect(INCOMPLETE_BASE32).toBe("not valid Base32 (incomplete length, too much padding or wrong last character)");
      expect(sharedSecretProblem(secret!)).toBe(INCOMPLETE_BASE32);
    });
  }
});
