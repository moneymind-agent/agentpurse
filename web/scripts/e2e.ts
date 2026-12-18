// The whole AgentPurse story on BSC testnet, with real transactions, through the same src/lib the page uses.
//
//   BSC_TESTNET_PRIVATE_KEY=0x… node scripts/e2e.ts          run everything (needs about 0.003 tBNB on that key)
//   BSC_TESTNET_PRIVATE_KEY=0x… node scripts/e2e.ts --dry    preflight only: no transaction is sent
//   node scripts/e2e.ts --dry                                the same with a throwaway key
//
// The key is the owner. The agent and the two payees are keys derived from it (testnet only, never printed),
// so a rerun uses the same accounts. Every run deploys a fresh purse. Exit code 0: every check passed;
// 1: a check failed; 2: the owner has no gas.
//
// Policy set by the owner: cap 100 per payment, budget 250 per day, payee threshold 20, three strikes.
// What the agent then does, and what must come out:
//   1  pays  50 to the trusted payee    -> 50 sent at once
//   2  pays 150 to the trusted payee    -> nothing moves (over the cap), strike 1
//   3  pays  10 to an unknown payee     -> 10 sent at once (at or below the threshold)
//   4  pays  60 to the unknown payee    -> 60 held
//   5  pays  80 to the unknown payee    -> 80 held (spent is now 200)
//   6  pays 100 to the trusted payee    -> nothing moves (200 + 100 is over the budget), strike 2
//   owner vetoes hold 5 (spent back to 120), releases hold 4 early
//   7  pays 100 to the trusted payee    -> 100 sent: the veto gave the budget back
// Purse: 1000 funded, 780 left. Unknown payee: 70. Trusted payee: 150. Spent 220, strikes 2.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { concat, encodeDeployData, formatEther, keccak256, toHex, type Address, type Hex, type TransactionReceipt } from 'viem';
import { resolveConfig } from '../src/config.ts';
import { agentPurseAbi, agentPurseBytecode } from '../src/lib/abi.ts';
import { createClients } from '../src/lib/clients.ts';
import { explain } from '../src/lib/errors.ts';
import { DecryptSession, encryptUint64, getFhevm } from '../src/lib/fhe.ts';
import { formatAmount } from '../src/lib/format.ts';
import * as purseLib from '../src/lib/purse.ts';
import { fundPurse, readBalanceHandle, readToken } from '../src/lib/token.ts';
import { burnerSigner, feeFor, newBurnerKey, waitMined } from '../src/lib/wallet.ts';

const args = process.argv.slice(2);
const dry = args.includes('--dry');
const config = resolveConfig(args.find((a) => a.startsWith('?')) ?? '');
const clients = createClients(config);
const { publicClient } = clients;

const envKey = process.env.BSC_TESTNET_PRIVATE_KEY?.trim();
if (!envKey && !dry) {
  console.log('Set BSC_TESTNET_PRIVATE_KEY (bash ../tools/withkey.sh node scripts/e2e.ts), or pass --dry.');
  process.exit(2);
}
if (envKey && !/^(0x)?[0-9a-fA-F]{64}$/.test(envKey)) {
  console.log('BSC_TESTNET_PRIVATE_KEY is not a 32-byte hex key.');
  process.exit(2);
}
const ownerKey: Hex = envKey ? (envKey.startsWith('0x') ? (envKey as Hex) : `0x${envKey}`) : newBurnerKey();
const derived = (label: string): Hex => keccak256(concat([ownerKey, toHex(`agentpurse-e2e:${label}`)]));

const owner = burnerSigner(clients, ownerKey);
const agent = burnerSigner(clients, derived('agent'));
const trusted = burnerSigner(clients, derived('trusted-payee'));
const unknown = burnerSigner(clients, derived('unknown-payee'));
const stranger = burnerSigner(clients, derived('stranger'));

const D = config.decimals;
const units = (whole: number): bigint => BigInt(whole) * 10n ** BigInt(D);
const show = (v: bigint): string => `${formatAmount(v, D)} ${config.symbol}`;
const POLICY = { cap: units(100), budget: units(250), threshold: units(20), periodSeconds: 86_400, vetoWindowSeconds: 3600, maxStrikes: 3n };
const FUNDING = units(1000);
/** Gas the whole run may use, generously: the owner's side and the agent's seven payments. */
const OWNER_GAS = 12_000_000n;
const AGENT_GAS = 10_000_000n;

let failures = 0;
let checks = 0;
const started = Date.now();
const stamp = (): string => `${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s`;
const say = (line: string): void => console.log(`[${stamp()}] ${line}`);

