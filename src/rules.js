// Rules schema + verdict engine. Pure functions, run inside the wallet's Durable Object.
import { isAddr, lc } from "./sig.js";
import { NATIVE, short } from "./chain.js";

export const DEFAULT_RULES = {
  maxTxUsd: null,          // max USD value leaving the wallet in one transaction
  maxDayUsd: null,         // max USD value leaving the wallet per UTC day (all checks of the day)
  allowedContracts: [],    // agent may only call these contracts (empty = any)
  blockedTokens: [],       // any movement or approval of these tokens is blocked
  maxSlippagePct: null,    // max slippage a swap may tolerate (from its min-out)
  unlimitedApprovals: "warn", // "warn" | "block"
  unpricedOutflow: "warn",    // tokens without a USD price leaving the wallet: "warn" | "block"
};

const num = (v, min, max) => {
  if (v === null || v === "" || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`value out of range: ${v}`);
  return n;
};
const addrList = (a, name) => {
  if (!Array.isArray(a)) a = [];
  if (a.length > 200) throw new Error(`${name}: 200 max`);
  const out = [];
  for (const x of a) { if (!isAddr(x)) throw new Error(`${name}: bad address ${x}`); if (!out.includes(lc(x))) out.push(lc(x)); }
  return out;
};
export function normalizeRules(r) {
  r = r || {};
  return {
    maxTxUsd: num(r.maxTxUsd, 0, 1e12),
    maxDayUsd: num(r.maxDayUsd, 0, 1e12),
    allowedContracts: addrList(r.allowedContracts, "allowedContracts"),
    blockedTokens: addrList(r.blockedTokens, "blockedTokens"),
    maxSlippagePct: num(r.maxSlippagePct, 0, 100),
    unlimitedApprovals: r.unlimitedApprovals === "block" ? "block" : "warn",
    unpricedOutflow: r.unpricedOutflow === "block" ? "block" : "warn",
  };
}

const usd = (x) => "$" + (Math.round(x * 100) / 100).toLocaleString("en-US");

