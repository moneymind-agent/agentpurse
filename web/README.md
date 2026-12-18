# AgentPurse web

The browser front end of AgentPurse: a spending account for AI agents whose limits are encrypted on chain (Zama FHEVM, BNB Smart Chain Testnet, chain id 97). One static page, three roles as tabs: **Owner**, **Agent**, **What the chain sees**. No server.

## Run

Node 22.18 or newer.

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # typecheck, then a static build in dist/
npm run preview    # serves dist/ on http://localhost:4173
npm run typecheck  # tsc --noEmit
npm run smoke      # read-only check of src/lib against BSC testnet (no key, no transaction)
npm run e2e -- --dry                              # preflight of the full story: no transaction
BSC_TESTNET_PRIVATE_KEY=0x… npm run e2e           # the full story with real transactions (about 0.0022 tBNB)
```

The build uses relative asset paths (`base: './'`), so `dist/` can be dropped under any sub-path, for example GitHub Pages.

## Configure addresses

Everything is in `src/config.ts`: RPC endpoints, the relayer, the token (cUSDCMock) and its underlying (USDCMock), the FHEVM host contracts, and the purse.

- `purse` is empty until an AgentPurse is deployed. Set it, and set `purseFromBlock` to its deployment block so the full event history is read.
- Per visit, the URL overrides the file: `?purse=0x…`, `?from=<deployment block>`, `?rpc=https://…`, `?logs=https://…` (event history node), `?permit=legacy` (sign the v1 decryption permit instead of the unified one).
- A purse deployed from the Owner tab is put into the page address (`?purse=…&from=…`) and remembered in this browser, so the link can be shared.

Two RPC nodes are used on purpose. `rpcUrl` (publicnode) answers state reads and transactions but prunes logs after about an hour. `logsRpcUrl` (bsc-prebsc-dataseed.bnbchain.org) keeps old logs and answers 5000 blocks per query; it is used for event history only. Both are keyless and allow browser requests.

Encrypting needs the network's FHE public key, which the SDK verifies against the `KMSGeneration` contract on Ethereum Sepolia. That is what `keyVerificationRpcUrl` is for.

## After changing the contract

The ABI and the creation bytecode are copied from the Hardhat artifact into `src/lib/generated/agentPurse.ts`:

```bash
(cd ../contracts && npx hardhat build --build-profile production)
npm run sync
```

## Layout

```
src/config.ts            addresses, endpoints, URL overrides
src/lib/                 all chain logic, no React, runs under node
  fhe.ts                 the only file that calls @fhevm/sdk: encrypt, permit, decrypt
  purse.ts               reads (state, events), writes (every AgentPurse call), outcome wording
  token.ts               token reads, the funding steps
  wallet.ts              injected wallet, burner key, simulate-send-wait
  clients.ts abi.ts errors.ts format.ts storage.ts
  generated/agentPurse.ts   ABI + bytecode (generated)
src/ui/                  React: OwnerTab, AgentTab, ObserverTab, shared bits
src/App.tsx              shell: purse bar, tabs, "How it works", footer
scripts/smoke.ts         read-only test of src/lib against the live testnet
scripts/e2e.ts           deploy, fund, set limits, seven payments, veto, release, decrypt as every party; checks each outcome
scripts/sync-artifact.mjs
scripts/ui-check.mjs     optional headless-browser check of the built page (needs playwright-core and a Chromium)
```

## What is kept where

- The burner agent key: `sessionStorage` of the tab, nowhere else. It is gone when the tab closes. It needs a little tBNB for gas.
- Decrypted values and the decryption permit: memory only. A reload asks for the signature again.
- `localStorage`: the last purse address, its deployment block, and the public receipts of payments sent from this browser (addresses and handles, no amounts).

## Notes

- Encryption runs in the browser in WebAssembly, single-threaded unless the host sends cross-origin isolation headers (GitHub Pages does not). One encryption takes a few seconds; the first one also downloads the public key.
- A decryption needs one EIP-712 signature per account and page load. It covers the purse contract for 24 hours.
- The page never asks for a private key and never sends one anywhere.
