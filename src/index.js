// EPHORIS: check layer between AI agents and Elysium wallets.
// Agent proposes a tx -> real simulation on Elysium -> wallet rules -> OK / WARN / BLOCK. Never holds funds.
import { Ephor } from "./ephor.js";
import { normalizeRules, summarize } from "./rules.js";
import { CHAIN_ID, EXPLORER, PUBLIC_RPC, analyze, big, decodeSwap, getCode, hypeUsd, rpc, simulate } from "./chain.js";
import { isAddr, lc, randomHex, recoverDigest, recoverPersonal, sha256Hex } from "./sig.js";
import { ACCOUNT_BYTECODE, ACCOUNT_RUNTIME_HASH, PERMIT_TYPE, VERDICT_TYPE, accountInfo, buildPermit, isAgentOf, sealVerdict, signerAddress, verdictDigest } from "./guard.js";
import { buildTx, plan } from "./agent.js";

export { Ephor };
const VERSION = "1.1.0";

// ---------- http helpers
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
  "access-control-allow-headers": "authorization,content-type,mcp-protocol-version,mcp-session-id",
  "access-control-expose-headers": "mcp-session-id",
};
const ser = (_, v) => (typeof v === "bigint" ? v.toString() : v);
const json = (o, status = 200, h = {}) => new Response(JSON.stringify(o, ser), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS, ...h } });
const err = (status, error, extra = {}) => json({ error, ...extra }, status);
class HttpError extends Error { constructor(s, m, x) { super(m); this.status = s; this.extra = x; } }
const bearer = (req) => (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
const body = async (req) => { try { return await req.json(); } catch { throw new HttpError(400, "invalid JSON body"); } };
const stub = (env, wallet) => env.EPHOR.get(env.EPHOR.idFromName(lc(wallet)));
const feed = (env) => env.EPHOR.get(env.EPHOR.idFromName("_feed"));
const accountOf = async (env, wallet) => (await stub(env, wallet).getAccount())?.address || null;

// ---------- signed actions (personal_sign)
// Message:
// EPHORIS
// Action: <action>
// Wallet: 0x...
// Payload: <sha256 of payload JSON string>
// Nonce: <hex>
// Issued: <ISO time>
async function verifySigned(env, { message, signature, payload }, action) {
  if (typeof message !== "string" || typeof signature !== "string") throw new HttpError(400, "message and signature required");
  const lines = message.split("\n");
  if (lines[0] !== "EPHORIS") throw new HttpError(400, "bad message header");
  const f = {};
  for (const l of lines.slice(1)) { const i = l.indexOf(": "); if (i > 0) f[l.slice(0, i)] = l.slice(i + 2); }
  if (f.Action !== action) throw new HttpError(400, `message action must be ${action}`);
  if (!isAddr(f.Wallet)) throw new HttpError(400, "bad wallet in message");
  const issued = Date.parse(f.Issued);
  if (!issued || Math.abs(Date.now() - issued) > 10 * 60 * 1000) throw new HttpError(400, "signature expired, sign again");
  if (!/^[0-9a-f]{16,64}$/.test(f.Nonce || "")) throw new HttpError(400, "bad nonce");
  const ph = await sha256Hex(typeof payload === "string" ? payload : "");
  if (f.Payload !== ph) throw new HttpError(400, "payload hash mismatch");
  let who;
  try { who = recoverPersonal(message, signature); } catch { throw new HttpError(401, "bad signature"); }
  if (who !== lc(f.Wallet)) throw new HttpError(401, "signature does not match wallet");
  if (!(await stub(env, who).useNonce(f.Nonce))) throw new HttpError(401, "nonce already used");
  return who;
}

// ---------- tokens: ses_<wallet40>_<64hex>, eph_<wallet40>_<8hex id><40hex secret>
async function authSession(env, req) {
  const t = bearer(req);
  const m = t.match(/^ses_([0-9a-f]{40})_([0-9a-f]{64})$/);
  if (!m) throw new HttpError(401, "sign in with your wallet");
  const wallet = "0x" + m[1];
  if (!(await stub(env, wallet).checkSession(await sha256Hex(t)))) throw new HttpError(401, "session expired, sign in again");
  return wallet;
}
async function authKey(env, req) {
  const t = bearer(req);
  const m = t.match(/^eph_([0-9a-f]{40})_([0-9a-f]{8})([0-9a-f]{40})$/);
  if (!m) throw new HttpError(401, "missing or malformed API key (Authorization: Bearer eph_...)");
  const wallet = "0x" + m[1];
  const r = await stub(env, wallet).authKey(m[2], await sha256Hex(t));
  if (!r.ok) throw new HttpError(r.status, r.error, r.frozenAt ? { frozenAt: r.frozenAt } : {});
  return { wallet, keyId: m[2], keyName: r.name };
}

// ---------- the check pipeline
function parseTx(wallet, t, account = null) {
  if (!t || typeof t !== "object") throw new HttpError(400, "tx object required");
  const from = t.from ? lc(t.from) : lc(account || wallet);
  if (from !== lc(wallet) && from !== lc(account || "")) throw new HttpError(403, `tx.from must be the wallet ${wallet}${account ? ` or its guarded account ${account}` : ""}`);
  if (t.to != null && t.to !== "" && !isAddr(t.to)) throw new HttpError(400, "tx.to must be an address");
  const data = t.data || t.input || "0x";
  if (!/^0x([0-9a-fA-F]{2})*$/.test(data)) throw new HttpError(400, "tx.data must be hex");
  if (data.length > 200000) throw new HttpError(400, "tx.data too large");
  let value;
  try { value = typeof t.value === "string" && t.value.startsWith("0x") ? big(t.value) : BigInt(t.value || 0); } catch { throw new HttpError(400, "tx.value must be wei (integer or hex)"); }
  if (value < 0n) throw new HttpError(400, "negative value");
  let gas = null;
  if (t.gas != null) { try { gas = BigInt(t.gas); } catch { throw new HttpError(400, "bad tx.gas"); } if (gas > 30000000n) gas = 30000000n; }
  if (t.chainId != null && Number(t.chainId) !== CHAIN_ID) throw new HttpError(400, `chainId must be ${CHAIN_ID} (Elysium)`);
  return { from, to: t.to ? lc(t.to) : null, data: data.toLowerCase(), value: value.toString(), gas: gas ? gas.toString() : null };
}
function parseQuote(q) {
  if (!q) return null;
  if (!(q.token === "HYPE" || isAddr(q.token))) throw new HttpError(400, "quote.token must be an address or HYPE");
  if (!/^\d+$/.test(String(q.amount))) throw new HttpError(400, "quote.amount must be base units (integer string)");
  return { token: q.token === "HYPE" ? "HYPE" : lc(q.token), amount: String(q.amount) };
}

async function runCheck(env, ctx, wallet, tx, { source, keyName = null, quote = null, intent = null } = {}) {
  const guarded = lc(tx.from) !== lc(wallet);
  let acct = null;
  if (guarded) {
    acct = await accountInfo(env, tx.from);
    if (!acct.valid) throw new HttpError(400, `guarded account: ${acct.reason}`);
    if (acct.owner !== lc(wallet)) throw new HttpError(403, "guarded account is owned by another wallet");
  }
  const [sim, toIsContract] = await Promise.all([simulate(env, tx), tx.to ? getCode(env, tx.to) : false]);
  const fx = await analyze(env, tx.from, tx, sim);
  const swap = decodeSwap(tx.data);
  const id = randomHex(12);
  const S = stub(env, wallet);
  const d = await S.decide({ id, wallet: lc(tx.from), tx, sim, fx, toIsContract, swap, quote, source, keyName });
  const issuedAt = Date.now();
  const seal = await sealVerdict(env, { id, wallet, tx, verdict: d.verdict, issuedAt });
  let permit = null;
  if (guarded) {
    if (d.verdict !== "OK") permit = { issued: false, reason: `No permit: verdict ${d.verdict}. Agents cannot move funds through the vault. As the owner you still can.` };
    else if (!tx.to) permit = { issued: false, reason: "No permit for contract deployment" };
    else if (acct.ephor !== seal.signer) permit = { issued: false, reason: `The vault trusts signer ${acct.ephor}, Ephoris signs with ${seal.signer}. Trust the Ephoris seal from the app.` };
    else permit = { issued: true, ...(await buildPermit(env, acct, tx)) };
  }
  const summary = summarize(tx, sim, fx, d.verdict);
  const entry = { ...d.entry, summary, intent: intent ? String(intent).slice(0, 200) : null };
  const rec = {
    id, wallet: lc(wallet), verdict: d.verdict, summary, reasons: d.reasons, passed: d.passed,
    simulation: { mode: sim.mode, ok: sim.ok, error: sim.error, calls: sim.calls },
    changes: fx.changes, approvals: fx.approvals, nfts: fx.nfts, gas: fx.gas,
    outUsd: fx.outUsd, inUsd: fx.inUsd, hypeUsd: fx.hypeUsd, slippagePct: d.slippage,
    spentTodayUsd: Math.round(d.spentToday * 100) / 100, rulesSet: d.rulesSet, rulesVersion: d.rulesVersion,
    swap: swap ? { kind: swap.kind, minOut: swap.minOut, tokenOut: swap.tokenOut, recipient: swap.recipient } : null,
    tx: { ...tx, chainId: CHAIN_ID }, intent: entry.intent, source, key: keyName, createdAt: new Date(issuedAt).toISOString(),
    account: acct ? { address: acct.account, nonce: acct.nonce, agentsFrozen: acct.agentsFrozen, balance: acct.balance } : null,
    permit, seal, log: `/v1/log/${lc(wallet)}`,
  };
  ctx.waitUntil(Promise.all([
    S.log(entry),
    feed(env).feedPush({ id, wallet: lc(wallet), at: entry.at, verdict: d.verdict, summary, source, mode: sim.mode }),
    env.EPHORIS_DB.put(`chk:${id}`, JSON.stringify(rec, ser), { expirationTtl: 30 * 86400 }),
  ]));
  return rec;
}

async function report(env, wallet, b) {
  const id = String(b.checkId || "");
  const hash = String(b.txHash || "");
  if (!/^[0-9a-f]{24}$/.test(id)) throw new HttpError(400, "checkId required");
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new HttpError(400, "txHash required");
  const rec = await env.EPHORIS_DB.get(`chk:${id}`, "json");
  if (!rec) throw new HttpError(404, "check not found");
  if (rec.wallet !== lc(wallet)) throw new HttpError(403, "check belongs to another wallet");
  const t = await rpc(env, "eth_getTransactionByHash", [hash]);
  if (!t) throw new HttpError(404, "transaction not found yet, retry in a few seconds");
  const viaAccount = rec.permit && rec.permit.issued && lc(t.to || "") === lc(rec.permit.account) && lc(t.input) === lc(rec.permit.execute.data) && big(t.value) === 0n;
  const direct = lc(t.from) === lc(rec.tx.from) && lc(t.to || "") === lc(rec.tx.to || "") && lc(t.input) === lc(rec.tx.data) && big(t.value) === BigInt(rec.tx.value);
  const same = viaAccount || direct;
  if (!same) throw new HttpError(409, "transaction does not match the checked transaction");
  const r = await rpc(env, "eth_getTransactionReceipt", [hash]);
  const status = !r ? "pending" : r.status === "0x1" ? "success" : "reverted";
  await stub(env, wallet).report(id, hash, status);
  rec.executed = { txHash: hash, status, explorer: `${env.EXPLORER_TX || EXPLORER + "/explorer/transaction/"}${hash}` };
  await env.EPHORIS_DB.put(`chk:${id}`, JSON.stringify(rec), { expirationTtl: 30 * 86400 });
  return rec.executed;
}

// ---------- guarded account views
async function ownerAccountView(env, wallet) {
  const a = await stub(env, wallet).getAccount();
  const signer = await signerAddress(env);
  if (!a) return { account: null, signer };
  const info = await accountInfo(env, a.address).catch((e) => ({ valid: false, reason: e.message }));
  const agents = await Promise.all((a.agents || []).map(async (g) => ({ ...g, active: info.valid ? await isAgentOf(env, a.address, g.address).catch(() => null) : null })));
  return { account: { ...info, address: a.address, linked: a.linked, agents, signerMatch: info.valid ? info.ephor === signer : null, ownerMatch: info.valid ? info.owner === lc(wallet) : null }, signer };
}
async function agentAccountView(env, wallet, agent) {
  const addr = await accountOf(env, wallet);
  const signer = await signerAddress(env);
  if (!addr) return { wallet: lc(wallet), account: null, signer, note: "No guarded account: checks run on the wallet itself and no permit is issued." };
  const info = await accountInfo(env, addr);
  const out = { wallet: lc(wallet), account: info.account, valid: info.valid, nonce: info.nonce, agentsFrozen: info.agentsFrozen, balance: info.balance, signer, signerMatch: info.ephor === signer };
  if (agent && isAddr(agent)) out.agentAllowed = await isAgentOf(env, addr, agent);
  return out;
}

// ---------- MCP (streamable HTTP, stateless JSON-RPC)
const MCP_TOOLS = [
  {
    name: "ephoris_check",
    description: "Simulate a transaction on Elysium (chain 99901) for the wallet bound to this API key and apply the wallet owner's rules. Returns verdict OK, WARN or BLOCK with a summary, token balance changes, approvals, reasons and a seal (EIP-712 signature by Ephoris). If the owner uses an Ephoris guarded account, the transaction runs from that account and an OK verdict returns permit.execute: send exactly that transaction from your allowed agent address. Without a permit the account refuses to move funds.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Target address (0x...)" },
        data: { type: "string", description: "Calldata hex, 0x for a plain transfer" },
        value: { type: "string", description: "HYPE value in wei (integer string)" },
        intent: { type: "string", description: "What the agent is trying to do, in a few words" },
        from: { type: "string", description: "Optional: the owner wallet or its guarded account (default: guarded account if linked)" },
        quote_token: { type: "string", description: "Optional: token expected back (address or HYPE)" },
        quote_amount: { type: "string", description: "Optional: expected amount back, base units" },
      },
      required: ["to"],
    },
  },
  { name: "ephoris_account", description: "Read the owner's guarded account: address, permit nonce, balance, whether agents are frozen on-chain, and whether a given agent address is allowed.", inputSchema: { type: "object", properties: { agent: { type: "string", description: "Optional: your agent address" } } } },
  { name: "ephoris_rules", description: "Read the wallet owner's current rules (limits, allowed contracts, blocked tokens, max slippage) and today's spend.", inputSchema: { type: "object", properties: {} } },
  {
    name: "ephoris_report",
    description: "After the user signed and sent a checked transaction, report its hash so it counts in the daily spend.",
    inputSchema: { type: "object", properties: { checkId: { type: "string" }, txHash: { type: "string" } }, required: ["checkId", "txHash"] },
  },
];
async function mcp(env, ctx, req) {
  if (req.method === "GET") return new Response("EPHORIS MCP: POST JSON-RPC here", { status: 405, headers: { allow: "POST", ...CORS } });
  const msg = await body(req);
  const reply = (id, result) => json({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => json({ jsonrpc: "2.0", id, error: { code, message } });
  if (Array.isArray(msg)) return fail(null, -32600, "batch not supported");
  const { id, method, params = {} } = msg;
  if (id === undefined || id === null) return new Response(null, { status: 202, headers: CORS });
  if (method === "initialize") return reply(id, { protocolVersion: params.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "ephoris", version: VERSION }, instructions: "Call ephoris_check before proposing any Elysium transaction to the user." });
  if (method === "ping") return reply(id, {});
  if (method === "tools/list") return reply(id, { tools: MCP_TOOLS });
  if (method !== "tools/call") return fail(id, -32601, `unknown method ${method}`);
  let k;
  try { k = await authKey(env, req); } catch (e) { return reply(id, { isError: true, content: [{ type: "text", text: `EPHORIS: ${e.message}` }] }); }
  const a = params.arguments || {};
  try {
    let out;
    if (params.name === "ephoris_check") {
      const tx = parseTx(k.wallet, { to: a.to, data: a.data, value: a.value, from: a.from }, await accountOf(env, k.wallet));
      const quote = a.quote_token && a.quote_amount ? parseQuote({ token: a.quote_token, amount: a.quote_amount }) : null;
      out = await runCheck(env, ctx, k.wallet, tx, { source: "mcp", keyName: k.keyName, quote, intent: a.intent });
    } else if (params.name === "ephoris_rules") {
      const s = await stub(env, k.wallet).publicState(0);
      out = { wallet: k.wallet, rules: s.rules?.rules || null, spentTodayUsd: s.spentToday, frozen: !!s.frozen };
    } else if (params.name === "ephoris_account") {
      out = await agentAccountView(env, k.wallet, a.agent);
    } else if (params.name === "ephoris_report") {
      out = await report(env, k.wallet, a);
    } else return fail(id, -32602, `unknown tool ${params.name}`);
    return reply(id, { content: [{ type: "text", text: JSON.stringify(out, ser) }], structuredContent: JSON.parse(JSON.stringify(out, ser)) });
  } catch (e) {
    return reply(id, { isError: true, content: [{ type: "text", text: `EPHORIS error: ${e.message}` }] });
  }
}

// ---------- status
async function status(env, url) {
  const out = { name: "EPHORIS", version: VERSION, chainId: CHAIN_ID, rpc: env.RPC_URL ? "private" : "public", groq: !!env.GROQ_API_KEY };
  try { out.chainIdRpc = Number(big(await rpc(env, "eth_chainId"))); out.block = Number(big(await rpc(env, "eth_blockNumber"))); } catch (e) { out.rpcError = e.message; }
  if (url.searchParams.has("probe")) await env.EPHORIS_DB.delete("caps");
  try {
    const s = await simulate(env, { from: "0x000000000000000000000000000000000000dEaD", to: "0x0000000000000000000000000000000000000001", data: "0x", value: "0" });
    out.simulation = s.mode;
    out.simulationOk = s.ok;
    const caps = (await env.EPHORIS_DB.get("caps", "json")) || {};
    if (caps.traceErr) out.traceError = caps.traceErr;
  } catch (e) { out.simulationError = e.message; }
  out.hypeUsd = await hypeUsd(env);
  try { out.signer = await signerAddress(env); } catch (e) { out.signerError = e.message; }
  out.accountRuntimeHash = ACCOUNT_RUNTIME_HASH;
  const f = await feed(env).feed(0);
  out.stats = f.stats;
  out.ok = out.chainIdRpc === CHAIN_ID && (out.simulation === "trace" || out.simulation === "simulateV1");
  return out;
}

// ---------- router
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (!p.startsWith("/api/") && !p.startsWith("/v1/") && p !== "/mcp") return env.ASSETS.fetch(req);
    try {
      // public
      if (p === "/api/status") return json(await status(env, url));
      if (p === "/api/config") return json({ chainId: CHAIN_ID, chainIdHex: "0x" + CHAIN_ID.toString(16), rpc: PUBLIC_RPC, explorerTx: env.EXPLORER_TX || EXPLORER + "/explorer/transaction/" });
      if (p === "/api/guard") return json({
        chainId: CHAIN_ID, signer: await signerAddress(env), bytecode: ACCOUNT_BYTECODE, runtimeHash: ACCOUNT_RUNTIME_HASH,
        permitType: PERMIT_TYPE, verdictType: VERDICT_TYPE, source: "https://ephoris.tech/contracts/EphorisAccount.sol",
      });
      if (p === "/v1/verify" && req.method === "POST") {
        const b = await body(req);
        const sealIn = b.seal || b;
        if (!sealIn || !sealIn.message || typeof sealIn.signature !== "string") throw new HttpError(400, "seal { message, signature } required");
        let who;
        try { who = recoverDigest(verdictDigest(sealIn.message), sealIn.signature); } catch { throw new HttpError(400, "bad signature"); }
        const ep = await signerAddress(env);
        return json({ valid: who === ep, recovered: who, ephorisSigner: ep, verdict: sealIn.message.verdict, id: sealIn.message.id });
      }
      if (p === "/v1/feed") return json(await feed(env).feed(Math.min(100, Number(url.searchParams.get("limit")) || 50)));
      let m;
      if ((m = p.match(/^\/v1\/log\/(0x[0-9a-fA-F]{40})$/))) {
        const s = await stub(env, m[1]).publicState(Math.min(400, Number(url.searchParams.get("limit")) || 100));
        return json({ wallet: lc(m[1]), frozen: s.frozen, rules: s.rules, spentTodayUsd: Math.round(s.spentToday * 100) / 100, entries: s.log });
      }
      if ((m = p.match(/^\/v1\/check\/([0-9a-f]{24})$/))) {
        const r = await env.EPHORIS_DB.get(`chk:${m[1]}`, "json");
        return r ? json(r) : err(404, "check not found");
      }
      if (p === "/mcp") return await mcp(env, ctx, req);

      // agent API (API key)
      if (p === "/v1/check" && req.method === "POST") {
        const k = await authKey(env, req);
        const b = await body(req);
        const tx = parseTx(k.wallet, b.tx || b, await accountOf(env, k.wallet));
        return json(await runCheck(env, ctx, k.wallet, tx, { source: "api", keyName: k.keyName, quote: parseQuote(b.quote), intent: b.intent }));
      }
      if (p === "/v1/account" && req.method === "GET") {
        const k = await authKey(env, req);
        return json(await agentAccountView(env, k.wallet, url.searchParams.get("agent")));
      }
      if (p === "/v1/report" && req.method === "POST") {
        const k = await authKey(env, req);
        return json(await report(env, k.wallet, await body(req)));
      }
      if (p === "/v1/rules" && req.method === "GET") {
        const k = await authKey(env, req);
        const s = await stub(env, k.wallet).publicState(0);
        return json({ wallet: k.wallet, rules: s.rules?.rules || null, spentTodayUsd: s.spentToday, frozen: !!s.frozen });
      }

      // wallet owner (signature / session)
      if (p === "/api/login" && req.method === "POST") {
        const b = await body(req);
        const wallet = await verifySigned(env, { ...b, payload: "{}" }, "Sign in");
        const token = `ses_${wallet.slice(2)}_${randomHex(32)}`;
        const exp = await stub(env, wallet).createSession(await sha256Hex(token));
        return json({ session: token, wallet, expires: exp });
      }
      if (p === "/api/logout" && req.method === "POST") {
        const wallet = await authSession(env, req).catch(() => null);
        if (wallet) await stub(env, wallet).dropSession(await sha256Hex(bearer(req)));
        return json({ ok: true });
      }
      if (p === "/api/me") {
        const wallet = await authSession(env, req);
        const s = await stub(env, wallet).privateState();
        return json({ wallet, ...s, spentToday: Math.round(s.spentToday * 100) / 100, guard: await ownerAccountView(env, wallet).catch((e) => ({ error: e.message })) });
      }
      if (p === "/api/account" && req.method === "GET") {
        const wallet = await authSession(env, req);
        return json(await ownerAccountView(env, wallet));
      }
      if (p === "/api/account" && req.method === "POST") {
        const wallet = await authSession(env, req);
        const b = await body(req);
        if (!isAddr(b.account)) throw new HttpError(400, "account address required");
        const info = await accountInfo(env, b.account);
        if (!info.valid) throw new HttpError(400, info.reason);
        if (info.owner !== lc(wallet)) throw new HttpError(403, "this account belongs to another wallet");
        const prev = await stub(env, wallet).getAccount();
        await stub(env, wallet).setAccount({ address: info.account, linked: Date.now(), agents: prev && prev.address === info.account ? prev.agents || [] : [] });
        return json(await ownerAccountView(env, wallet));
      }
      if (p === "/api/account/agents" && req.method === "POST") {
        const wallet = await authSession(env, req);
        const b = await body(req);
        const a = await stub(env, wallet).getAccount();
        if (!a) throw new HttpError(400, "no guarded account linked");
        if (!isAddr(b.agent)) throw new HttpError(400, "agent address required");
        const agents = (a.agents || []).filter((x) => x.address !== lc(b.agent));
        agents.unshift({ address: lc(b.agent), name: String(b.name || "agent").slice(0, 40), added: Date.now() });
        await stub(env, wallet).setAccount({ ...a, agents: agents.slice(0, 25) });
        return json(await ownerAccountView(env, wallet));
      }
      if (p === "/api/account" && req.method === "DELETE") {
        const wallet = await authSession(env, req);
        await stub(env, wallet).setAccount(null);
        return json({ account: null });
      }
      if (p === "/api/rules" && req.method === "POST") {
        const b = await body(req);
        const wallet = await verifySigned(env, b, "Set rules");
        let rules;
        try { rules = normalizeRules(JSON.parse(b.payload)); } catch (e) { throw new HttpError(400, `rules: ${e.message}`); }
        const rec = { rules, payload: b.payload, message: b.message, signature: b.signature, updated: Date.now() };
        await stub(env, wallet).setRules(rec);
        return json(rec);
      }
      if (p === "/api/keys" && req.method === "POST") {
        const wallet = await authSession(env, req);
        const b = await body(req);
        const name = String(b.name || "").trim().slice(0, 40) || "agent";
        const id = randomHex(4);
        const key = `eph_${wallet.slice(2)}_${id}${randomHex(20)}`;
        await stub(env, wallet).createKey(id, name, await sha256Hex(key));
        return json({ id, name, key });
      }
      if ((m = p.match(/^\/api\/keys\/([0-9a-f]{8})$/)) && req.method === "DELETE") {
        const wallet = await authSession(env, req);
        return (await stub(env, wallet).revokeKey(m[1])) ? json({ ok: true, revoked: m[1] }) : err(404, "key not found");
      }
      if (p === "/api/freeze" && req.method === "POST") {
        let wallet;
        const b = await req.clone().json().catch(() => ({}));
        if (b && b.signature) wallet = await verifySigned(env, { ...b, payload: "{}" }, "Freeze");
        else wallet = await authSession(env, req);
        return json({ frozen: await stub(env, wallet).freeze(b && b.signature ? "signature" : "session") });
      }
      if (p === "/api/unfreeze" && req.method === "POST") {
        const wallet = await verifySigned(env, { ...(await body(req)), payload: "{}" }, "Unfreeze");
        await stub(env, wallet).unfreeze();
        return json({ frozen: null });
      }
      if (p === "/api/check" && req.method === "POST") {
        const wallet = await authSession(env, req);
        const b = await body(req);
        return json(await runCheck(env, ctx, wallet, parseTx(wallet, b.tx || b, await accountOf(env, wallet)), { source: "site", quote: parseQuote(b.quote), intent: b.intent }));
      }
      if (p === "/api/report" && req.method === "POST") {
        const wallet = await authSession(env, req);
        return json(await report(env, wallet, await body(req)));
      }
      if (p === "/api/agent" && req.method === "POST") {
        const wallet = await authSession(env, req);
        const b = await body(req);
        if (!b.message) throw new HttpError(400, "message required");
        if (!env.GROQ_API_KEY) throw new HttpError(503, "agent offline: GROQ_API_KEY not set");
        const pl = await plan(env, wallet, b.message, Array.isArray(b.history) ? b.history : []);
        if (!pl.action) return json({ reply: pl.reply, action: null });
        let built;
        try { built = await buildTx(env, wallet, pl.action); } catch (e) { return json({ reply: e.message, action: pl.action, error: e.message }); }
        const acc = await accountOf(env, wallet);
        if (acc && b.useAccount !== false) built.tx.from = acc;
        const check = await runCheck(env, ctx, wallet, parseTx(wallet, built.tx, acc), { source: "site-agent", intent: b.message });
        return json({ reply: pl.reply, action: pl.action, label: built.label, check });
      }
      return err(404, "not found");
    } catch (e) {
      if (e instanceof HttpError) return err(e.status, e.message, e.extra);
      console.error(e && e.stack || e);
      return err(e && /^rpc /.test(e.message) ? 503 : 500, e && e.message ? e.message : "internal error");
    }
  },
};
