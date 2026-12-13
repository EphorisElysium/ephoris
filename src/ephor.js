// One Durable Object per wallet: rules, agent keys, freeze, sessions, daily spend, verdict log.
// The "_feed" instance keeps the public feed of recent verdicts across all wallets.
import { DurableObject } from "cloudflare:workers";
import { DEFAULT_RULES, decide } from "./rules.js";
import { addressOf, newKey, signDigest } from "./guard.js";
import { unhex } from "./sig.js";

const DAY_MS = 86400000;
const RESERVE_MS = 30 * 60 * 1000; // an unexecuted OK/WARN check counts toward the daily limit for 30 min
const LOG_MAX = 400;
const RATE_PER_MIN = 60;
const day = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

export class Ephor extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.s = ctx.storage; }
  async g(k, d) { const v = await this.s.get(k); return v === undefined ? d : v; }

  // ---------- replay protection + sessions
  async useNonce(nonce) {
    const now = Date.now();
    const n = await this.g("nonces", {});
    for (const k in n) if (n[k] < now) delete n[k];
    if (n[nonce]) return false;
    n[nonce] = now + 20 * 60 * 1000;
    await this.s.put("nonces", n);
    return true;
  }
  async createSession(hash) {
    const now = Date.now();
    const s = await this.g("sessions", {});
    for (const k in s) if (s[k] < now) delete s[k];
    s[hash] = now + DAY_MS;
    await this.s.put("sessions", s);
    return s[hash];
  }
  async checkSession(hash) { const s = await this.g("sessions", {}); return !!s[hash] && s[hash] > Date.now(); }
  async dropSession(hash) { const s = await this.g("sessions", {}); delete s[hash]; await this.s.put("sessions", s); }

  // ---------- rules
  async setRules(rec) { await this.s.put("rules", rec); return rec; }
  async rulesRecord() { return await this.g("rules", null); }

  // ---------- keys
  async createKey(id, name, hash) {
    const keys = await this.g("keys", {});
    if (Object.values(keys).filter((k) => !k.revoked).length >= 25) throw new Error("25 active keys max");
    keys[id] = { id, name, hash, created: Date.now(), lastUsed: null, uses: 0, revoked: null };
    await this.s.put("keys", keys);
  }
  async revokeKey(id) {
    const keys = await this.g("keys", {});
    if (!keys[id]) return false;
    if (!keys[id].revoked) keys[id].revoked = Date.now();
    await this.s.put("keys", keys);
    return true;
  }
  async authKey(id, hash) {
    const keys = await this.g("keys", {});
    const k = keys[id];
    if (!k || k.hash !== hash) return { ok: false, status: 401, error: "invalid api key" };
    if (k.revoked) return { ok: false, status: 401, error: "api key revoked" };
    const fr = await this.g("frozen", null);
    if (fr) return { ok: false, status: 423, error: "wallet frozen: all agent keys are cut", frozenAt: fr.at };
    const minute = Math.floor(Date.now() / 60000);
    const rate = await this.g("rate", { minute, n: 0 });
    if (rate.minute !== minute) { rate.minute = minute; rate.n = 0; }
    if (++rate.n > RATE_PER_MIN) return { ok: false, status: 429, error: `rate limit ${RATE_PER_MIN}/min` };
    k.lastUsed = Date.now(); k.uses++;
    await this.s.put({ rate, keys });
    return { ok: true, name: k.name };
  }

  // ---------- freeze
  async freeze(by) { const f = { at: Date.now(), by }; await this.s.put("frozen", f); return f; }
  async unfreeze() { await this.s.delete("frozen"); return true; }

  // ---------- spend
  async spentToday() {
    const now = Date.now(), today = day(now);
    const res = (await this.g("res", [])).filter((r) => now - r.at < 2 * DAY_MS);
    return res.filter((r) => r.day === today && (r.executed || now - r.at < RESERVE_MS)).reduce((s, r) => s + r.usd, 0);
  }

  // ---------- decision: atomic (rules + spend + freeze + log in one place)
  async decide(input) {
    const rec = await this.g("rules", null);
    const rules = rec ? rec.rules : DEFAULT_RULES;
    const frozen = await this.g("frozen", null);
    const spent = await this.spentToday();
    const ctx = { ...input, rules, spentToday: spent, frozen: String(input.source).startsWith("site") ? null : frozen };
    const d = decide(ctx);
    const now = Date.now();
    if (d.verdict !== "BLOCK" && input.fx.outUsd > 0) {
      const res = (await this.g("res", [])).filter((r) => now - r.at < 2 * DAY_MS);
      res.push({ id: input.id, usd: input.fx.outUsd, at: now, day: day(now), executed: false });
      await this.s.put("res", res);
    }
    const entry = {
      id: input.id, at: now, verdict: d.verdict,
      to: input.tx.to || null, value: String(input.tx.value || "0"), outUsd: input.fx.outUsd, mode: input.sim.mode,
      source: input.source, key: input.keyName || null, reasons: d.reasons.map((r) => r.msg), txHash: null,
    };
    return { ...d, entry, spentToday: spent, rulesSet: !!rec, rulesVersion: rec ? rec.updated : null, slippage: ctx.slippage ?? null };
  }
  async log(entry) {
    const log = await this.g("log", []);
    log.unshift(entry);
    if (log.length > LOG_MAX) log.length = LOG_MAX;
    await this.s.put("log", log);
  }
  async report(id, txHash, status) {
    const res = await this.g("res", []);
    const r = res.find((x) => x.id === id);
    if (r) { r.executed = status !== "reverted"; if (!r.executed) r.at = 0; await this.s.put("res", res); }
    const log = await this.g("log", []);
    const e = log.find((x) => x.id === id);
    if (e) { e.txHash = txHash; e.executed = status; await this.s.put("log", log); }
    return !!e;
  }

  // ---------- reads
  async publicState(limit = 100) {
    const [rec, fr, log] = await Promise.all([this.g("rules", null), this.g("frozen", null), this.g("log", [])]);
    return { rules: rec, frozen: fr, spentToday: await this.spentToday(), log: log.slice(0, limit) };
  }
  async privateState() {
    const pub = await this.publicState(50);
    const keys = Object.values(await this.g("keys", {})).map(({ hash, ...k }) => k).sort((a, b) => b.created - a.created);
    return { ...pub, keys };
  }

  // ---------- guarded account (owner's instance)
  async setAccount(a) { if (a) await this.s.put("account", a); else await this.s.delete("account"); return a; }
  async getAccount() { return await this.g("account", null); }

  // ---------- Ephoris signer (instance "_signer" only). The key never leaves this object.
  async key() {
    let k = await this.s.get("pk");
    if (!k) { k = newKey(); await this.s.put("pk", k); }
    return k;
  }
  async signerAddress() { return addressOf(await this.key()); }
  async signDigest(d) {
    const k = await this.key();
    if (!/^0x[0-9a-f]{64}$/.test(d)) throw new Error("bad digest");
    return { address: addressOf(k), signature: signDigest(k, unhex(d)) };
  }

  // ---------- global feed (instance "_feed")
  async feedPush(e) {
    const f = await this.g("feed", []);
    f.unshift(e);
    if (f.length > 120) f.length = 120;
    const st = await this.g("stats", { checks: 0, ok: 0, warn: 0, block: 0, wallets: {} });
    st.checks++; st[e.verdict.toLowerCase()]++;
    if (!st.wallets[e.wallet]) { st.wallets[e.wallet] = 1; }
    await this.s.put({ feed: f, stats: st });
  }
  async feed(limit = 50) {
    const [f, st] = await Promise.all([this.g("feed", []), this.g("stats", { checks: 0, ok: 0, warn: 0, block: 0, wallets: {} })]);
    return { entries: f.slice(0, limit), stats: { checks: st.checks, ok: st.ok, warn: st.warn, block: st.block, wallets: Object.keys(st.wallets).length } };
  }
}
