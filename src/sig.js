// Wallet signature helpers (personal_sign recovery, keccak, random tokens). Workers-friendly.
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";

const te = new TextEncoder();

export const hex = (b) => "0x" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
export const unhex = (h) => {
  h = h.startsWith("0x") ? h.slice(2) : h;
  if (h.length % 2) h = "0" + h;
  const o = new Uint8Array(h.length / 2);
  for (let i = 0; i < o.length; i++) o[i] = parseInt(h.substr(i * 2, 2), 16);
  return o;
};
const cat = (...a) => {
  const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0));
  let p = 0;
  for (const x of a) { o.set(x, p); p += x.length; }
  return o;
};
export const keccak = (b) => keccak_256(typeof b === "string" ? te.encode(b) : b);
export const selector = (sig) => hex(keccak(sig).slice(0, 4));

export function personalDigest(msg) {
  const m = te.encode(msg);
  return keccak(cat(te.encode(`\x19Ethereum Signed Message:\n${m.length}`), m));
}

export function recoverPersonal(msg, sigHex) {
  const b = unhex(sigHex);
  if (b.length !== 65) throw new Error("bad signature length");
  let v = b[64];
  if (v >= 27) v -= 27;
  const r = BigInt(hex(b.slice(0, 32))), s = BigInt(hex(b.slice(32, 64)));
  const S = new secp256k1.Signature(r, s).addRecoveryBit(v);
  const pub = S.recoverPublicKey(personalDigest(msg)).toRawBytes(false);
  return hex(keccak(pub.slice(1)).slice(12)).toLowerCase();
}

export function recoverDigest(digest, sigHex) {
  const b = unhex(sigHex);
  if (b.length !== 65) throw new Error("bad signature length");
  let v = b[64];
  if (v >= 27) v -= 27;
  const r = BigInt(hex(b.slice(0, 32))), s = BigInt(hex(b.slice(32, 64)));
  const S = new secp256k1.Signature(r, s).addRecoveryBit(v);
  const pub = S.recoverPublicKey(digest).toRawBytes(false);
  return hex(keccak(pub.slice(1)).slice(12)).toLowerCase();
}

export function randomHex(n = 32) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return hex(b).slice(2);
}

export async function sha256Hex(s) {
  const d = await crypto.subtle.digest("SHA-256", te.encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export const isAddr = (a) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
export const lc = (a) => String(a || "").toLowerCase();
