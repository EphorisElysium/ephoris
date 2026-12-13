// Elysium RPC access, token metadata, prices and transaction simulation.
import { lc, unhex } from "./sig.js";

export const CHAIN_ID = 99901;
export const PUBLIC_RPC = "https://rpc.elysium.kinetiq.xyz";
export const EXPLORER = "https://elysium.kinetiq.xyz";

const T_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const T_APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const T_APPROVAL_ALL = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";
const NATIVE_LOG_ADDR = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
export const NATIVE = "native";
const MAX_HALF = 1n << 255n;
const STABLES = new Set(["USDC", "USDT", "USDT0", "USD₮0", "USDE", "USDH", "FEUSD", "USDHL", "DAI", "USDS"]);
const HYPE_LIKE = new Set(["WHYPE", "HYPE"]);

const rpcUrl = (env) => (env.RPC_URL && env.RPC_URL.startsWith("http") ? env.RPC_URL : PUBLIC_RPC);

export class RpcError extends Error {
  constructor(msg, code, data) { super(msg); this.code = code; this.data = data; }
}

export async function rpc(env, method, params = [], { url } = {}) {
  let last;
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url || rpcUrl(env), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (r.status === 429 || r.status >= 500) { last = new RpcError(`rpc ${r.status}`, r.status); await sleep(250 * (i + 1)); continue; }
    const t = await r.text();
    let j;
    try { j = JSON.parse(t); } catch { throw new RpcError(`rpc bad response ${r.status}: ${t.slice(0, 120)}`, r.status); }
    if (j.error) throw new RpcError(j.error.message || "rpc error", j.error.code, j.error.data);
    return j.result;
  }
  throw last;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const transient = (e) => e instanceof RpcError && (e.code === 429 || (typeof e.code === "number" && e.code >= 500 && e.code < 600));
const unsupported = (e) =>
  e instanceof RpcError &&
  (e.code === -32601 || e.code === -32600 || e.code === 403 || e.code === 401 ||
    /not (supported|available|found|whitelisted|enabled|allowed)|does not exist|unsupported|method|upgrade|plan|tier/i.test(e.message));

// ---------- helpers
export const big = (h) => (h == null || h === "0x" || h === "" ? 0n : BigInt(h));
const topicAddr = (t) => "0x" + t.slice(-40).toLowerCase();
export const toHexQ = (n) => "0x" + BigInt(n).toString(16);

export function fmtUnits(v, d = 18, max = 6) {
  const neg = v < 0n; if (neg) v = -v;
  const base = 10n ** BigInt(d);
  const i = v / base, f = v % base;
  let fs = f.toString().padStart(d, "0").slice(0, max).replace(/0+$/, "");
  return (neg ? "-" : "") + i.toString() + (fs ? "." + fs : "");
}
export function parseUnits(s, d = 18) {
  s = String(s).trim().replace(/,/g, "");
  if (!/^\d*\.?\d*$/.test(s) || s === "" || s === ".") throw new Error(`bad amount "${s}"`);
  const [i, f = ""] = s.split(".");
  if (f.length > d) throw new Error(`too many decimals (max ${d})`);
  return BigInt(i || "0") * 10n ** BigInt(d) + BigInt((f + "0".repeat(d)).slice(0, d) || "0");
}
const short = (a) => (a && a.length > 12 ? a.slice(0, 6) + "…" + a.slice(-4) : a);

function decodeString(h) {
  if (!h || h === "0x") return "";
  const b = unhex(h);
  try {
    if (b.length >= 64) {
      const off = Number(big("0x" + h.slice(2, 66)));
      const len = Number(big("0x" + h.slice(2 + off * 2, 2 + off * 2 + 64)));
      if (len < 200) return new TextDecoder().decode(b.slice(off + 32, off + 32 + len)).replace(/\0/g, "");
    }
  } catch {}
  return new TextDecoder().decode(b).replace(/\0/g, "").trim();
}

// ---------- token metadata (cached in KV)
export async function tokenMeta(env, addr) {
  addr = lc(addr);
  const k = `tok:${addr}`;
  const c = await env.EPHORIS_DB.get(k, "json");
  if (c) return c;
  const call = (data) => rpc(env, "eth_call", [{ to: addr, data }, "latest"]).catch(() => "0x");
  const [s, d, n] = await Promise.all([call("0x95d89b41"), call("0x313ce567"), call("0x06fdde03")]);
  const meta = {
    address: addr,
    symbol: decodeString(s).slice(0, 16) || short(addr),
    name: decodeString(n).slice(0, 40) || "",
    decimals: d && d !== "0x" ? Number(big(d)) : 18,
    erc20: !!(d && d !== "0x"),
  };
  await env.EPHORIS_DB.put(k, JSON.stringify(meta), { expirationTtl: 7 * 86400 });
  return meta;
}

