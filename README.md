<p align="center">
  <img src="assets/banner.jpg" alt="EPHORIS" width="100%">
</p>

<h1 align="center">EPHORIS</h1>

<p align="center">
  <b>The agent check layer for Elysium.</b><br>
  Every agent answers to the law.
</p>

<p align="center">
  <a href="https://ephoris.tech"><img alt="Website" src="https://img.shields.io/badge/site-ephoris.tech-127a4c?style=flat-square"></a>
  <a href="https://x.com/EphorisElysium"><img alt="X" src="https://img.shields.io/badge/X-@EphorisElysium-131a15?style=flat-square&logo=x"></a>
  <a href="https://github.com/EphorisElysium/ephoris/actions/workflows/verify-vault.yml"><img alt="Vault bytecode verified" src="https://github.com/EphorisElysium/ephoris/actions/workflows/verify-vault.yml/badge.svg"></a>
  <img alt="Elysium" src="https://img.shields.io/badge/chain-Elysium%2099901-131a15?style=flat-square">
  <img alt="Simulation" src="https://img.shields.io/badge/simulation-debug__traceCall-2b2b2b?style=flat-square">
  <img alt="EIP-712" src="https://img.shields.io/badge/verdicts-EIP--712%20sealed-2b2b2b?style=flat-square">
  <img alt="MCP" src="https://img.shields.io/badge/MCP-ready-2b2b2b?style=flat-square">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-2b2b2b?style=flat-square">
</p>

---

AI agents are getting wallets. One bad prompt, one poisoned tool result or one careless slippage setting, and the funds are gone.

EPHORIS sits between the agent and the wallet. The agent proposes a transaction. EPHORIS **simulates it for real on Elysium**, applies the **rules the owner signed with their wallet**, and answers **OK, WARN or BLOCK** with a plain summary of what would actually move. Every verdict is **sealed with an EIP-712 signature** and written to a **public log**.

With the optional **guarded vault**, the verdict is enforced on-chain: the agent cannot move a single wei without an Ephoris permit for that exact call.

EPHORIS never holds anyone's funds.

## Highlights

| | |
|---|---|
| **Real simulation** | `debug_traceCall` with a call tracer and logs, on the latest Elysium block. Falls back to `eth_simulateV1`, then `eth_call`. A transaction that would revert is blocked before it costs gas. |
| **Effects, not calldata** | Reads what really moves: HYPE, ERC-20 transfers and approvals, NFT transfers and operator approvals. Values are priced in USD (HYPE from Hyperliquid mids, stablecoins at $1). |
| **Signed rules** | Max per transaction, max per day, allowed contracts, blocked tokens, max slippage, unlimited approvals and unpriced outflows (warn or block). Signed by the owner's wallet, enforced server side. An agent key cannot read past them or change them. |
| **Swap decoding** | Uniswap V2 and V3 routers, Universal Router (V2, V3 and V4 swaps), KyberSwap and 0x Settler. The min-out becomes a slippage figure, and a swap paying out to another address is blocked. |
| **Agent keys** | One key per agent, named, revocable and stored as a hash. Agent calls are rate limited to 60 per minute per wallet. |
| **Freeze** | One click cuts every agent key at once. Unfreezing takes a fresh wallet signature. |
| **Sealed verdicts** | Each verdict is signed with EIP-712 by the Ephoris signer. Anyone can check a seal with `POST /v1/verify` or plain `ecrecover`. |
| **Guarded vault** | `EphorisAccount`, a small contract owned by the user. Allowed agents can only execute with a permit that Ephoris signs on an OK verdict, for that exact target, value and calldata. The owner keeps full control at all times, even if Ephoris is offline. |
| **Daily spend** | An executed transaction counts toward the daily limit. `POST /v1/report` checks on-chain that the sent transaction is exactly the one that was checked. An unexecuted OK or WARN check reserves its amount for 30 minutes. |
| **Public log** | Every verdict of a wallet is public at `/v1/log/{wallet}`. |
| **MCP** | Claude, Cursor or any MCP client plugs in with one URL and its key. Four tools. |
| **Oracle** | A built-in agent in the app: describe a transfer, an approval or a contract call in plain words, it builds the transaction, checks it, then you sign it in your wallet. |

## How it works

```mermaid
flowchart LR
  O[Owner wallet] -->|signed rules| E[EPHORIS]
  A[AI agent] -->|proposal + key| E
  E -->|debug_traceCall| R[Elysium]
  E -->|verdict + seal| A
  E -->|permit on OK| A
  A -->|execute| V[Guarded vault]
  V -->|exact call| T[Target]
  E --> L[(Public log)]
```

