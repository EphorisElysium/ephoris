// Guarded accounts + sealed verdicts.
// - Every verdict is sealed: an EIP-712 signature by the Ephoris signer, verifiable by anyone.
// - EphorisAccount (contracts/EphorisAccount.sol): an agent can only move funds through it with a
//   permit signed by Ephoris, and Ephoris only signs permits for verdicts OK.
import { secp256k1 } from "@noble/curves/secp256k1";
import { hex, keccak, lc, unhex } from "./sig.js";
import { CHAIN_ID, big, rpc, toHexQ } from "./chain.js";
import { ACCOUNT_BYTECODE, ACCOUNT_RUNTIME_HASH } from "./account-bytecode.js";

export { ACCOUNT_BYTECODE, ACCOUNT_RUNTIME_HASH };
export const PERMIT_TTL_S = 600;
const ZERO = "0x0000000000000000000000000000000000000000";

// ---------- abi words
const word = (h) => h.replace(/^0x/, "").padStart(64, "0");
const wAddr = (a) => word(lc(a || ZERO));
const wUint = (v) => word(BigInt(v).toString(16));
const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
const kHex = (b) => hex(keccak(b));

// ---------- EIP-712
const DOMAIN_TYPE = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)";
const DOMAIN_TYPE_NOVC = "EIP712Domain(string name,string version,uint256 chainId)";
export const PERMIT_TYPE = "Permit(address account,address to,uint256 value,bytes32 dataHash,uint256 nonce,uint256 deadline)";
export const VERDICT_TYPE = "Verdict(string id,address wallet,address from,address to,uint256 value,bytes32 dataHash,string verdict,uint256 issuedAt)";

function domainHash(verifyingContract) {
  const parts = [word(kHex(verifyingContract ? DOMAIN_TYPE : DOMAIN_TYPE_NOVC)), word(kHex("EPHORIS")), word(kHex("1")), wUint(CHAIN_ID)];
  if (verifyingContract) parts.push(wAddr(verifyingContract));
  return keccak(unhex(parts.join("")));
}
function digest712(domain, structHash) {
  return keccak(cat(new Uint8Array([0x19, 0x01]), domain, structHash));
}
export function permitDigest(account, to, value, dataHash, nonce, deadline) {
  const s = keccak(unhex([word(kHex(PERMIT_TYPE)), wAddr(account), wAddr(to), wUint(value), word(dataHash), wUint(nonce), wUint(deadline)].join("")));
  return digest712(domainHash(account), s);
}
export function verdictDigest(m) {
  const s = keccak(unhex([word(kHex(VERDICT_TYPE)), word(kHex(m.id)), wAddr(m.wallet), wAddr(m.from), wAddr(m.to), wUint(m.value), word(m.dataHash), word(kHex(m.verdict)), wUint(m.issuedAt)].join("")));
  return digest712(domainHash(null), s);
}

// ---------- signer key (lives only inside the "_signer" Durable Object)
export function newKey() { return hex(secp256k1.utils.randomPrivateKey()).slice(2); }
export function addressOf(priv) {
  const pub = secp256k1.getPublicKey(unhex(priv), false);
  return hex(keccak(pub.slice(1)).slice(12)).toLowerCase();
}
export function signDigest(priv, d) {
  const s = secp256k1.sign(d, unhex(priv), { lowS: true });
  return "0x" + s.r.toString(16).padStart(64, "0") + s.s.toString(16).padStart(64, "0") + (27 + s.recovery).toString(16);
}
const signer = (env) => env.EPHOR.get(env.EPHOR.idFromName("_signer"));
export const signerAddress = (env) => signer(env).signerAddress();
const sign = (env, d) => signer(env).signDigest(hex(d));

// ---------- sealed verdicts
export async function sealVerdict(env, { id, wallet, tx, verdict, issuedAt }) {
  const message = {
    id, wallet: lc(wallet), from: lc(tx.from), to: lc(tx.to || ZERO), value: String(tx.value || "0"),
    dataHash: kHex(unhex(tx.data || "0x")), verdict, issuedAt: Math.floor(issuedAt / 1000),
  };
  const { address, signature } = await sign(env, verdictDigest(message));
  return {
    signer: address, signature,
    domain: { name: "EPHORIS", version: "1", chainId: CHAIN_ID },
    types: { Verdict: VERDICT_TYPE.slice(8, -1).split(",").map((f) => { const [type, name] = f.split(" "); return { name, type }; }) },
    primaryType: "Verdict", message,
  };
}

// ---------- guarded account reads
const call = (env, to, data) => rpc(env, "eth_call", [{ to, data }, "latest"]);
export async function accountInfo(env, account) {
  const code = await rpc(env, "eth_getCode", [account, "latest"]);
  if (!code || code === "0x") return { account: lc(account), valid: false, reason: "no contract at this address" };
  if (kHex(unhex(code)) !== ACCOUNT_RUNTIME_HASH) return { account: lc(account), valid: false, reason: "not an EphorisAccount" };
  const [o, e, n, f] = await Promise.all([call(env, account, "0x8da5cb5b"), call(env, account, "0xdd3c19ad"), call(env, account, "0xaffed0e0"), call(env, account, "0x350f1647")]);
  const balance = big(await rpc(env, "eth_getBalance", [account, "latest"]));
  return {
    account: lc(account), valid: true, owner: "0x" + o.slice(-40).toLowerCase(), ephor: "0x" + e.slice(-40).toLowerCase(),
    nonce: big(n).toString(), agentsFrozen: big(f) === 1n, balance: balance.toString(),
  };
}
export async function isAgentOf(env, account, agent) {
  return big(await call(env, account, "0x1ffbb064" + wAddr(agent))) === 1n;
}

// ---------- permit: only for verdict OK on a guarded account
function encodeExecute(to, value, data, deadline, signature) {
  const d = (data || "0x").replace(/^0x/, ""), sg = signature.replace(/^0x/, "");
  const pad = (h) => h + "0".repeat((64 - (h.length % 64)) % 64);
  const offData = 5 * 32, offSig = offData + 32 + pad(d).length / 2;
  return "0xd2c88a7c" + wAddr(to) + wUint(value) + wUint(offData) + wUint(deadline) + wUint(offSig) +
    wUint(d.length / 2) + pad(d) + wUint(sg.length / 2) + pad(sg);
}
export async function buildPermit(env, info, tx) {
  const deadline = Math.floor(Date.now() / 1000) + PERMIT_TTL_S;
  const dataHash = kHex(unhex(tx.data || "0x"));
  const { address, signature } = await sign(env, permitDigest(info.account, tx.to, tx.value, dataHash, info.nonce, deadline));
  return {
    account: info.account, signer: address, nonce: info.nonce, deadline, dataHash, signature,
    execute: { to: info.account, data: encodeExecute(tx.to, tx.value, tx.data, deadline, signature), value: "0", chainId: CHAIN_ID },
    note: "Send execute from an agent address the owner allowed (setAgent). One permit, one call, valid 10 minutes.",
  };
}
export { toHexQ };