function check(what: string, got: unknown, want: unknown): void {
  checks++;
  const same = typeof got === 'string' && typeof want === 'string' ? got.toLowerCase() === want.toLowerCase() : got === want;
  if (same) {
    console.log(`[${stamp()}]   ok   ${what}: ${fmt(got)}`);
  } else {
    failures++;
    console.log(`[${stamp()}]   FAIL ${what}: got ${fmt(got)}, expected ${fmt(want)}`);
  }
}
function fmt(v: unknown): string {
  return typeof v === 'bigint' ? v.toString() : String(v);
}

/** Waits until the node has moved past the block of a receipt, so the next read and simulation see its effects. */
async function settle(receipt: TransactionReceipt): Promise<TransactionReceipt> {
  for (let i = 0; i < 40; i++) {
    if ((await publicClient.getBlockNumber()) > receipt.blockNumber) return receipt;
    await sleep(500);
  }
  return receipt;
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let gasUsed = 0n;
async function tx(what: string, run: () => Promise<TransactionReceipt>): Promise<TransactionReceipt> {
  const receipt = await settle(await run());
  gasUsed += receipt.gasUsed;
  say(`${what}: ${receipt.transactionHash} (gas ${receipt.gasUsed})`);
  return receipt;
}

/**
 * Decrypts with patience: the coprocessor computes a new ciphertext some seconds after its transaction,
 * and until then the relayer has nothing to hand out.
 */
async function decrypt(session: DecryptSession, contract: Address, handles: readonly Hex[], what: string): Promise<Map<Hex, bigint>> {
  let last: unknown;
  for (let attempt = 1; attempt <= 8; attempt++) {
    try {
      return await session.decryptUint64(contract, handles);
    } catch (error) {
      last = error;
      say(`decrypting ${what}: attempt ${attempt} of 8 refused (${explain(error)})`);
      await sleep(15_000);
    }
  }
  throw last;
}

/** True when the reader is refused; used for what must stay hidden. One attempt after the ciphertext is known to exist. */
async function refused(session: DecryptSession, contract: Address, handle: Hex): Promise<boolean> {
  try {
    await session.decryptUint64(contract, [handle]);
    return false;
  } catch {
    return true;
  }
}

// ───────────────────────────── preflight ─────────────────────────────

say(`chain ${await publicClient.getChainId()} over ${new URL(config.rpcUrl).host}${dry ? ' (dry run: no transaction is sent)' : ''}`);
say(`owner ${owner.address}${envKey ? '' : ' (throwaway key)'}`);
say(`agent ${agent.address}, trusted payee ${trusted.address}, unknown payee ${unknown.address}`);

const gasPrice = (await feeFor(clients, owner)).gasPrice ?? config.minGasPrice;
const ownerBalance = await publicClient.getBalance({ address: owner.address });
const need = gasPrice * (OWNER_GAS + AGENT_GAS);
say(`owner holds ${formatEther(ownerBalance)} tBNB; gas price ${gasPrice} wei; the run is budgeted at ${formatEther(need)} tBNB`);

const token = await readToken(clients, config.token);
check('token is the configured wrapper', token.underlying, config.underlying);

const deployData = encodeDeployData({ abi: agentPurseAbi, bytecode: agentPurseBytecode, args: [token.address, POLICY.vetoWindowSeconds, POLICY.maxStrikes] });
const deployGas = await publicClient.estimateGas({ account: owner.address, data: deployData });
say(`deployment simulates: estimated gas ${deployGas}`);

const fhevm = await getFhevm(clients);
say(`FHEVM SDK ready: protocol ${fhevm.protocolVersion.version}`);

if (dry) {
  const enc = await encryptUint64(clients, { value: POLICY.cap, contractAddress: token.address, userAddress: owner.address });
  check('relayer encrypts for the owner (proof bytes > 0)', (enc.inputProof.length - 2) / 2 > 0, true);
  say(ownerBalance >= need ? 'the owner has enough gas: run again without --dry' : `the owner lacks gas: send at least ${formatEther(need)} tBNB to ${owner.address}`);
  process.exit(failures === 0 ? 0 : 1);
}
if (ownerBalance < need / 4n) {
  say(`not enough gas to start: send at least ${formatEther(need)} tBNB to ${owner.address}`);
  process.exit(2);
}
if (ownerBalance < need) say('less gas than budgeted; starting anyway, the budget is generous');

// ───────────────────────────── owner: deploy, fund, policy ─────────────────────────────

const deployed = await purseLib.deployPurse(clients, owner, { token: token.address, vetoWindowSeconds: POLICY.vetoWindowSeconds, maxStrikes: POLICY.maxStrikes });
const purse = deployed.address;
say(`purse deployed at ${purse} in block ${deployed.blockNumber}: ${deployed.transactionHash}`);
await settle(await publicClient.getTransactionReceipt({ hash: deployed.transactionHash }));

await fundPurse(clients, owner, { token, purse, amount: FUNDING }, (step) => say(`funding: ${step}`));
say(`purse funded with ${show(FUNDING)}`);

await tx('setAgent (cap 100, budget 250 a day, both encrypted)', () =>
  purseLib.setAgent(clients, owner, purse, { agent: agent.address, cap: POLICY.cap, budget: POLICY.budget, periodSeconds: POLICY.periodSeconds }),
);
await tx('setPayeeThreshold (20, encrypted)', () => purseLib.setPayeeThreshold(clients, owner, purse, POLICY.threshold));
await tx('setTrustedPayee', () => purseLib.setTrustedPayee(clients, owner, purse, trusted.address, true));
// A payee that was trusted once and is not any more must be listed as untrusted.
await tx('setTrustedPayee (stranger, on)', () => purseLib.setTrustedPayee(clients, owner, purse, stranger.address, true));
await tx('setTrustedPayee (stranger, off)', () => purseLib.setTrustedPayee(clients, owner, purse, stranger.address, false));

const gasForAgent = gasPrice * AGENT_GAS;
const gasHash = await owner.wallet.sendTransaction({ gasPrice, account: owner.wallet.account, chain: clients.chain, to: agent.address, value: gasForAgent });
await settle(await waitMined(clients, gasHash));
say(`agent given ${formatEther(gasForAgent)} tBNB for gas: ${gasHash}`);

let state = await purseLib.readPurse(clients, purse);
check('owner', state.owner, owner.address);
check('agents listed', state.agents.length, 1);
check('payees listed from payeeCount/payeeAt', state.payees.length, 2);
check('trusted payees now', purseLib.trustedPayeesOf(state).join(','), trusted.address);

// ───────────────────────────── agent: payments ─────────────────────────────

type Paid = { readonly label: string; readonly payment: purseLib.PaymentEvent; readonly sent: bigint; readonly held: bigint };
const paid: Paid[] = [];

async function agentPays(label: string, payee: Address, whole: number, sent: number, held: number): Promise<purseLib.PaymentEvent> {
  const result = await purseLib.pay(clients, agent, purse, payee, units(whole));
  await settle(result.receipt);
  gasUsed += result.receipt.gasUsed;
  if (!result.payment) throw new Error(`payment ${label} was mined without a Payment event`);
  say(`payment ${label}: ${whole} to ${payee === trusted.address ? 'the trusted payee' : 'the unknown payee'}: ${result.receipt.transactionHash} (gas ${result.receipt.gasUsed})`);
  paid.push({ label, payment: result.payment, sent: units(sent), held: units(held) });
  return result.payment;
}

const p1 = await agentPays('1', trusted.address, 50, 50, 0);
check('payment 1 opens no hold (trusted payee)', p1.holdId, purseLib.NO_HOLD);
await agentPays('2', trusted.address, 150, 0, 0);
const p3 = await agentPays('3', unknown.address, 10, 10, 0);
const p4 = await agentPays('4', unknown.address, 60, 0, 60);
const p5 = await agentPays('5', unknown.address, 80, 0, 80);
await agentPays('6', trusted.address, 100, 0, 0);
check('every payment to an unknown payee opens a hold', [p3.holdId, p4.holdId, p5.holdId].join(','), '0,1,2');

// A stranger cannot release a hold before its window has passed; the owner can.
let strangerRefusal = '';
try {
  await publicClient.simulateContract({ address: purse, abi: agentPurseAbi, functionName: 'release', args: [p4.holdId], account: stranger.address });
} catch (error) {
  strangerRefusal = explain(error);
}
check('a stranger releasing hold 1 early is refused', strangerRefusal.includes('veto window'), true);

await tx('owner vetoes hold 2 (the 80)', () => purseLib.vetoHold(clients, owner, purse, p5.holdId));
await tx('owner releases hold 1 (the 60) early', () => purseLib.releaseHold(clients, owner, purse, p4.holdId));
await agentPays('7', trusted.address, 100, 100, 0);

// ───────────────────────────── what each party can read ─────────────────────────────

state = await purseLib.readPurse(clients, purse);
check('hold states', state.holds.map((h) => h.state).join(','), 'pending,released,vetoed');
const row = state.agents[0]!;

const agentSession = new DecryptSession(clients, agent.address, agent.typedData);
const outcomes = await decrypt(agentSession, purse, paid.flatMap((p) => [p.payment.sent, p.payment.held]), "the agent's own payments");
for (const p of paid) {
  check(`agent reads payment ${p.label}: sent`, outcomes.get(p.payment.sent), p.sent);
  check(`agent reads payment ${p.label}: held`, outcomes.get(p.payment.held), p.held);
}
check('agent cannot read its cap', await refused(agentSession, purse, row.cap), true);
check('agent cannot read its budget', await refused(agentSession, purse, row.budget), true);
check('agent cannot read its strikes', await refused(agentSession, purse, row.strikes), true);
check('agent cannot read the payee threshold', await refused(agentSession, purse, state.payeeThreshold), true);

const ownerSession = new DecryptSession(clients, owner.address, owner.typedData);
const policy = await decrypt(ownerSession, purse, [row.cap, row.budget, row.spent, row.strikes, state.payeeThreshold], 'the policy as the owner');
check('owner reads cap', policy.get(row.cap), POLICY.cap);
check('owner reads budget', policy.get(row.budget), POLICY.budget);
check('owner reads threshold', policy.get(state.payeeThreshold), POLICY.threshold);
check('owner reads spent (50 + 10 + 60 + 100; the vetoed 80 came back)', policy.get(row.spent), units(220));
check('owner reads strikes', policy.get(row.strikes), 2n);

const balanceHandle = await purseLib.shareBalance(clients, owner, purse, token.address);
let purseBalance: bigint | undefined;
try {
  purseBalance = (await decrypt(ownerSession, purse, [balanceHandle], "the purse's balance as the owner")).get(balanceHandle);
} catch {
  // The balance handle is the token's ciphertext: if the purse is not accepted as its contract, the token is.
  say('retrying the balance with the token as the contract');
  purseBalance = (await decrypt(ownerSession, token.address, [balanceHandle], "the purse's balance (token as contract)")).get(balanceHandle);
}
check('owner reads the purse balance (1000 - 50 - 10 - 60 - 100)', purseBalance, units(780));

const strangerSession = new DecryptSession(clients, stranger.address, stranger.typedData);
check('a stranger cannot read a payment', await refused(strangerSession, purse, p1.sent), true);
check('a stranger cannot read the cap', await refused(strangerSession, purse, row.cap), true);

for (const [name, payee, want] of [['unknown', unknown, 70], ['trusted', trusted, 150]] as const) {
  const handle = await readBalanceHandle(clients, token.address, payee.address);
  const session = new DecryptSession(clients, payee.address, payee.typedData);
  check(`the ${name} payee reads its own balance`, (await decrypt(session, token.address, [handle], `the ${name} payee's balance`)).get(handle), units(want));
}

// ───────────────────────────── what the chain shows ─────────────────────────────

const scan = await purseLib.readEvents(clients, purse, deployed.blockNumber);
check('event history is complete from the deployment block', scan.complete, true);
check('Payment events', purseLib.paymentsOf(scan.events).length, 7);
check('payments in the merged list', purseLib.mergePayments(purseLib.paymentsOf(scan.events), [], state.holds).length, 7);

// ───────────────────────────── result ─────────────────────────────

const agentLeft = await publicClient.getBalance({ address: agent.address });
const ownerLeft = await publicClient.getBalance({ address: owner.address });
const result = {
  when: new Date().toISOString(),
  chainId: config.chainId,
  purse,
  deployBlock: deployed.blockNumber.toString(),
  deployTransaction: deployed.transactionHash,
  owner: owner.address,
  agent: agent.address,
  trustedPayee: trusted.address,
  unknownPayee: unknown.address,
  payments: paid.map((p) => ({ label: p.label, transaction: p.payment.transactionHash, holdId: p.payment.holdId === purseLib.NO_HOLD ? null : p.payment.holdId.toString() })),
  gasUsed: gasUsed.toString(),
  checks,
  failures,
};
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'scratch', 'e2e-result.json');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);

say(`gas used in counted transactions: ${gasUsed}; owner has ${formatEther(ownerLeft)} tBNB left, agent ${formatEther(agentLeft)}`);
say(`result written to ${out}`);
say(`for src/config.ts: purse: '${purse}', purseFromBlock: ${deployed.blockNumber}n`);
say(`page: ?purse=${purse}&from=${deployed.blockNumber}   explorer: ${config.explorerUrl}/address/${purse}`);
say(failures === 0 ? `e2e: all ${checks} checks passed` : `e2e: ${failures} of ${checks} checks failed`);
process.exit(failures === 0 ? 0 : 1);
