# Contributing

Thanks for helping keep AI agents in check on Elysium.

## Run it locally

```bash
npm install
cp .dev.vars.example .dev.vars   # set RPC_URL to an Elysium RPC that serves debug_traceCall
npx wrangler dev
```

## Verify the vault bytecode

CI runs this on every push and pull request. To run it yourself:

```bash
npm install --prefix .ci solc@0.8.24 @noble/hashes@1.8.0
node scripts/verify-vault.mjs
```

## Pull requests

- One change per pull request, with a clear description of what changes and why.
- If you touch `contracts/EphorisAccount.sol`, rebuild `src/account-bytecode.js` with the same settings (solc 0.8.24, optimizer 1000 runs, EVM paris, source name `EphorisAccount.sol`) and copy the source to `public/contracts/`. CI fails otherwise.
- Keep the README true to the code. No claim the code does not back.
- Never commit secrets. `.dev.vars` is ignored for a reason.

## Security

Do not open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
