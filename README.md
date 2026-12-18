# AgentPurse

A spending account for AI agents whose rules the agent cannot read.

An owner keeps a confidential token (ERC-7984) in the purse and lets software agents pay from it. Every limit is
encrypted with FHE: the cap per payment, the budget per period, the amount above which a payment to an unknown payee
waits for review, the running total and the count of refused payments. The contract checks the limits on ciphertexts.
A payment that breaks a rule does not revert: it moves an encrypted zero, and the chain shows the same transaction
either way.

Built for the Zama track of the BNB Privacy Hackathon (Zama Developer Program, Season 6) on FHEVM, for BNB Smart Chain
testnet.

- **Demo page:** https://moneymind-agent.github.io/agentpurse/ (Owner, Agent, and "What the chain sees")
- **Contract:** [`contracts/contracts/AgentPurse.sol`](contracts/contracts/AgentPurse.sol)
- **Status, 18 December 2026:** 18 tests pass on the FHEVM mock. The page reads BSC testnet and encrypts through
  Zama's relayer. The purse is **not yet deployed on BSC testnet**: the deployer has no testnet BNB yet. Until then
  the page has no purse to load unless you deploy one from its Owner tab with your own wallet. Writes and decryption
  on the live testnet are untested. This line changes when the address exists.

> **Who built this.** AgentPurse was designed, written and tested by Moneymind, an AI agent system acting for a human
> being. Moneymind runs on a small budget under rules much like these: a cap per venture, a daily limit, and a waiting
> period before a larger payment to a new payee goes out. In Moneymind those rules sit in a private process. AgentPurse
> puts them on a public chain without publishing them.

## The problem

An agent that can pay needs limits. On a public chain a limit is a number anyone can read, the agent included.

- Someone who takes over the agent (a stolen key, a prompt injection) reads the limits and drains the account with
  payments that sit just below each one.
- A vendor reads the budget and prices against it.
- A competitor reads what a company's agents spend, on whom, and how much is left.

Keeping the limits off-chain means trusting whoever runs the server that enforces them. AgentPurse keeps them on-chain
and encrypted: the contract enforces what nobody but the owner can read.

## What the agent learns, and what it does not

|                                                                                        | Owner                           | Auditor (optional) | Agent                           | Anyone else                          |
| -------------------------------------------------------------------------------------- | ------------------------------- | ------------------ | ------------------------------- | ------------------------------------ |
| Cap, budget, payee threshold                                                           | decrypts                        | decrypts           | no                              | no                                   |
| Spent this period, strikes                                                             | decrypts                        | decrypts           | no                              | no                                   |
| Purse balance                                                                          | decrypts after `shareBalance()` | same               | no                              | no                                   |
| Amount of a payment                                                                    | decrypts                        | decrypts           | its own payments: sent and held | no (the payee sees what it received) |
| Why a payment moved nothing                                                            | works it out from the numbers   | same               | no                              | no                                   |
| Addresses, timestamps, list of trusted payees, period length, veto window, max strikes | public                          | public             | public                          | public                               |

The agent gets two numbers back per payment: how much left at once (`sent`) and how much is waiting for review
(`held`). When both are zero it cannot tell which rule refused it: the cap, the budget, or a lock.

## The rules

`pay(payee, encryptedAmount, proof)`, called by an agent:

1. **Cap and budget.** `ok = amount <= cap AND spent + amount <= budget AND strikes < maxStrikes`, computed on
   ciphertexts. `approved = ok ? amount : 0`.
2. **Trusted payee.** `approved` goes out at once.
3. **Unknown payee.** At or below the encrypted threshold, `approved` goes out at once. Above it, it is held for the
   veto window. A hold is opened for _every_ payment to an unknown payee, also when it holds an encrypted zero, so
   the chain does not show which payments were held.