// ctx: { rules, spentToday, wallet, tx, sim, fx (analyze result), toIsContract, swap, quote, frozen, source }
export function decide(ctx) {
  const { rules: R, spentToday, wallet, tx, sim, fx, toIsContract, swap, quote } = ctx;
  const block = [], warn = [], pass = [];
  const to = lc(tx.to);

  if (!sim.ok) block.push({ rule: "simulation", msg: `Transaction reverts on Elysium: ${String(sim.error).slice(0, 160)}` });
  if (ctx.frozen) block.push({ rule: "freeze", msg: "Wallet is frozen" });

  // contracts allowlist
  if (!tx.to) {
    (R.allowedContracts.length ? block : warn).push({ rule: "allowedContracts", msg: "Contract deployment" });
  } else if (R.allowedContracts.length && toIsContract) {
    if (!R.allowedContracts.includes(to)) block.push({ rule: "allowedContracts", msg: `Contract ${short(to)} is not on the allowed list` });
    else pass.push("allowed contract");
  }

  // blocked tokens
  if (R.blockedTokens.length) {
    const touched = new Set([...fx.changes.map((c) => c.token), ...fx.approvals.map((a) => a.token)]);
    if (R.blockedTokens.includes(to)) touched.add(to);
    for (const t of touched) if (R.blockedTokens.includes(t)) {
      const sym = fx.changes.find((c) => c.token === t)?.symbol || fx.approvals.find((a) => a.token === t)?.symbol || short(t);
      block.push({ rule: "blockedTokens", msg: `Touches blocked token ${sym}` });
    }
  }

  // value limits
  const out = fx.outUsd;
  if (R.maxTxUsd != null) {
    if (out > R.maxTxUsd) block.push({ rule: "maxTxUsd", msg: `Sends ${usd(out)}, limit per transaction is ${usd(R.maxTxUsd)}` });
    else pass.push("tx limit");
  }
  if (R.maxDayUsd != null) {
    const total = spentToday + out;
    if (total > R.maxDayUsd) block.push({ rule: "maxDayUsd", msg: `Daily total would reach ${usd(total)}, limit is ${usd(R.maxDayUsd)} (already ${usd(spentToday)} today)` });
    else if (out > 0 && total > 0.8 * R.maxDayUsd) warn.push({ rule: "maxDayUsd", msg: `Uses ${Math.round((total / R.maxDayUsd) * 100)}% of the daily limit` });
    else pass.push("day limit");
  }
  if (fx.unpricedOut.length) {
    const m = { rule: "unpricedOutflow", msg: `No USD price for ${fx.unpricedOut.join(", ")} leaving the wallet, not counted in limits` };
    (R.unpricedOutflow === "block" ? block : warn).push(m);
  }

  // approvals
  for (const a of fx.approvals) {
    if (BigInt(a.amount) === 0n) continue; // revoke
    if (R.allowedContracts.length && !R.allowedContracts.includes(a.spender)) {
      block.push({ rule: "allowedContracts", msg: `Approves ${a.symbol} to ${short(a.spender)}, not on the allowed list` });
      continue;
    }
    if (a.unlimited) {
      const m = { rule: "unlimitedApprovals", msg: a.kind === "all" ? `Gives ${short(a.spender)} control of ALL ${a.symbol} NFTs` : `Unlimited ${a.symbol} approval to ${short(a.spender)}` };
      (R.unlimitedApprovals === "block" ? block : warn).push(m);
    }
  }
  if (fx.nfts.some((n) => n.dir === "out")) warn.push({ rule: "nft", msg: `Sends ${fx.nfts.filter((n) => n.dir === "out").length} NFT(s) out of the wallet` });

  // swaps: recipient + slippage tolerance
  if (swap) {
    if (swap.recipient && swap.recipient !== lc(wallet) && !/^0x0{39}[12]$/.test(swap.recipient)) {
      block.push({ rule: "swapRecipient", msg: `Swap output goes to ${short(swap.recipient)}, not to this wallet` });
    }
    const recv = fx.changes.find((c) => c.token === (swap.tokenOut === NATIVE ? NATIVE : swap.tokenOut) && BigInt(c.delta) > 0n);
    if (recv) {
      const got = BigInt(recv.delta);
      const tol = got > 0n ? Number(((got - (swap.minOut > got ? got : swap.minOut)) * 10000n) / got) / 100 : 100;
      ctx.slippage = tol;
      if (R.maxSlippagePct != null && tol > R.maxSlippagePct) block.push({ rule: "maxSlippagePct", msg: `Swap accepts up to ${tol}% slippage (min out ${swap.minOut === 0n ? "0" : "set"}), limit is ${R.maxSlippagePct}%` });
      else if (swap.minOut === 0n) warn.push({ rule: "maxSlippagePct", msg: "Swap has no minimum output (unprotected)" });
      else pass.push("slippage");
    }
  } else if (quote && quote.token && quote.amount != null && R.maxSlippagePct != null) {
    const c = fx.changes.find((x) => x.token === lc(quote.token === "HYPE" ? NATIVE : quote.token) && BigInt(x.delta) > 0n);
    const exp = BigInt(quote.amount);
    if (c && exp > 0n) {
      const got = BigInt(c.delta);
      const tol = got >= exp ? 0 : Number(((exp - got) * 10000n) / exp) / 100;
      ctx.slippage = tol;
      if (tol > R.maxSlippagePct) block.push({ rule: "maxSlippagePct", msg: `Simulated output is ${tol}% below the quote, limit is ${R.maxSlippagePct}%` });
    }
  } else if (R.maxSlippagePct != null) {
    const ins = fx.changes.filter((c) => BigInt(c.delta) > 0n), outs = fx.changes.filter((c) => BigInt(c.delta) < 0n);
    if (ins.length && outs.length) warn.push({ rule: "maxSlippagePct", msg: "Swap-like trade with unknown min-out: slippage not verifiable (send quote)" });
  }

  if (sim.mode === "call" && sim.ok) warn.push({ rule: "simulation", msg: "Partial simulation (RPC has no trace): token movements not visible" });
  if (sim.ok && fx.changes.length === 0 && fx.approvals.length === 0 && Number(tx.value || 0) === 0 && toIsContract) pass.push("no asset movement");

  const verdict = block.length ? "BLOCK" : warn.length ? "WARN" : "OK";
  return { verdict, reasons: [...block.map((r) => ({ ...r, level: "block" })), ...warn.map((r) => ({ ...r, level: "warn" }))], passed: pass };
}

export function summarize(tx, sim, fx, verdict) {
  if (!sim.ok) return `Reverts: ${String(sim.error).slice(0, 120)}`;
  const parts = [];
  const outs = fx.changes.filter((c) => c.delta.startsWith("-"));
  const ins = fx.changes.filter((c) => !c.delta.startsWith("-"));
  const fmt = (c) => `${c.amount.replace(/^[-+]/, "")} ${c.symbol}${c.usd != null ? ` (${usd(Math.abs(c.usd))})` : ""}`;
  if (outs.length) parts.push(`Sends ${outs.map(fmt).join(" + ")}${fx.counterparties.length === 1 ? ` to ${short(fx.counterparties[0])}` : ""}`);
  if (ins.length) parts.push(`receives ${ins.map(fmt).join(" + ")}`);
  for (const a of fx.approvals) parts.push(BigInt(a.amount) === 0n ? `revokes ${a.symbol} approval` : `approves ${a.unlimited ? "unlimited" : ""} ${a.symbol} to ${short(a.spender)}`.replace("  ", " "));
  for (const n of fx.nfts) parts.push(`${n.dir === "out" ? "sends" : "receives"} NFT #${n.id}`);
  if (!parts.length) parts.push(`Calls ${short(lc(tx.to))} with no asset movement`);
  let s = parts.join(", ");
  s = s[0].toUpperCase() + s.slice(1);
  return `${s}. Gas ≈ ${fx.gas.hype} HYPE.`;
}
