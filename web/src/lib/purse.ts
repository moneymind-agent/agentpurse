// Everything the app reads from and writes to an AgentPurse. No React, no DOM.
import { encodeDeployData, parseEventLogs, type Abi, type Address, type Hex, type TransactionReceipt } from 'viem';
import { aclAbi, agentPurseAbi, agentPurseBytecode } from './abi.ts';
import type { Clients } from './clients.ts';
import { PlainError } from './errors.ts';
import { encryptUint64 } from './fhe.ts';
import { readBalanceHandle } from './token.ts';
import { feeFor, send, waitMined, type Signer } from './wallet.ts';

const abi = agentPurseAbi;
const looseAbi = agentPurseAbi as Abi;

export const NO_HOLD = 2n ** 256n - 1n;
export const HOLD_STATES = ['pending', 'released', 'vetoed'] as const;
export type HoldState = (typeof HOLD_STATES)[number];

export type AgentRow = {
  readonly address: Address;
  readonly active: boolean;
  readonly period: number;
  readonly periodStart: number;
  /** Ciphertext handles: the owner and the auditor can decrypt them, the agent cannot. */
  readonly cap: Hex;
  readonly budget: Hex;
  readonly spent: Hex;
  readonly strikes: Hex;
};

export type HoldRow = {
  readonly id: bigint;
  readonly agent: Address;
  readonly payee: Address;
  readonly releaseAt: number;
  readonly state: HoldState;
  readonly amount: Hex;
};

export type PayeeRow = {
  readonly address: Address;
  /** The current answer of `trustedPayee`; false for a payee whose trust was withdrawn. */
  readonly trusted: boolean;
};

export type PurseState = {
  readonly address: Address;
  readonly owner: Address;
  readonly pendingOwner: Address;
  readonly auditor: Address;
  readonly token: Address;
  readonly vetoWindow: number;
  readonly maxStrikes: bigint;
  readonly payeeThreshold: Hex;
  /** Handle of the purse's token balance, read from the token. */
  readonly balance: Hex;
  readonly agents: readonly AgentRow[];
  readonly holds: readonly HoldRow[];
  /** Every payee whose trust was ever set, from the contract's own list (no event history needed). */
  readonly payees: readonly PayeeRow[];
  readonly blockNumber: bigint;
};

/** Reads the whole public state of a purse over the public RPC. Amounts come back as handles. */
export async function readPurse(clients: Clients, purse: Address): Promise<PurseState> {
  const { publicClient } = clients;
  const code = await publicClient.getCode({ address: purse });
  if (!code || code === '0x') throw new PlainError('There is no contract at this address on BNB Smart Chain Testnet.');

  const c = { address: purse, abi } as const;
  const blockNumber = await publicClient.getBlockNumber();
  let head;
  try {
    head = await publicClient.multicall({
      allowFailure: false,
      blockNumber,
      contracts: [
        { ...c, functionName: 'owner' },
        { ...c, functionName: 'pendingOwner' },
        { ...c, functionName: 'auditor' },
        { ...c, functionName: 'token' },
        { ...c, functionName: 'vetoWindow' },
        { ...c, functionName: 'maxStrikes' },
        { ...c, functionName: 'payeeThreshold' },
        { ...c, functionName: 'agentCount' },
        { ...c, functionName: 'holdCount' },
        { ...c, functionName: 'payeeCount' },
      ],
    });
  } catch {
    throw new PlainError('The contract at this address does not answer like an AgentPurse.');
  }
  const [owner, pendingOwner, auditor, token, vetoWindow, maxStrikes, payeeThreshold, agentCount, holdCount, payeeCount] = head;

  const [agentAddresses, payeeAddresses] = await Promise.all([
    publicClient.multicall({
      allowFailure: false,
      blockNumber,
      contracts: range(agentCount).map((i) => ({ ...c, functionName: 'agentAt' as const, args: [i] as const })),
    }),
    publicClient.multicall({
      allowFailure: false,
      blockNumber,
      contracts: range(payeeCount).map((i) => ({ ...c, functionName: 'payeeAt' as const, args: [i] as const })),
    }),
  ]);
  const [agentInfos, holdInfos, payeeTrust, balance] = await Promise.all([
    publicClient.multicall({
      allowFailure: false,
      blockNumber,
      contracts: agentAddresses.map((a) => ({ ...c, functionName: 'agentInfo' as const, args: [a] as const })),
    }),
    publicClient.multicall({
      allowFailure: false,
      blockNumber,
      contracts: range(holdCount).map((i) => ({ ...c, functionName: 'holdInfo' as const, args: [i] as const })),
    }),
    publicClient.multicall({
      allowFailure: false,
      blockNumber,
      contracts: payeeAddresses.map((a) => ({ ...c, functionName: 'trustedPayee' as const, args: [a] as const })),
    }),
    readBalanceHandle(clients, token, purse),
  ]);

  const agents = agentAddresses.map((address, i): AgentRow => {
    const [active, period, periodStart, cap, budget, spent, strikes] = agentInfos[i]!;
    return { address, active, period, periodStart, cap, budget, spent, strikes };
  });
  const holds = holdInfos.map(([agent, payee, releaseAt, state, amount], i): HoldRow => {
    return { id: BigInt(i), agent, payee, releaseAt, state: HOLD_STATES[state] ?? 'pending', amount };
  });
  const payees = payeeAddresses.map((address, i): PayeeRow => ({ address, trusted: payeeTrust[i]! }));
  return { address: purse, owner, pendingOwner, auditor, token, vetoWindow, maxStrikes, payeeThreshold, balance, agents, holds, payees, blockNumber };
}