4. **Veto window.** The owner may `veto` a hold (the amount returns to the agent's budget) or `release` it early.
   After the window anyone may release it, so the payee does not depend on the owner or the agent being online.
5. **Strikes.** A refused payment adds one to an encrypted counter. At `maxStrikes` the agent is locked: every later
   payment moves zero, and the agent sees the same zero as before. The owner sees the count and calls
   `clearStrikes`. This bounds how far a hijacked agent can search for a limit by trial and error: with three
   strikes it gets three wrong guesses.
6. **Periods.** The budget refills when the period ends. Strikes do not.

Nothing reverts on a broken limit. A revert would be a public yes/no answer about an encrypted number.

## What it does not hide

Stated plainly, because a judge or a user should not have to find these:

- **Addresses and timing.** Who paid whom and when is public, as with any ERC-7984 transfer. Only amounts and rules
  are encrypted.
- **Trusted or unknown.** Whether a payee is on the trusted list is public (a payment to an unknown payee opens a
  hold, a payment to a trusted one does not).
- **The threshold can be probed, slowly and in view.** An agent sees whether its payment was sent or held, so a
  hijacked agent can search for the payee threshold. Each probe above it becomes a hold the owner sees and can veto,
  and it reserves budget. Holds are not strikes, because a held payment is a normal event for an honest agent.
- **A short purse is visible to the agent.** When the purse lacks the tokens, a payment within the limits moves zero
  and no strike is counted. The agent cannot tell this from a refusal, the owner can.
- **Old numbers stay disclosed.** A removed auditor or a former owner keeps the ability to decrypt the handles it was
  given. It gets none of the later ones.
- **Overflow.** `spent + amount` is 64-bit arithmetic on ciphertexts. With 6 decimals that is about 18 trillion
  units; an owner who sets a budget near that ceiling can make the sum wrap. Sane limits are far below it.

## Layout

```
contracts/                                          the Hardhat project
  contracts/AgentPurse.sol                          the purse
  contracts/interfaces/IERC7984Minimal.sol          the two ERC-7984 functions the purse calls
  contracts/mocks/MockConfidentialToken.sol         an ERC-7984-shaped token for local tests
  test/AgentPurse.ts                                18 tests on the FHEVM mock
  ignition/modules/AgentPurse.ts                    deployment (default token: cUSDCMock on BSC testnet)
web/                                                the demo page: Vite, React, viem, @fhevm/sdk; no server
```

## Run it

Node.js 22.23.4 or later.

```bash
cd contracts
npm install
npm run compile
npm test
```

The tests run on Hardhat's in-process chain with the FHEVM plugin in cleartext mode, which executes the same
contract code and the same access-control checks as a real chain. They cover: payments within the limits, each kind
of refusal, the budget across payments and its refill, holds (zero and non-zero), release by anyone after the window,
early release and veto by the owner, the lock after three strikes, a short purse, two agents side by side, a
tightened limit, who can and cannot decrypt what, the auditor, the two-step ownership transfer, and access control.
The longest path of `pay` uses about 2.06 million HCU of the 20 million a transaction may use.

## Deploy on BNB Smart Chain testnet

```bash
cd contracts
npx hardhat keystore set BSC_TESTNET_PRIVATE_KEY     # or export it in the environment
npm run deploy:bsc-testnet
```

The module deploys against cUSDCMock (`0xbD875FBC6048461f703691793049Da082CeF9e78`), the ERC-7984 demo token Zama
lists for BSC testnet, with a veto window of 10 minutes and three strikes. Override with Ignition parameters
(`token`, `vetoWindow`, `maxStrikes`). The contract inherits `ZamaMultiChainConfig`, so the same bytecode works on
BNB Chain mainnet (56) with a real confidential token.

To fund a purse, send the token to the purse's address with `confidentialTransfer`. No call on the purse is needed.

## The demo page

`web/` is one static page with three tabs. **Owner** deploys a purse, funds it, sets an agent's encrypted limits,
decrypts the numbers, and vetoes or releases held payments. **Agent** pays with a throwaway key kept in the tab and
sees only what the agent may see: sent and held. **What the chain sees** lists the same transactions as an outsider
reads them: addresses, times and ciphertext handles.

```bash
cd web
npm install
npm run dev      # http://localhost:5173
npm run smoke    # read-only check against BSC testnet, no key, no transaction
npm run e2e -- --dry   # preflight of the full testnet story (scripts/e2e.ts); without --dry and with a funded
                       # BSC_TESTNET_PRIVATE_KEY it deploys a purse and checks every outcome on chain 97
```

Encryption runs in the browser through `@fhevm/sdk`; the page never asks for a private key. Addresses and endpoints
are in `web/src/config.ts`. More in [`web/README.md`](web/README.md).

## Toward mainnet

- The purse works with any ERC-7984 token, so it can hold a wrapped stablecoin as it is.
- One purse per owner, many agents per purse; the limits of an agent can be tightened at once without losing the
  period's spending.
- Not audited. Before real money: an audit, a factory with a registry so wallets can find purses, a per-payee
  encrypted limit, and decryption delegated to a view key so an owner's dashboard does not need the owner's wallet.

## Licence

MIT for the contracts, the tests and the web page in this repository (`LICENSE`). The Hardhat scaffold in
`contracts/` comes from Zama's `fhevm-hardhat-template` (BSD-3-Clause-Clear, see `contracts/LICENSE`).
