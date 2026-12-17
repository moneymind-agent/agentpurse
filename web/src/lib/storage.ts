// Small browser-storage helpers. Every function is a no-op where storage does not exist (node, private mode).
import type { Address, Hex } from 'viem';
import type { PaymentEvent } from './purse.ts';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function store(kind: 'local' | 'session'): Store | undefined {
  try {
    const g = globalThis as { localStorage?: Store; sessionStorage?: Store };
    return kind === 'local' ? g.localStorage : g.sessionStorage;
  } catch {
    return undefined;
  }
}

function read<T>(kind: 'local' | 'session', key: string): T | undefined {
  try {
    const raw = store(kind)?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch {
    return undefined;
  }
}

function write(kind: 'local' | 'session', key: string, value: unknown): void {
  try {
    store(kind)?.setItem(key, JSON.stringify(value));
  } catch {
    /* storage is full or refused: the app works without it */
  }
}

const BURNER = 'agentpurse.burner';
const LAST = 'agentpurse.last';

/** The burner key lives in sessionStorage only: it is gone when the tab closes. */
export function loadBurnerKey(): Hex | undefined {
  const k = read<string>('session', BURNER);
  return k && /^0x[0-9a-f]{64}$/i.test(k) ? (k as Hex) : undefined;
}
export function saveBurnerKey(key: Hex): void {
  write('session', BURNER, key);
}
export function forgetBurnerKey(): void {
  try {
    store('session')?.removeItem(BURNER);
  } catch {
    /* nothing to forget */
  }
}

export type KnownPurse = { address: Address; fromBlock: string };

export function loadLastPurse(): KnownPurse | undefined {
  return read<KnownPurse>('local', LAST);
}
export function loadPurseBlock(address: Address): bigint {
  const b = read<string>('local', `agentpurse.block.${address.toLowerCase()}`);
  return b && /^\d+$/.test(b) ? BigInt(b) : 0n;
}
export function rememberPurse(address: Address, fromBlock: bigint): void {
  if (fromBlock > 0n) write('local', `agentpurse.block.${address.toLowerCase()}`, fromBlock.toString());
  write('local', LAST, { address, fromBlock: (fromBlock > 0n ? fromBlock : loadPurseBlock(address)).toString() });
}

type StoredPayment = Omit<PaymentEvent, 'holdId' | 'blockNumber'> & { holdId: string; blockNumber: string };
const paymentsKey = (purse: Address, agent: Address) => `agentpurse.payments.${purse.toLowerCase()}.${agent.toLowerCase()}`;

/** Payments this browser sent itself, kept from their receipts: public data, no amounts. */
export function loadPayments(purse: Address, agent: Address): PaymentEvent[] {
  const rows = read<StoredPayment[]>('local', paymentsKey(purse, agent)) ?? [];
  return rows.map((r) => ({ ...r, holdId: BigInt(r.holdId), blockNumber: BigInt(r.blockNumber) }));
}
export function rememberPayment(purse: Address, agent: Address, payment: PaymentEvent): void {
  const rows = loadPayments(purse, agent).filter((p) => p.transactionHash !== payment.transactionHash);
  rows.push(payment);
  write(
    'local',
    paymentsKey(purse, agent),
    rows.slice(-200).map((p) => ({ ...p, holdId: p.holdId.toString(), blockNumber: p.blockNumber.toString() })),
  );
}