// ---------- prices: HYPE from Hyperliquid mids, stables at $1
export async function hypeUsd(env) {
  const c = await env.EPHORIS_DB.get("px:HYPE", "json");
  if (c && Date.now() - c.t < 60_000) return c.p;
  try {
    const r = await fetch("https://api.hyperliquid.xyz/info", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "allMids" }),
    });
    const p = Number((await r.json()).HYPE);
    if (p > 0) { await env.EPHORIS_DB.put("px:HYPE", JSON.stringify({ p, t: Date.now() }), { expirationTtl: 300 }); return p; }
  } catch {}
  return c ? c.p : null;
}
export function tokenUsd(meta, hype) {
  const s = (meta.symbol || "").toUpperCase();
  if (STABLES.has(s)) return 1;
  if (HYPE_LIKE.has(s)) return hype;
  return null;
}

// ---------- simulation
// Returns { mode, ok, error, gasUsed, native:[{from,to,value}], logs:[{address,topics,data}] }
export async function simulate(env, tx) {
  const call = { from: tx.from, to: tx.to || undefined, data: tx.data || "0x", value: toHexQ(tx.value || 0) };
  if (tx.gas) call.gas = toHexQ(tx.gas);
  const caps = (await env.EPHORIS_DB.get("caps", "json")) || {};
  const remember = async (k, e) => { caps[k] = false; caps[k + "Err"] = String(e && e.message || e).slice(0, 160); await env.EPHORIS_DB.put("caps", JSON.stringify(caps), { expirationTtl: 3600 }); };

  // 1. debug_traceCall + callTracer(withLog): full call tree, native moves and every event
  if (caps.trace !== false) {
    try {
      const t = await rpc(env, "debug_traceCall", [call, "latest", { tracer: "callTracer", tracerConfig: { withLog: true } }]);
      const out = { mode: "trace", ok: !t.error, error: t.error ? t.revertReason || t.error : null, gasUsed: big(t.gasUsed), native: [], logs: [], calls: 0 };
      if (out.ok) walk(t, out);
      return out;
    } catch (e) { if (unsupported(e)) await remember("trace", e); else if (!(e instanceof RpcError) || transient(e)) throw e; else return revertOnly(e, "trace"); }
  }
  // 2. eth_simulateV1 with traceTransfers: events + native moves
  if (caps.simv1 !== false) {
    try {
      const r = await rpc(env, "eth_simulateV1", [{ blockStateCalls: [{ calls: [call] }], traceTransfers: true, validation: false }, "latest"]);
      const c = r[0].calls[0];
      const out = { mode: "simulateV1", ok: c.status === "0x1", error: c.status === "0x1" ? null : c.error?.message || "execution reverted", gasUsed: big(c.gasUsed), native: [], logs: [], calls: 1 };
      for (const l of c.logs || []) {
        if (lc(l.address) === NATIVE_LOG_ADDR && l.topics[0] === T_TRANSFER) out.native.push({ from: topicAddr(l.topics[1]), to: topicAddr(l.topics[2]), value: big(l.data) });
        else out.logs.push({ address: lc(l.address), topics: l.topics, data: l.data });
      }
      if (!out.ok) { out.native = []; out.logs = []; }
      return out;
    } catch (e) { if (unsupported(e)) await remember("simv1", e); else if (!(e instanceof RpcError) || transient(e)) throw e; else return revertOnly(e, "simulateV1"); }
  }
  // 3. eth_call + estimateGas: revert check only (token moves not visible)
  try {
    await rpc(env, "eth_call", [call, "latest"]);
    const g = await rpc(env, "eth_estimateGas", [call]).catch(() => "0x0");
    const out = { mode: "call", ok: true, error: null, gasUsed: big(g), native: [], logs: [], calls: 1 };
    if (big(call.value) > 0n && tx.to) out.native.push({ from: lc(tx.from), to: lc(tx.to), value: big(call.value) });
    return out;
  } catch (e) { if (e instanceof RpcError && !transient(e)) return revertOnly(e, "call"); throw e; }
}
function revertOnly(e, mode) {
  return { mode, ok: false, error: e.data && typeof e.data === "string" && e.data.length > 10 ? `${e.message} (${e.data.slice(0, 74)})` : e.message, gasUsed: 0n, native: [], logs: [], calls: 0 };
}
function walk(f, out) {
  if (f.error) return; // reverted sub-call: its effects are discarded
  out.calls++;
  const v = big(f.value);
  if (v > 0n && f.type !== "DELEGATECALL" && f.type !== "STATICCALL") out.native.push({ from: lc(f.from), to: lc(f.to), value: v });
  for (const l of f.logs || []) out.logs.push({ address: lc(l.address), topics: l.topics, data: l.data });
  for (const c of f.calls || []) walk(c, out);
}