function range(n: bigint): bigint[] {
  return Array.from({ length: Number(n) }, (_, i) => BigInt(i));
}

// ───────────────────────────── events ─────────────────────────────

export type PurseEvent = {
  readonly name: string;
  readonly blockNumber: bigint;
  readonly logIndex: number;
  readonly transactionHash: Hex;
  /** Seconds; 0 when the block's time could not be fetched. */
  readonly timestamp: number;
  readonly args: Readonly<Record<string, unknown>>;
};

export type PaymentEvent = {
  readonly agent: Address;
  readonly payee: Address;
  readonly holdId: bigint;
  readonly sent: Hex;
  readonly held: Hex;
  readonly blockNumber: bigint;
  readonly transactionHash: Hex;
  readonly timestamp: number;
};

export type EventScan = {
  readonly events: readonly PurseEvent[];
  readonly fromBlock: bigint;
  readonly toBlock: bigint;
  /** False when the start of the purse's history may lie before `fromBlock`, or a block range could not be read. */
  readonly complete: boolean;
  /** Block ranges neither node would answer for. */
  readonly failedRanges: number;
};

/** Without a known deployment block: about one day of BSC testnet blocks. */
const DEFAULT_LOOKBACK = 200_000n;
const MAX_CHUNKS = 600n;

/**
 * Reads every event of the purse from `fromBlock` (its deployment block, when known) to the head,
 * in chunks the node accepts. A range the history node refuses is tried on the main node;
 * a range both refuse is counted and skipped, so one bad answer does not hide the rest.
 */
