// DomRobot session handling for inwx-mcp (INFRA-142, ported from the domain-manager fix for INFRA-121).
//
// One session per process: INWX rejects a TOTP code that is used a second time inside its 30 s window, so the server logs
// in once, keeps the session and logs in again only when the session is dead.
//
// Every login runs on a new ApiClient without a cookie. Measured against INWX live on 2026-11-29 (session ended with
// account.logout, not by expiry):
// - every call on a dead session answers 2002 "Command use error";
// - account.login sent with the cookie of a dead session answers 1000 with tfa GOOGLE-AUTH, but without Set-Cookie;
// - domrobot-client sets its cookie after account.login to that Set-Cookie header (lib/domrobot.js), so to null, and
//   account.unlock then goes out without a session and gets 2002.
// A re-login on the old client therefore failed with "2002 Command use error". A new client has no cookie to send.
import { ApiClient, Language } from "domrobot-client";
import { generateSync } from "otplib";

export type ApiResponse = { code: number; msg?: string; resData?: unknown; reasonCode?: string; reason?: string };

export type InwxConfig = {
  apiUrl: string;
  username: string;
  password: string;
  // Base32 TOTP secret; empty or undefined when the account has no 2FA.
  sharedSecret?: string;
  // Deadline per HTTP request; defaults to INWX_TIMEOUT_MS.
  timeoutMs?: number;
};

export type CallOptions = { timeoutMs?: number };

// domrobot-client calls fetch without a signal (lib/domrobot.js); without a deadline a call would hang until the undici
// defaults (300 s).
export const INWX_TIMEOUT_MS = 30_000;
// domain.getPrices returns all 2200+ TLDs in one answer; its duration is not measured against INWX, so it gets more room.
export const INWX_PRICES_TIMEOUT_MS = 120_000;
export const TOTP_STEP_MS = 30_000;
// Margin for clock skew to INWX when a re-login waits for the next TOTP window.
const TOTP_WAIT_MARGIN_MS = 1_000;
// Deadline for account.info (session probe) and account.logout when a session is dropped.
const SESSION_HOUSEKEEPING_TIMEOUT_MS = 10_000;
// 2002 = dead session (also a plain method error, see sessionAlive), 2200/2201 = not logged in / session expired.
const SESSION_DEAD = new Set([2002, 2200, 2201]);

// callApi spreads its sixth argument (nextjsOptions) over the fetch options; that gives every request an AbortSignal,
// including account.login and account.unlock, which login() sends through callApi.
class TimedApiClient extends ApiClient {
  constructor(apiUrl: string, readonly timeoutMs: number) {
    super(apiUrl, Language.EN, false);
  }
  override callApi(apiMethod: string, methodParams: Record<string, unknown> = {}, clientTransactionId?: string, language?: string, cacheOption?: Parameters<ApiClient["callApi"]>[4], nextjsOptions?: object): Promise<unknown> {
    return super.callApi(apiMethod, methodParams, clientTransactionId, language, cacheOption, { signal: AbortSignal.timeout(this.timeoutMs), ...nextjsOptions });
  }
}

// domrobot-client 4 generates the TOTP code with otplib 13, which throws for a secret under 16 or over 64 bytes or with
// invalid Base32. This runs the same generator at startup, so a bad secret fails there and not on the first tool call.
// Returns the reason or null. The reason is chosen by error class: otplib's length errors name byte counts only and are
// passed on; every other error (the Base32 decoder names the offending character, 'Unknown letter "1"') becomes a fixed
// text, so the reason never contains any character of the secret. A secret made only of Base32 characters (any case,
// and trailing "=") that still fails has a length that gives no whole bytes (for example 30 of 32 characters copied),
// too much padding, or a last character whose unused bits are not zero (a typo in the last character, or 31 of 32
// characters copied); it gets its own
// fixed text, so nobody looks for a character outside the alphabet that is not there.
const LENGTH_ERRORS = new Set(["SecretTooShortError", "SecretTooLongError"]);
export const INVALID_BASE32 = "not valid Base32 (only A-Z and 2-7, no spaces)";
export const INCOMPLETE_BASE32 = "not valid Base32 (incomplete length, too much padding or wrong last character)";
export function sharedSecretProblem(secret: string): string | null {
  try {
    generateSync({ secret });
    return null;
  } catch (e) {
    if (e instanceof Error && LENGTH_ERRORS.has(e.name)) return e.message;
    return /^[A-Z2-7]+=*$/i.test(secret) ? INCOMPLETE_BASE32 : INVALID_BASE32;
  }
}

const isSuccess = (code: number) => code >= 1000 && code < 2000;
const nextTotpWindow = (now: number) => (Math.floor(now / TOTP_STEP_MS) + 1) * TOTP_STEP_MS;

function timeoutMessage(e: unknown, method: string, ms: number): Error | null {
  const name = (e as { name?: string } | null)?.name;
  return name === "TimeoutError" ? new Error(`INWX ${method}: no answer after ${ms} ms`) : null;
}

// probe: running account.info check whether the session is really dead after 2002/2200/2201, shared by parallel calls
// that got such an answer at the same time.
type Session = { client: TimedApiClient; probe?: Promise<boolean> };

