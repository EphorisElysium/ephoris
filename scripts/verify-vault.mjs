// Compiles contracts/EphorisAccount.sol with solc 0.8.24 (optimizer 1000 runs, EVM paris)
// and checks that the result is exactly the bytecode the server deploys (src/account-bytecode.js).
// Usage:
//   npm install --prefix .ci solc@0.8.24 @noble/hashes@1.8.0
//   node scripts/verify-vault.mjs
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { ACCOUNT_BYTECODE, ACCOUNT_RUNTIME_HASH } from "../src/account-bytecode.js";

const require = createRequire(resolve(process.env.SOLC_DIR || ".ci", "noop.js"));
const solc = require("solc");
const { keccak_256 } = require("@noble/hashes/sha3");

const SOURCE = "contracts/EphorisAccount.sol";
const SERVED = "public/contracts/EphorisAccount.sol";
const SETTINGS = { optimizer: { enabled: true, runs: 1000 }, evmVersion: "paris" };

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `\n      ${detail}` : ""}`);
  if (!ok) failed++;
};

const version = solc.version();
check("compiler is solc 0.8.24", version.startsWith("0.8.24+"), version);

const source = readFileSync(SOURCE, "utf8");
check("served source equals compiled source", readFileSync(SERVED, "utf8") === source, `${SERVED} differs from ${SOURCE}`);

const input = {
  language: "Solidity",
  sources: { "EphorisAccount.sol": { content: source } },
  settings: { ...SETTINGS, outputSelection: { "*": { EphorisAccount: ["evm.bytecode.object", "evm.deployedBytecode.object"] } } },
};
const output = JSON.parse(solc.compile(JSON.stringify(input)));
const errors = (output.errors || []).filter((e) => e.severity === "error");
check("contract compiles", errors.length === 0, errors.map((e) => e.formattedMessage).join("\n"));
if (errors.length) process.exit(1);

const evm = output.contracts["EphorisAccount.sol"].EphorisAccount.evm;
const creation = "0x" + evm.bytecode.object;
const runtime = evm.deployedBytecode.object;
const runtimeHash = "0x" + Buffer.from(keccak_256(Buffer.from(runtime, "hex"))).toString("hex");

check("creation bytecode matches src/account-bytecode.js", creation === ACCOUNT_BYTECODE, `compiled ${creation.length} chars, expected ${ACCOUNT_BYTECODE.length}`);
check("runtime code hash matches ACCOUNT_RUNTIME_HASH", runtimeHash === ACCOUNT_RUNTIME_HASH, `compiled ${runtimeHash}, expected ${ACCOUNT_RUNTIME_HASH}`);

console.log(`\nruntime code hash: ${runtimeHash}`);
if (failed) {
  console.log(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("vault bytecode verified");