export async function readEvents(clients: Clients, purse: Address, fromBlock: bigint): Promise<EventScan> {
  const { publicClient, logsClient } = clients;
  const chunk = clients.config.logsChunk;
  // The two nodes can be a few blocks apart; never ask past the lower head.
  const heads = await Promise.all([publicClient.getBlockNumber(), logsClient.getBlockNumber().catch(() => 0n)]);
  const toBlock = heads[1] > 0n && heads[1] < heads[0] ? heads[1] : heads[0];
  let start = fromBlock > 0n ? fromBlock : toBlock > DEFAULT_LOOKBACK ? toBlock - DEFAULT_LOOKBACK : 0n;
  if (start > toBlock) start = toBlock;
  let complete = fromBlock > 0n;
  if (toBlock - start > chunk * MAX_CHUNKS) {
    start = toBlock - chunk * MAX_CHUNKS;
    complete = false;
  }

  const chunks: Array<[bigint, bigint]> = [];
  for (let a = start; a <= toBlock; a += chunk) chunks.push([a, a + chunk - 1n > toBlock ? toBlock : a + chunk - 1n]);

  let failedRanges = 0;
  const raw = (
    await pooled(chunks, 4, async ([a, b]) => {
      const query = { address: purse, fromBlock: a, toBlock: b } as const;
      try {
        return await logsClient.getLogs(query);
      } catch {
        try {
          return await publicClient.getLogs(query);
        } catch {
          failedRanges++;
          return [];
        }
      }
    })
  ).flat();
  const logs = parseEventLogs({ abi, logs: raw });

  const blocks = [...new Set(logs.map((l) => l.blockNumber))].slice(-300);
  const times = new Map<bigint, number>();
  await pooled(blocks, 6, async (blockNumber) => {
    try {
      times.set(blockNumber, Number((await publicClient.getBlock({ blockNumber })).timestamp));
    } catch {
      /* the time stays unknown */
    }
  });

  const events = logs
    .map((l): PurseEvent => ({
      name: l.eventName,
      blockNumber: l.blockNumber,
      logIndex: l.logIndex,
      transactionHash: l.transactionHash,
      timestamp: times.get(l.blockNumber) ?? 0,
      args: (l.args ?? {}) as Record<string, unknown>,
    }))
    .sort((x, y) => (x.blockNumber === y.blockNumber ? x.logIndex - y.logIndex : x.blockNumber < y.blockNumber ? -1 : 1));
  return { events, fromBlock: start, toBlock, complete: complete && failedRanges === 0, failedRanges };
}

async function pooled<T, R>(items: readonly T[], width: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await work(items[i]!);
      }
    }),
  );
  return out;
}

export function paymentsOf(events: readonly PurseEvent[], agent?: Address): PaymentEvent[] {
  return events
    .filter((e) => e.name === 'Payment')
    .map((e) => ({
      agent: e.args.agent as Address,
      payee: e.args.payee as Address,
      holdId: e.args.holdId as bigint,
      sent: e.args.sent as Hex,
      held: e.args.held as Hex,
      blockNumber: e.blockNumber,
      transactionHash: e.transactionHash,
      timestamp: e.timestamp,
    }))
    .filter((p) => !agent || p.agent.toLowerCase() === agent.toLowerCase());
}

/**
 * One list of payments from three sources: the event scan, payments this browser sent itself
 * (kept from their receipts), and the holds in contract state. A hold known only from state has
 * no `sent` handle: that lives in the event alone.
 */
export function mergePayments(
  scanned: readonly PaymentEvent[],
  remembered: readonly PaymentEvent[],
  holds: readonly HoldRow[],
  agent?: Address,
): Array<PaymentEvent & { readonly sentKnown: boolean }> {
  const mine = (a: Address) => !agent || a.toLowerCase() === agent.toLowerCase();
  const byKey = new Map<string, PaymentEvent & { sentKnown: boolean }>();
  for (const p of [...remembered, ...scanned]) {
    if (mine(p.agent)) byKey.set(`${p.transactionHash}:${p.held}`, { ...p, sentKnown: true });
  }
  const seenHolds = new Set([...byKey.values()].filter((p) => p.holdId !== NO_HOLD).map((p) => p.holdId));
  const out = [...byKey.values()];
  for (const h of holds) {
    if (!mine(h.agent) || seenHolds.has(h.id)) continue;
    out.push({
      agent: h.agent,
      payee: h.payee,
      holdId: h.id,
      sent: `0x${'00'.repeat(32)}`,
      held: h.amount,
      blockNumber: 0n,
      transactionHash: `0x${'00'.repeat(32)}`,
      timestamp: 0,
      sentKnown: false,
    });
  }
  return out.sort((x, y) => {
    if (x.blockNumber === 0n || y.blockNumber === 0n) return x.blockNumber === y.blockNumber ? Number(y.holdId - x.holdId) : x.blockNumber === 0n ? 1 : -1;
    return x.blockNumber === y.blockNumber ? 0 : x.blockNumber > y.blockNumber ? -1 : 1;
  });
}