export function createInwx(cfg: InwxConfig) {
  const timeoutMs = cfg.timeoutMs ?? INWX_TIMEOUT_MS;
  const secret = cfg.sharedSecret || undefined;
  let session: Session | null = null;
  let loginChain: Promise<unknown> = Promise.resolve();
  // A failed login (rejected, timeout, network error) holds for every call until the next TOTP window starts. A new
  // attempt in the same window would send the same TOTP code, which INWX rejects after a failed or unanswered login.
  let loginFailure: { error: Error; until: number } | null = null;
  // TOTP window of the last successful login. If a session dies inside that window, the re-login waits for the next
  // window plus TOTP_WAIT_MARGIN_MS instead of sending the used code again; at most 31 s.
  let lastLoginWindow: number | null = null;

  // Ends a dropped session (best effort): errors and timeouts are ignored. Without a cookie there is no session to end.
  async function logoutQuietly(client: TimedApiClient): Promise<void> {
    if (client.getCookie() == null) return;
    try {
      await client.callApi("account.logout", {}, undefined, undefined, undefined, { signal: AbortSignal.timeout(SESSION_HOUSEKEEPING_TIMEOUT_MS) });
    } catch {
      // best effort
    }
  }

  // stale: the session that just answered 2002/2200/2201. If another one is logged in by now (a parallel call already
  // logged in again), that one is used; otherwise this logs in again.
  async function ensureLogin(stale: Session | null = null): Promise<Session> {
    if (session && session !== stale) return session;
    if (loginFailure && Date.now() < loginFailure.until) throw loginFailure.error;
    // Logins are serialised so that parallel calls share one login and never send the same TOTP code twice.
    const attempt = loginChain.catch(() => {}).then(async (): Promise<Session> => {
      if (session && session !== stale) return session;
      if (loginFailure && Date.now() < loginFailure.until) throw loginFailure.error;
      const fail = (error: Error) => {
        loginFailure = { error, until: nextTotpWindow(Date.now()) };
        return error;
      };
      const now = Date.now();
      if (secret && lastLoginWindow === Math.floor(now / TOTP_STEP_MS)) await new Promise((r) => setTimeout(r, nextTotpWindow(now) - now + TOTP_WAIT_MARGIN_MS));
      // New client: no cookie of a dead or half logged-in session (see the header).
      const client = new TimedApiClient(cfg.apiUrl, timeoutMs);
      let r: ApiResponse;
      try {
        r = (await client.login(cfg.username, cfg.password, secret)) as ApiResponse;
      } catch (e) {
        // account.login may have opened a tfa-locked session before the unlock step failed, so end it.
        await logoutQuietly(client);
        // domrobot-client rejects with a string when INWX asks for 2FA and no secret is set.
        throw fail(timeoutMessage(e, "account.login", timeoutMs) ?? new Error(`INWX login failed: ${e instanceof Error ? e.message : String(e)}`));
      }
      if (r.code !== 1000) {
        // For example account.unlock rejected: the session from account.login stays tfa-locked at INWX, so end it.
        await logoutQuietly(client);
        throw fail(new Error(`INWX login failed: ${r.code} ${r.msg ?? ""}`.trim()));
      }
      loginFailure = null;
      lastLoginWindow = Math.floor(Date.now() / TOTP_STEP_MS);
      session = { client };
      return session;
    });
    loginChain = attempt;
    return attempt;
  }

  // 2002/2200/2201 also come back for a method error on a live session. So account.info runs on the old client first:
  // only if that answers 2002/2200/2201 too (or does not answer), the session counts as dead.
  function sessionAlive(s: Session): Promise<boolean> {
    s.probe ??= s.client
      .callApi("account.info", {}, undefined, undefined, undefined, { signal: AbortSignal.timeout(SESSION_HOUSEKEEPING_TIMEOUT_MS) })
      .then((r) => !SESSION_DEAD.has((r as ApiResponse).code))
      .catch(() => false)
      .then((alive) => {
        // A positive result holds only for the calls waiting on it; if the session dies later, the next error probes again.
        if (alive) s.probe = undefined;
        return alive;
      });
    return s.probe;
  }

  // Calls the API, logging in lazily. On 2002/2200/2201 with a session confirmed dead, it logs in again on a new client
  // and retries once. Codes 1000-1999 are success; anything else throws with INWX's code, message and reason.
  async function call<T = unknown>(method: string, params: Record<string, unknown> = {}, opts: CallOptions = {}): Promise<T> {
    const send = async (c: TimedApiClient) => {
      const ms = opts.timeoutMs ?? c.timeoutMs;
      try {
        return (await c.callApi(method, params, undefined, undefined, undefined, { signal: AbortSignal.timeout(ms) })) as ApiResponse;
      } catch (e) {
        throw timeoutMessage(e, method, ms) ?? e;
      }
    };
    const s = await ensureLogin();
    let r = await send(s.client);
    // If session is no longer s, a parallel call has already found s dead and dropped it.
    if (SESSION_DEAD.has(r.code) && (session !== s || !(await sessionAlive(s)))) {
      if (session === s) {
        session = null;
        await logoutQuietly(s.client);
      }
      r = await send((await ensureLogin(s)).client);
    }
    if (!isSuccess(r.code)) {
      const detail = [r.msg, r.reasonCode, r.reason].filter(Boolean).join(" | ");
      throw new Error(`INWX ${method} failed: ${r.code} ${detail}`.trim());
    }
    return (r.resData ?? {}) as T;
  }

  return { call };
}
