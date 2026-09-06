#!/usr/bin/env node
// inwx-mcp - MCP server for the INWX DomRobot JSON-RPC API.
//
// Environment:
//   INWX_USERNAME       INWX login (required)
//   INWX_PASSWORD       INWX password (required)
//   INWX_SHARED_SECRET  TOTP shared secret, only if 2FA is enabled on the account
//   INWX_ENV            "live" (default) or "ote" (test system, separate account at ote.inwx.com)
//
// Every tool talks to the API of the environment above. In "live" mode, transfers,
// registrations and renewals cost real money. Read tools are safe; write tools are
// named with a verb (transfer, update, renew, create, delete) and say so in their description.

import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { ApiClient, Language } from "domrobot-client";
import * as z from "zod/v4";

type ApiResponse = { code: number; msg?: string; resData?: unknown; reasonCode?: string; reason?: string };

const ENV = (process.env.INWX_ENV ?? "live").toLowerCase();
const USERNAME = process.env.INWX_USERNAME ?? "";
const PASSWORD = process.env.INWX_PASSWORD ?? "";
const SHARED_SECRET = process.env.INWX_SHARED_SECRET ?? "";

if (!USERNAME || !PASSWORD) {
  console.error("inwx-mcp: INWX_USERNAME and INWX_PASSWORD must be set");
  process.exit(1);
}

const apiUrl = ENV === "ote" ? ApiClient.API_URL_OTE : ApiClient.API_URL_LIVE;
const client = new ApiClient(apiUrl, Language.EN, false);
let loggedIn = false;

async function login(): Promise<void> {
  const r = (await client.login(USERNAME, PASSWORD, SHARED_SECRET || undefined)) as ApiResponse;
  if (r.code !== 1000) throw new Error(`INWX login failed: ${r.code} ${r.msg ?? ""}`);
  loggedIn = true;
}

// Calls the API, logging in lazily and re-logging once if the session expired (code 2200/2201).
async function call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  if (!loggedIn) await login();
  let r = (await client.callApi(method, params)) as ApiResponse;
  // 2200/2201 = not logged in / session expired. 2002 ("Command use error") is what INWX returns for
  // every call once a long-lived session has silently died, so treat it the same way: log in again, retry once.
  if (r.code === 2200 || r.code === 2201 || r.code === 2002) {
    loggedIn = false;
    await login();
    r = (await client.callApi(method, params)) as ApiResponse;
  }
  if (r.code < 1000 || r.code >= 2000) {
    const detail = [r.msg, r.reasonCode, r.reason].filter(Boolean).join(" | ");
    throw new Error(`INWX ${method} failed: ${r.code} ${detail}`);
  }
  return (r.resData ?? {}) as T;
}

const text = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] });
const run = async (fn: () => Promise<unknown>) => { try { return text(await fn()); } catch (e) { return fail(e); } };

const nsSchema = z.array(z.string().min(3)).min(2).max(8).describe("Nameserver hostnames, at least two");