/** The payees that are trusted now, from the list the contract keeps. */
export function trustedPayeesOf(state: Pick<PurseState, 'payees'>): Address[] {
  return state.payees.filter((p) => p.trusted).map((p) => p.address);
}

export function isTrustedPayee(clients: Clients, purse: Address, payee: Address): Promise<boolean> {
  return clients.publicClient.readContract({ address: purse, abi, functionName: 'trustedPayee', args: [payee] });
}

/** What an agent can say about one of its payments after decrypting `sent` and `held`. */
export type Outcome = { readonly kind: 'paid' | 'held' | 'part' | 'nothing'; readonly text: string };

export function describeOutcome(
  sent: bigint,
  held: bigint,
  hold: Pick<HoldRow, 'releaseAt' | 'state'> | undefined,
  fmt: { amount: (v: bigint) => string; time: (seconds: number) => string },
): Outcome {
  const holdText = () => {
    if (!hold) return 'held for review';
    if (hold.state === 'released') return 'held for review, then released to the payee';
    if (hold.state === 'vetoed') return 'held for review, then vetoed by the owner';
    return `held for review until ${fmt.time(hold.releaseAt)}`;
  };
  if (sent > 0n && held === 0n) return { kind: 'paid', text: `Paid: ${fmt.amount(sent)} left the purse at once.` };
  if (sent === 0n && held > 0n) return { kind: 'held', text: `${fmt.amount(held)} ${holdText()}.` };
  if (sent > 0n && held > 0n) return { kind: 'part', text: `${fmt.amount(sent)} paid at once, ${fmt.amount(held)} ${holdText()}.` };
  return { kind: 'nothing', text: 'Nothing moved. The agent cannot tell why: a limit, a lock or an empty purse all look the same.' };
}

// ───────────────────────────── writes ─────────────────────────────

export type Deployed = { readonly address: Address; readonly blockNumber: bigint; readonly transactionHash: Hex };

/** Deploys a new AgentPurse from the signer's account. The signer becomes its owner. */
export async function deployPurse(
  clients: Clients,
  signer: Signer,
  parameters: { token: Address; vetoWindowSeconds: number; maxStrikes: bigint },
): Promise<Deployed> {
  if (signer.kind === 'injected' && (await signer.wallet.getChainId()) !== clients.config.chainId) {
    throw new PlainError(`The wallet is on another network. Switch it to ${clients.config.chainName} (chain id ${clients.config.chainId}).`);
  }
  const data = encodeDeployData({
    abi,
    bytecode: agentPurseBytecode,
    args: [parameters.token, parameters.vetoWindowSeconds, parameters.maxStrikes],
  });
  const fee = await feeFor(clients, signer);
  const hash = await signer.wallet.sendTransaction({ ...fee, account: signer.wallet.account, chain: clients.chain, data });
  const receipt = await waitMined(clients, hash);
  if (!receipt.contractAddress) throw new PlainError('The deployment was mined but created no contract.');
  return { address: receipt.contractAddress, blockNumber: receipt.blockNumber, transactionHash: hash };
}

type Step = (step: 'encrypt' | 'send') => void;
const noStep: Step = () => undefined;

function call(purse: Address, functionName: string, args: readonly unknown[]) {
  return { address: purse, abi: looseAbi, functionName, args };
}

/** Adds an agent or replaces its limits. Cap and budget are encrypted separately, each with its own proof. */
export async function setAgent(
  clients: Clients,
  owner: Signer,
  purse: Address,
  p: { agent: Address; cap: bigint; budget: bigint; periodSeconds: number },
  onStep: Step = noStep,
): Promise<TransactionReceipt> {
  onStep('encrypt');
  const [cap, budget] = await Promise.all([
    encryptUint64(clients, { value: p.cap, contractAddress: purse, userAddress: owner.address }),
    encryptUint64(clients, { value: p.budget, contractAddress: purse, userAddress: owner.address }),
  ]);
  onStep('send');
  return send(clients, owner, call(purse, 'setAgent', [p.agent, cap.handle, cap.inputProof, budget.handle, budget.inputProof, p.periodSeconds]));
}