// ---------- effects for one wallet
export async function analyze(env, wallet, tx, sim) {
  wallet = lc(wallet);
  const deltas = new Map(); // token -> bigint
  const add = (t, v) => deltas.set(t, (deltas.get(t) || 0n) + v);
  const counterparties = new Set();
  const nfts = [];
  const approvals = [];
  for (const n of sim.native) {
    if (n.from === wallet && n.to !== wallet) { add(NATIVE, -n.value); counterparties.add(n.to); }
    if (n.to === wallet && n.from !== wallet) add(NATIVE, n.value);
  }
  for (const l of sim.logs) {
    const t0 = l.topics[0];
    if (t0 === T_TRANSFER && l.topics.length === 3) {
      const from = topicAddr(l.topics[1]), to = topicAddr(l.topics[2]), v = big(l.data);
      if (from === wallet && to !== wallet) { add(l.address, -v); counterparties.add(to); }
      if (to === wallet && from !== wallet) add(l.address, v);
    } else if (t0 === T_TRANSFER && l.topics.length === 4) {
      const from = topicAddr(l.topics[1]), to = topicAddr(l.topics[2]);
      if (from === wallet || to === wallet) nfts.push({ token: l.address, id: big(l.topics[3]).toString(), dir: from === wallet ? "out" : "in", to });
    } else if (t0 === T_APPROVAL && topicAddr(l.topics[1]) === wallet) {
      const spender = topicAddr(l.topics[2]);
      if (l.topics.length === 3) { const v = big(l.data); approvals.push({ token: l.address, spender, amount: v, unlimited: v >= MAX_HALF, kind: "erc20" }); }
      else approvals.push({ token: l.address, spender, amount: 1n, unlimited: false, kind: "nft", id: big(l.topics[3]).toString() });
    } else if (t0 === T_APPROVAL_ALL && topicAddr(l.topics[1]) === wallet) {
      approvals.push({ token: l.address, spender: topicAddr(l.topics[2]), amount: big(l.data), unlimited: big(l.data) > 0n, kind: "all" });
    }
  }
  const hype = await hypeUsd(env);
  const changes = [];
  let outUsd = 0, inUsd = 0, unpricedOut = [];
  for (const [t, v] of deltas) {
    if (v === 0n) continue;
    const meta = t === NATIVE ? { address: NATIVE, symbol: "HYPE", decimals: 18 } : await tokenMeta(env, t);
    const px = t === NATIVE ? hype : tokenUsd(meta, hype);
    const amt = Number(fmtUnits(v < 0n ? -v : v, meta.decimals, 8));
    const usd = px != null ? amt * px : null;
    if (v < 0n) { if (usd != null) outUsd += usd; else unpricedOut.push(meta.symbol); }
    else if (usd != null) inUsd += usd;
    changes.push({ token: meta.address, symbol: meta.symbol, decimals: meta.decimals, delta: v.toString(), amount: (v < 0n ? "-" : "+") + fmtUnits(v < 0n ? -v : v, meta.decimals), usd: usd == null ? null : round(v < 0n ? -usd : usd) });
  }
  for (const a of approvals) { const m = await tokenMeta(env, a.token); a.symbol = m.symbol; a.decimals = m.decimals; }
  const gasPrice = big(await rpc(env, "eth_gasPrice").catch(() => "0x0"));
  const gasHype = sim.gasUsed * gasPrice;
  return {
    changes, nfts, approvals, counterparties: [...counterparties],
    outUsd: round(outUsd), inUsd: round(inUsd), unpricedOut, hypeUsd: hype,
    gas: { used: sim.gasUsed.toString(), hype: fmtUnits(gasHype, 18, 8), usd: hype ? round(Number(fmtUnits(gasHype, 18, 12)) * hype, 4) : null },
  };
}
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