serveStdio(() => {
  const server = new McpServer({ name: "inwx", version: "0.1.0" });

  // ---------- account ----------
  server.registerTool("account_info", {
    description: `Account details and prepaid balance of the INWX account (${ENV}). Read-only.`,
    inputSchema: z.object({}),
  }, async () => run(() => call("account.info")));

  // ---------- domains ----------
  server.registerTool("domain_list", {
    description: "List domains in the account with status, nameservers, renewal mode and expiry. Read-only. Filter by substring or TLD.",
    inputSchema: z.object({
      domain: z.string().optional().describe("Substring / wildcard filter, e.g. '*.de'"),
      page: z.number().int().min(1).default(1),
      pagelimit: z.number().int().min(1).max(500).default(200),
    }),
  }, async ({ domain, page, pagelimit }) => run(() => call("domain.list", { ...(domain ? { domain } : {}), page, pagelimit })));

  server.registerTool("domain_info", {
    description: "Full details of one domain in the account: status, contacts, nameservers, transfer lock, renewal mode, auth code where the registry exposes it. Read-only.",
    inputSchema: z.object({ domain: z.string() }),
  }, async ({ domain }) => run(() => call("domain.info", { domain, wide: 2 })));

  server.registerTool("domain_check", {
    description: "Availability check for one or more domains (registered elsewhere, free, or transferable). Read-only.",
    inputSchema: z.object({ domains: z.array(z.string()).min(1).max(50) }),
  }, async ({ domains }) => run(() => call("domain.check", { domain: domains })));

  server.registerTool("domain_price", {
    description: "Price list for TLDs (registration, renewal, transfer) in the account currency. Read-only.",
    inputSchema: z.object({ tlds: z.array(z.string()).optional().describe("e.g. ['de','com'], empty = all") }),
  }, async ({ tlds }) => run(() => call("domain.getPrices", tlds?.length ? { tld: tlds } : {})));

  server.registerTool("domain_transfer", {
    description: "WRITE, COSTS MONEY: start an inbound transfer of a domain to INWX. Needs the auth code from the current registrar, four contact handle ids (may be identical) and the nameservers to set. gTLDs add one year of runtime, .de/.eu keep theirs.",
    inputSchema: z.object({
      domain: z.string(),
      authCode: z.string().min(1),
      ns: nsSchema,
      registrant: z.number().int().describe("Contact handle id for the owner"),
      admin: z.number().int().optional().describe("Defaults to registrant"),
      tech: z.number().int().optional().describe("Defaults to registrant"),
      billing: z.number().int().optional().describe("Defaults to registrant"),
      renewalMode: z.enum(["AUTORENEW", "AUTOEXPIRE", "AUTODELETE"]).default("AUTORENEW"),
      testing: z.boolean().default(false).describe("true = validate only, do not execute"),
    }),
  }, async (p) => run(() => call("domain.transfer", {
    domain: p.domain, authCode: p.authCode, ns: p.ns,
    registrant: p.registrant, admin: p.admin ?? p.registrant, tech: p.tech ?? p.registrant, billing: p.billing ?? p.registrant,
    renewalMode: p.renewalMode, testing: p.testing,
  })));

  server.registerTool("domain_update", {
    description: "WRITE: change nameservers, transfer lock, renewal mode or contacts of a domain already at INWX. Only the given fields change.",
    inputSchema: z.object({
      domain: z.string(),
      ns: nsSchema.optional(),
      transferLock: z.boolean().optional(),
      renewalMode: z.enum(["AUTORENEW", "AUTOEXPIRE", "AUTODELETE"]).optional(),
      registrant: z.number().int().optional(),
      admin: z.number().int().optional(),
      tech: z.number().int().optional(),
      billing: z.number().int().optional(),
      testing: z.boolean().default(false),
    }),
  }, async (p) => run(() => {
    const params: Record<string, unknown> = { domain: p.domain, testing: p.testing };
    for (const k of ["ns", "renewalMode", "registrant", "admin", "tech", "billing"] as const) if (p[k] !== undefined) params[k] = p[k];
    if (p.transferLock !== undefined) params.transferLock = p.transferLock ? 1 : 0;
    return call("domain.update", params);
  }));

  server.registerTool("domain_renew", {
    description: "WRITE, COSTS MONEY: renew a domain at INWX by N years.",
    inputSchema: z.object({ domain: z.string(), period: z.string().default("1Y").describe("e.g. '1Y'"), testing: z.boolean().default(false) }),
  }, async ({ domain, period, testing }) => run(async () => {
    const info = await call<{ exDate?: string }>("domain.info", { domain });
    return call("domain.renew", { domain, period, expiration: info.exDate, testing });
  }));

  server.registerTool("domain_log", {
    description: "Recent log entries for a domain (transfers, updates, registry messages). Read-only.",
    inputSchema: z.object({ domain: z.string(), pagelimit: z.number().int().min(1).max(200).default(50) }),
  }, async ({ domain, pagelimit }) => run(() => call("domain.log", { domain, pagelimit })));

  // ---------- contacts ----------
  server.registerTool("contact_list", {
    description: "List contact handles (owner/admin/tech/billing) in the account. Read-only.",
    inputSchema: z.object({}),
  }, async () => run(() => call("contact.list", { pagelimit: 200 })));

  server.registerTool("contact_info", {
    description: "Details of one contact handle. Read-only.",
    inputSchema: z.object({ id: z.number().int() }),
  }, async ({ id }) => run(() => call("contact.info", { id, wide: 1 })));

  server.registerTool("contact_create", {
    description: "WRITE: create a contact handle (ORG or PERSON). For .de the owner needs a German address or a German admin contact.",
    inputSchema: z.object({
      type: z.enum(["ORG", "PERSON", "ROLE"]),
      name: z.string(),
      org: z.string().optional(),
      street: z.string(),
      city: z.string(),
      pc: z.string().describe("Postal code"),
      cc: z.string().length(2).describe("Country code, e.g. DE"),
      voice: z.string().describe("+49.20212345678"),
      email: z.string().email(),
      testing: z.boolean().default(false),
    }),
  }, async (p) => run(() => call("contact.create", p)));

  // ---------- nameserver zones (only if DNS is hosted at INWX) ----------
  server.registerTool("nameserver_list", {
    description: "List DNS zones hosted on INWX nameservers. Read-only. Not needed for domains whose DNS lives at Cloudflare.",
    inputSchema: z.object({ domain: z.string().optional() }),
  }, async ({ domain }) => run(() => call("nameserver.list", { ...(domain ? { domain } : {}), pagelimit: 200 })));

  server.registerTool("nameserver_info", {
    description: "Records of one INWX-hosted DNS zone. Read-only.",
    inputSchema: z.object({ domain: z.string() }),
  }, async ({ domain }) => run(() => call("nameserver.info", { domain })));

  // ---------- escape hatch ----------
  server.registerTool("api_call", {
    description: "Expert tool: call any DomRobot method by name with raw params (see https://www.inwx.de/en/help/apidoc). WRITE methods execute for real in live mode; prefer the named tools.",
    inputSchema: z.object({ method: z.string().regex(/^[a-z]+\.[A-Za-z]+$/), params: z.record(z.string(), z.unknown()).default({}) }),
  }, async ({ method, params }) => run(() => call(method, params)));

  return server;
});
