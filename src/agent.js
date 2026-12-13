// Built-in agent: natural language -> transaction (Groq), then the normal check pipeline.
import { isAddr, lc, selector } from "./sig.js";
import { EXPLORER, parseUnits, tokenMeta } from "./chain.js";

const MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "llama-3.3-70b-versatile", "llama-3.1-8b-instant"];

const SYSTEM = `You are the EPHORIS agent on Elysium (chain 99901, Kinetiq L2 on Hyperliquid, gas token HYPE).
The user is connected with wallet {WALLET}. You turn requests into ONE transaction proposal. You never sign: every proposal is simulated and checked against the user's rules, then the user signs in MetaMask.
Reply with JSON only:
{"reply": "<short answer to the user, plain English, max 2 sentences>",
 "action": null | {
   "type": "send_native", "to": "0x...", "amount": "<decimal HYPE>" } | {
   "type": "send_token", "token": "<0x address or symbol>", "to": "0x...", "amount": "<decimal>" } | {
   "type": "approve", "token": "<0x address or symbol>", "spender": "0x...", "amount": "<decimal or 'max'>" } | {
   "type": "call", "to": "0x...", "signature": "fn(type,type)", "args": ["..."], "value": "<decimal HYPE or 0>" }
}
Rules: only use addresses the user wrote; never invent addresses. If something required is missing (address, amount, token), set action null and ask for it in reply. Static ABI types only for "call" (address, uint*, int*, bool, bytes32). Amounts are human decimals, never base units.`;

export async function groq(env, messages) {
  if (!env.GROQ_API_KEY) throw new Error("GROQ_API_KEY not set");
  let last;
  for (const model of [env.GROQ_MODEL, ...MODELS].filter(Boolean)) {
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${env.GROQ_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages, temperature: 0.1, max_tokens: 1400, response_format: { type: "json_object" }, ...(model.startsWith("openai/") ? { reasoning_effort: "low" } : {}) }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return JSON.parse(j.choices[0].message.content);
    last = new Error(`groq ${r.status}: ${j.error?.message || "error"}`);
    if (r.status === 401) throw last;
  }
  throw last;
}

async function resolveToken(env, t) {
  if (isAddr(t)) {
    const m = await tokenMeta(env, t);
    if (!m.erc20) throw new Error(`${t} is not an ERC-20 token`);
    return m;
  }
  const sym = String(t || "").trim();
  if (!sym) throw new Error("token missing");
  const cache = await env.EPHORIS_DB.get(`sym:${sym.toUpperCase()}`, "json");
  if (cache) return cache;
  // Elysium explorer (Blockscout) token search
  for (const base of [`${EXPLORER}/api/v2`, `${EXPLORER}/explorer/api/v2`]) {
    try {
      const r = await fetch(`${base}/tokens?q=${encodeURIComponent(sym)}&type=ERC-20`, { headers: { accept: "application/json" } });
      if (!r.ok) continue;
      const items = ((await r.json()).items || []).filter((x) => (x.symbol || "").toUpperCase() === sym.toUpperCase());
      items.sort((a, b) => Number(b.holders_count || b.holders || 0) - Number(a.holders_count || a.holders || 0));
      if (items[0]) {
        const m = await tokenMeta(env, items[0].address_hash || items[0].address);
        await env.EPHORIS_DB.put(`sym:${sym.toUpperCase()}`, JSON.stringify(m), { expirationTtl: 86400 });
        return m;
      }
    } catch {}
  }
  throw new Error(`Unknown token "${sym}" on Elysium. Paste its contract address.`);
}

const word = (hexNoPrefix) => hexNoPrefix.padStart(64, "0");
function encodeArg(type, v) {
  if (type === "address") { if (!isAddr(v)) throw new Error(`bad address ${v}`); return word(lc(v).slice(2)); }
  if (type === "bool") return word(v === true || v === "true" || v === "1" ? "1" : "0");
  if (type === "bytes32") { const h = String(v).replace(/^0x/, ""); if (!/^[0-9a-fA-F]{0,64}$/.test(h)) throw new Error("bad bytes32"); return h.padEnd(64, "0"); }
  const m = type.match(/^(u?)int(\d*)$/);
  if (m) {
    let n = BigInt(String(v));
    if (!m[1] && n < 0n) n = (1n << 256n) + n;
    if (n < 0n) throw new Error(`negative ${type}`);
    return word(n.toString(16));
  }
  throw new Error(`unsupported ABI type ${type}`);
}
export function encodeCall(signature, args = []) {
  const m = String(signature).replace(/\s+/g, "").match(/^([A-Za-z_][A-Za-z0-9_]*)\((.*)\)$/);
  if (!m) throw new Error("bad function signature");
  const types = m[2] ? m[2].split(",") : [];
  if (types.length !== args.length) throw new Error(`expected ${types.length} args`);
  return selector(`${m[1]}(${types.join(",")})`) + types.map((t, i) => encodeArg(t, args[i])).join("");
}

// action -> { tx, label }
export async function buildTx(env, wallet, a) {
  const from = lc(wallet);
  if (a.type === "send_native") {
    if (!isAddr(a.to)) throw new Error("recipient address missing");
    return { tx: { from, to: lc(a.to), data: "0x", value: parseUnits(a.amount, 18).toString() }, label: `Send ${a.amount} HYPE` };
  }
  if (a.type === "send_token" || a.type === "approve") {
    const t = await resolveToken(env, a.token);
    const who = a.type === "send_token" ? a.to : a.spender;
    if (!isAddr(who)) throw new Error(a.type === "send_token" ? "recipient address missing" : "spender address missing");
    const amt = a.type === "approve" && String(a.amount).toLowerCase() === "max" ? (1n << 256n) - 1n : parseUnits(a.amount, t.decimals);
    const data = encodeCall(a.type === "send_token" ? "transfer(address,uint256)" : "approve(address,uint256)", [who, amt.toString()]);
    return { tx: { from, to: t.address, data, value: "0" }, label: `${a.type === "send_token" ? "Send" : "Approve"} ${a.amount} ${t.symbol}` };
  }
  if (a.type === "call") {
    if (!isAddr(a.to)) throw new Error("contract address missing");
    const data = encodeCall(a.signature, a.args || []);
    return { tx: { from, to: lc(a.to), data, value: parseUnits(a.value || "0", 18).toString() }, label: `Call ${String(a.signature).split("(")[0]} on ${a.to.slice(0, 8)}…` };
  }
  throw new Error("unknown action");
}

export async function plan(env, wallet, message, history = []) {
  const msgs = [{ role: "system", content: SYSTEM.replace("{WALLET}", wallet) }];
  for (const h of history.slice(-8)) if ((h.role === "user" || h.role === "assistant") && typeof h.content === "string") msgs.push({ role: h.role, content: h.content.slice(0, 2000) });
  msgs.push({ role: "user", content: String(message).slice(0, 2000) });
  const out = await groq(env, msgs);
  return { reply: String(out.reply || "").slice(0, 600), action: out.action && typeof out.action === "object" ? out.action : null };
}