export async function setPayeeThreshold(clients: Clients, owner: Signer, purse: Address, threshold: bigint, onStep: Step = noStep) {
  onStep('encrypt');
  const enc = await encryptUint64(clients, { value: threshold, contractAddress: purse, userAddress: owner.address });
  onStep('send');
  return send(clients, owner, call(purse, 'setPayeeThreshold', [enc.handle, enc.inputProof]));
}

export async function withdraw(clients: Clients, owner: Signer, purse: Address, to: Address, amount: bigint, onStep: Step = noStep) {
  onStep('encrypt');
  const enc = await encryptUint64(clients, { value: amount, contractAddress: purse, userAddress: owner.address });
  onStep('send');
  return send(clients, owner, call(purse, 'withdraw', [to, enc.handle, enc.inputProof]));
}

export const revokeAgent = (c: Clients, s: Signer, purse: Address, agent: Address) => send(c, s, call(purse, 'revokeAgent', [agent]));
export const clearStrikes = (c: Clients, s: Signer, purse: Address, agent: Address) => send(c, s, call(purse, 'clearStrikes', [agent]));
export const setTrustedPayee = (c: Clients, s: Signer, purse: Address, payee: Address, trusted: boolean) =>
  send(c, s, call(purse, 'setTrustedPayee', [payee, trusted]));
export const setAuditor = (c: Clients, s: Signer, purse: Address, auditor: Address) => send(c, s, call(purse, 'setAuditor', [auditor]));
export const setVetoWindow = (c: Clients, s: Signer, purse: Address, seconds: number) => send(c, s, call(purse, 'setVetoWindow', [seconds]));
export const setMaxStrikes = (c: Clients, s: Signer, purse: Address, n: bigint) => send(c, s, call(purse, 'setMaxStrikes', [n]));
export const vetoHold = (c: Clients, s: Signer, purse: Address, holdId: bigint) => send(c, s, call(purse, 'veto', [holdId]));
export const releaseHold = (c: Clients, s: Signer, purse: Address, holdId: bigint) => send(c, s, call(purse, 'release', [holdId]));

/**
 * Makes the purse's current balance readable by the owner and returns its handle.
 * The balance gets a new handle with every transfer, so this costs a transaction whenever
 * the balance has moved; when the owner is already allowed on the current handle, none is sent.
 */
export async function shareBalance(clients: Clients, owner: Signer, purse: Address, token: Address): Promise<Hex> {
  const before = await readBalanceHandle(clients, token, purse);
  if (BigInt(before) === 0n) return before;
  if (await isAllowed(clients, before, owner.address)) return before;
  await send(clients, owner, call(purse, 'shareBalance', []));
  return readBalanceHandle(clients, token, purse);
}

export function isAllowed(clients: Clients, handle: Hex, account: Address): Promise<boolean> {
  return clients.publicClient.readContract({ address: clients.config.fhevm.acl, abi: aclAbi, functionName: 'persistAllowed', args: [handle, account] });
}

export type PayResult = { readonly receipt: TransactionReceipt; readonly payment: PaymentEvent | undefined };

/** The agent pays: the amount is encrypted for (purse, agent), then `pay` is called. It does not revert on a broken limit. */
export async function pay(clients: Clients, agent: Signer, purse: Address, payee: Address, amount: bigint, onStep: Step = noStep): Promise<PayResult> {
  onStep('encrypt');
  const enc = await encryptUint64(clients, { value: amount, contractAddress: purse, userAddress: agent.address });
  onStep('send');
  const receipt = await send(clients, agent, call(purse, 'pay', [payee, enc.handle, enc.inputProof]));
  const [log] = parseEventLogs({ abi, logs: receipt.logs, eventName: 'Payment' });
  const payment: PaymentEvent | undefined = log && {
    agent: log.args.agent,
    payee: log.args.payee,
    holdId: log.args.holdId,
    sent: log.args.sent,
    held: log.args.held,
    blockNumber: receipt.blockNumber,
    transactionHash: receipt.transactionHash,
    timestamp: Math.floor(Date.now() / 1000),
  };
  return { receipt, payment };
}