1. **Sign in.** The owner connects a wallet and signs a message. No transaction, no gas.
2. **Set the law.** The owner signs the rules. They are stored per wallet and only a new wallet signature can change them.
3. **Forge keys.** One API key per agent.
4. **Check.** Before sending anything, the agent calls `POST /v1/check` (or the `ephoris_check` MCP tool).
5. **Verdict.** EPHORIS simulates the transaction, extracts every asset change, prices it, runs the rules and returns the verdict, the reasons, the balance changes and the seal.
6. **Execute.** On OK, the agent sends the transaction, or with a vault, sends `permit.execute` from its allowed address. Then it reports the hash.

## Quick start for agents

Get a key in the app at [ephoris.tech/app](https://ephoris.tech/app), tab **Keys**.

**Check a transaction**

```bash
curl https://ephoris.tech/v1/check \
  -H "authorization: Bearer eph_your_key" \
  -H "content-type: application/json" \
  -d '{ "tx": { "to": "0x...", "value": "50000000000000000", "data": "0x" },
        "intent": "Pay 0.05 HYPE" }'
```

`value` is in wei. `from` is optional: it defaults to the owner's vault if one is linked, otherwise to the wallet.

**Answer (shortened)**

```json
{
  "id": "9f2c...",
  "verdict": "OK",
  "summary": "Sends 0.05 HYPE to 0x...",
  "reasons": [],
  "passed": ["tx limit", "day limit"],
  "simulation": { "mode": "trace", "ok": true },
  "changes": [{ "symbol": "HYPE", "delta": "-50000000000000000", "amount": "-0.05", "usd": -3.05 }],
  "seal": { "signer": "0x6606...", "signature": "0x...", "message": { "verdict": "OK" } },
  "permit": null
}
```

Each reason carries a `level` (`block` or `warn`), the `rule` that fired and a readable `msg`.

**Report after sending**

```bash
curl https://ephoris.tech/v1/report \
  -H "authorization: Bearer eph_your_key" \
  -H "content-type: application/json" \
  -d '{ "checkId": "9f2c...", "txHash": "0x..." }'
```

**With a guarded vault**

```js
const rec = await check(tx);
if (rec.verdict !== "OK" || !rec.permit?.issued) stop(rec.reasons);
const hash = await agent.sendTransaction(rec.permit.execute); // from the allowed agent address
await report(rec.id, hash);
```

The permit is bound to the vault, the target, the value, the calldata hash and the vault nonce, and expires after 10 minutes.

## MCP

Claude Code:

```bash
claude mcp add --transport http ephoris https://ephoris.tech/mcp \
  --header "Authorization: Bearer eph_your_key"
```

Any MCP client:

```json
{
  "mcpServers": {
    "ephoris": {
      "type": "http",
      "url": "https://ephoris.tech/mcp",
      "headers": { "Authorization": "Bearer eph_your_key" }
    }
  }
}
```

| Tool | What it does |
|---|---|
| `ephoris_check` | Simulate a transaction and get the verdict, the changes, the reasons and the seal (and a permit with a vault). |
| `ephoris_rules` | Read the owner's rules and today's spend. |
| `ephoris_account` | Read the guarded vault: address, nonce, balance, frozen state, and whether an agent address is allowed. |
| `ephoris_report` | Report the hash of a sent transaction so it counts in the daily spend. |

## API

**Agent** (header `Authorization: Bearer eph_...`)

| Method | Path | |
|---|---|---|
| POST | `/v1/check` | Simulate and judge a transaction |
| POST | `/v1/report` | Report a sent transaction (`checkId`, `txHash`) |
| GET | `/v1/rules` | Owner rules, today's spend, frozen state |
| GET | `/v1/account?agent=0x...` | Guarded vault state |
| POST | `/mcp` | MCP endpoint (streamable HTTP, JSON-RPC) |

**Public**

| Method | Path | |
|---|---|---|
| GET | `/v1/log/{wallet}` | Every verdict of a wallet, its rules and today's spend |
| GET | `/v1/check/{id}` | One check (kept 30 days) |
| GET | `/v1/feed` | Latest verdicts across all wallets |
| POST | `/v1/verify` | Verify a seal: `{ "seal": { "message", "signature" } }` |
| GET | `/api/guard` | Vault bytecode, runtime hash, EIP-712 types, current signer |
| GET | `/api/status` | Service and RPC status |

**Owner** routes (`/api/login`, `/api/rules`, `/api/keys`, `/api/freeze`, `/api/unfreeze`, `/api/account`) are driven by the app and require a wallet signature or a session from one.

## Guarded vault

Source: [`contracts/EphorisAccount.sol`](contracts/EphorisAccount.sol) (Solidity 0.8.24, MIT). Deployed from the app, owned by the user.

| Function | Who | |
|---|---|---|
| `execute(to, value, data, deadline, signature)` | allowed agent | Runs the call only with a valid Ephoris permit for it. Increments the nonce. |
| `ownerExecute(to, value, data)` | owner | Moves anything, any time. No permit needed. |
| `setAgent(agent, allowed)` | owner | Allow or remove an agent address. |
| `freezeAgents(frozen)` | owner | Stop every agent on-chain. |
| `setEphor(signer)` | owner | Choose which signer the vault trusts. |
| `setOwner(owner)` | owner | Transfer ownership. |

EIP-712 types (domain `EPHORIS`, version `1`, chain `99901`):

```
Permit(address account,address to,uint256 value,bytes32 dataHash,uint256 nonce,uint256 deadline)
Verdict(string id,address wallet,address from,address to,uint256 value,bytes32 dataHash,string verdict,uint256 issuedAt)
```

The Permit domain also carries the vault address as `verifyingContract`, so a permit is valid for one vault only.

## Deployments

| | |
|---|---|
| Network | Elysium mainnet, chain id `99901` |
| Service | [ephoris.tech](https://ephoris.tech), API at `https://ephoris.tech/v1`, MCP at `https://ephoris.tech/mcp` |
| Ephoris signer | `0x660644c8efbe15177e10cc3468ebbd84f19cf2ef` |
| Vault runtime code hash | `0xa54ad25c456fd60393e04fd809b8a2d86b2618ab6db9cbdd62bd4b5cfbdb0df9` |
| Vault compiler | solc 0.8.24, optimizer 1000 runs, EVM paris |

Every seal and every permit is signed by the Ephoris signer. `GET https://ephoris.tech/api/guard` returns the live signer, the vault bytecode and its runtime code hash, so you can compare them with this table.

A vault is a genuine `EphorisAccount` when the keccak256 of its runtime code equals the hash above. EPHORIS checks this before every vault check and refuses any other contract. On every push, CI compiles [`contracts/EphorisAccount.sol`](contracts/EphorisAccount.sol) with solc and checks the result byte for byte against [`src/account-bytecode.js`](src/account-bytecode.js), the bytecode the app deploys ([`scripts/verify-vault.mjs`](scripts/verify-vault.mjs)).

## Security model

- **No custody.** EPHORIS never holds funds or private keys of users. The Ephoris signer cannot move anything on its own: it only approves a call that an allowed agent already submits, and the owner can replace it, freeze agents or move funds directly at any time.
- **Wallet signatures.** Every owner action is a `personal_sign` message that names the action, the wallet, the SHA-256 of the payload, a single-use nonce and a timestamp valid 10 minutes. Replays and tampered payloads are refused.
- **Keys.** API keys are stored as SHA-256 hashes. A revoked or frozen key stops working on the next call.
- **Direct mode is cooperative.** Without a vault, the agent must call EPHORIS and respect the verdict. For on-chain enforcement, use the vault: there the agent has no way around the permit.

Found a vulnerability? See [SECURITY.md](SECURITY.md).

## Self-host

Runs on Cloudflare Workers with a Durable Object per wallet and a KV namespace.

```bash
git clone https://github.com/EphorisElysium/ephoris.git && cd ephoris
npm install
npx wrangler kv namespace create EPHORIS_DB    # put the id in wrangler.toml
npx wrangler secret put RPC_URL                # Elysium RPC with debug_traceCall
npx wrangler secret put GROQ_API_KEY           # optional, for the Oracle
npx wrangler deploy
```

The public Elysium RPC does not serve `debug_traceCall`. Use a private endpoint that does (Alchemy supports Elysium). Without it, EPHORIS falls back to `eth_simulateV1` if the RPC serves it, otherwise to a partial simulation, and then flags every verdict as partial.

The Ephoris signer key is generated on first use inside its own Durable Object and never leaves it.

Local development: copy `.dev.vars.example` to `.dev.vars`, fill it, then `npx wrangler dev`.

## Layout

```
src/
  index.js        router, checks, reports, MCP, status
  chain.js        Elysium RPC, simulation, effects, prices, swap decoding
  rules.js        rules schema and verdict engine
  ephor.js        Durable Object: rules, keys, sessions, freeze, spend, log, signer
  guard.js        EIP-712 permits and seals, vault reads
  agent.js        Oracle (Groq): plain words to a transaction
  sig.js          secp256k1, keccak, personal_sign
  account-bytecode.js  compiled EphorisAccount
contracts/
  EphorisAccount.sol
public/           site and app (ephoris.tech, ephoris.tech/app)
scripts/
  verify-vault.mjs     compiles the vault and checks the deployed bytecode
.github/          CI workflow and issue templates
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports go through [SECURITY.md](SECURITY.md), never a public issue.

## License

MIT