// ---------- swap calldata decoding (min-out => slippage tolerance)
const W = (data, i) => big("0x" + data.slice(10 + i * 64, 10 + (i + 1) * 64));
const WA = (data, i) => "0x" + data.slice(10 + i * 64 + 24, 10 + (i + 1) * 64).toLowerCase();
function pathLast(data, offWord) {
  // dynamic address[] at offset (relative to args start)
  const off = Number(W(data, offWord)) / 32;
  const len = Number(W(data, off));
  return WA(data, off + len);
}

// ---------- Uniswap Universal Router (V2 / V3 / V4 swaps) decoding
// h = hex without 0x of an ABI-encoded blob; offsets in bytes
const hw = (h, byteOff) => big("0x" + h.slice(byteOff * 2, byteOff * 2 + 64));
const ha = (h, byteOff) => ("0x" + h.slice(byteOff * 2 + 24, byteOff * 2 + 64)).toLowerCase();
const hbytes = (h, base, slot) => { // dynamic bytes at head slot (relative to base)
  const off = base + Number(hw(h, base + slot * 32));
  const len = Number(hw(h, off));
  return h.slice((off + 32) * 2, (off + 32 + len) * 2);
};
const hbytesArr = (h, base, slot) => { // bytes[] at head slot
  const off = base + Number(hw(h, base + slot * 32));
  const n = Number(hw(h, off));
  const out = [];
  for (let i = 0; i < n; i++) {
    const eo = off + 32 + Number(hw(h, off + 32 + i * 32));
    const len = Number(hw(h, eo));
    out.push(h.slice((eo + 32) * 2, (eo + 32 + len) * 2));
  }
  return out;
};
const UR_MSG_SENDER = "0x0000000000000000000000000000000000000001";
const UR_THIS = "0x0000000000000000000000000000000000000002";
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

function decodeV4(input) {
  // V4_SWAP input = abi.encode(bytes actions, bytes[] params)
  const actions = hbytes(input, 0, 0);
  const params = hbytesArr(input, 0, 1);
  let swap = null, takeMin = 0n, takeTo = null;
  for (let i = 0; i < actions.length / 2; i++) {
    const a = parseInt(actions.substr(i * 2, 2), 16), p = params[i] || "";
    if (a === 0x06) { // SWAP_EXACT_IN_SINGLE: (PoolKey(c0,c1,fee,tick,hooks), zeroForOne, amountIn, amountOutMinimum, hookData)
      const b = Number(hw(p, 0));
      const c0 = ha(p, b), c1 = ha(p, b + 32), z = hw(p, b + 160) === 1n;
      swap = { tokenOut: z ? c1 : c0, minOut: hw(p, b + 224) };
    } else if (a === 0x07) { // SWAP_EXACT_IN: (currencyIn, PathKey[] path, amountIn, amountOutMinimum)
      const b = Number(hw(p, 0));
      const po = b + Number(hw(p, b + 32));
      const n = Number(hw(p, po));
      const last = po + 32 + Number(hw(p, po + 32 + (n - 1) * 32));
      swap = { tokenOut: ha(p, last), minOut: hw(p, b + 96) };
    } else if (a === 0x0f) { // TAKE_ALL(currency, minAmount)
      takeMin = hw(p, 32);
    } else if (a === 0x0e) { // TAKE(currency, recipient, amount)
      takeTo = ha(p, 32);
    }
  }
  if (!swap) return null;
  if (takeMin > swap.minOut) swap.minOut = takeMin;
  if (swap.tokenOut === ZERO_ADDR) swap.tokenOut = NATIVE;
  return { kind: "v4", minOut: swap.minOut, tokenOut: swap.tokenOut, recipient: takeTo && takeTo !== UR_MSG_SENDER ? takeTo : UR_MSG_SENDER };
}

function decodeUR(data) {
  const h = data.slice(10);
  const cmds = hbytes(h, 0, 0);
  const inputs = hbytesArr(h, 0, 1);
  let out = null;
  for (let i = 0; i < cmds.length / 2; i++) {
    const c = parseInt(cmds.substr(i * 2, 2), 16) & 0x1f, inp = inputs[i] || "";
    if (c === 0x00) { // V3_SWAP_EXACT_IN(recipient, amountIn, amountOutMin, path, payerIsUser)
      const path = hbytes(inp, 0, 3);
      out = { kind: "ur-v3", recipient: ha(inp, 0), minOut: hw(inp, 64), tokenOut: ("0x" + path.slice(-40)).toLowerCase() };
    } else if (c === 0x08) { // V2_SWAP_EXACT_IN(recipient, amountIn, amountOutMin, address[] path, payerIsUser)
      const po = Number(hw(inp, 96)), n = Number(hw(inp, po));
      out = { kind: "ur-v2", recipient: ha(inp, 0), minOut: hw(inp, 64), tokenOut: ha(inp, po + 32 * n) };
    } else if (c === 0x10) { // V4_SWAP
      out = decodeV4(inp) || out;
    } else if (c === 0x0c && out) { // UNWRAP_WETH(recipient, amountMin)
      const m = hw(inp, 32);
      out = { ...out, tokenOut: NATIVE, recipient: ha(inp, 0), minOut: m > out.minOut ? m : out.minOut };
    }
  }
  if (out && out.recipient === UR_THIS) out.recipient = UR_MSG_SENDER;
  return out;
}

// ---------- aggregators: KyberSwap MetaAggregationRouterV2, 0x Settler
const EEE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const nat = (a) => (a === EEE || a === ZERO_ADDR ? NATIVE : a);
function kyberDesc(h, d) { // SwapDescriptionV2 head at byte offset d
  return { kind: "kyber", tokenOut: nat(ha(h, d + 32)), recipient: ha(h, d + 192), minOut: hw(h, d + 256) };
}
function decodeAgg(data) {
  const s = data.slice(0, 10), h = data.slice(10);
  if (s === "0xe21fd0e9") { const b = Number(hw(h, 0)); return kyberDesc(h, b + Number(hw(h, b + 96))); }
  if (s === "0x8af033fb") return kyberDesc(h, Number(hw(h, 32)));
  if (s === "0x1fff991f") return { kind: "0x", recipient: ha(h, 0), tokenOut: nat(ha(h, 32)), minOut: hw(h, 64) };
  return null;
}

export function decodeSwap(data) {
  if (!data || data.length < 10) return null;
  const s = data.slice(0, 10).toLowerCase();
  try {
    switch (s) {
      case "0x38ed1739": case "0x5c11d795": return { kind: "v2", minOut: W(data, 1), tokenOut: pathLast(data, 2), recipient: WA(data, 3) };
      case "0x7ff36ab5": case "0xb6f9de95": return { kind: "v2", minOut: W(data, 0), tokenOut: pathLast(data, 1), recipient: WA(data, 2) };
      case "0x18cbafe5": case "0x791ac947": return { kind: "v2", minOut: W(data, 1), tokenOut: NATIVE, recipient: WA(data, 3) };
      case "0x414bf389": return { kind: "v3", minOut: W(data, 6), tokenOut: WA(data, 1), recipient: WA(data, 3) };
      case "0x04e45aaf": return { kind: "v3", minOut: W(data, 5), tokenOut: WA(data, 1), recipient: WA(data, 3) };
      case "0x3593564c": case "0x24856bc3": return decodeUR(data);
      case "0xe21fd0e9": case "0x8af033fb": case "0x1fff991f": return decodeAgg(data);
      case "0xc04b8d59": case "0xb858183f": {
        const base = Number(W(data, 0)) / 32; // tuple offset
        const pOff = base + Number(W(data, base)) / 32;
        const pLen = Number(W(data, pOff));
        const pHex = data.slice(10 + (pOff + 1) * 64, 10 + (pOff + 1) * 64 + pLen * 2);
        const minIdx = s === "0xc04b8d59" ? 4 : 3;
        return { kind: "v3", minOut: W(data, base + minIdx), tokenOut: ("0x" + pHex.slice(-40)).toLowerCase(), recipient: WA(data, base + 1) };
      }
    }
  } catch {}
  return null;
}

export async function getCode(env, a) {
  const k = `code:${lc(a)}`;
  const c = await env.EPHORIS_DB.get(k);
  if (c != null) return c === "1";
  const code = await rpc(env, "eth_getCode", [a, "latest"]).catch(() => "0x");
  const has = !!code && code !== "0x";
  await env.EPHORIS_DB.put(k, has ? "1" : "0", { expirationTtl: has ? 30 * 86400 : 3600 });
  return has;
}

export { short };
