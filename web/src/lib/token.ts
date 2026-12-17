// The demo token: mint the plain mock, approve the wrapper, wrap into the confidential token, send it to the purse.
import type { Address, Hex } from 'viem';
import { confidentialTokenAbi, underlyingAbi } from './abi.ts';
import type { Clients } from './clients.ts';
import { encryptUint64 } from './fhe.ts';
import { send, type Signer } from './wallet.ts';

export type TokenInfo = {
  readonly address: Address;
  readonly name: string;
  readonly symbol: string;
  readonly decimals: number;
  readonly underlying: Address;
  readonly rate: bigint;
};

export async function readToken(clients: Clients, token: Address): Promise<TokenInfo> {
  const c = { address: token, abi: confidentialTokenAbi } as const;
  const [name, symbol, decimals, underlying, rate] = await Promise.all([
    clients.publicClient.readContract({ ...c, functionName: 'name' }),
    clients.publicClient.readContract({ ...c, functionName: 'symbol' }),
    clients.publicClient.readContract({ ...c, functionName: 'decimals' }),
    clients.publicClient.readContract({ ...c, functionName: 'underlying' }),
    clients.publicClient.readContract({ ...c, functionName: 'rate' }),
  ]);
  return { address: token, name, symbol, decimals, underlying, rate };
}

/** The ciphertext handle of an account's confidential balance (all zero if it never held any). */
export function readBalanceHandle(clients: Clients, token: Address, account: Address): Promise<Hex> {
  return clients.publicClient.readContract({ address: token, abi: confidentialTokenAbi, functionName: 'confidentialBalanceOf', args: [account] });
}

export function readUnderlyingBalance(clients: Clients, underlying: Address, account: Address): Promise<bigint> {
  return clients.publicClient.readContract({ address: underlying, abi: underlyingAbi, functionName: 'balanceOf', args: [account] });
}

export const FUNDING_STEPS = ['mint', 'approve', 'wrap', 'encrypt', 'transfer'] as const;
export type FundingStep = (typeof FUNDING_STEPS)[number];

/**
 * Funds a purse with `amount` (confidential-token units) from the signer's own wallet.
 * `onStep` is called as each step starts; a step that throws leaves the earlier ones done,
 * and `startAt` resumes from a later step without minting twice.
 */
export async function fundPurse(
  clients: Clients,
  signer: Signer,
  parameters: { token: TokenInfo; purse: Address; amount: bigint; startAt?: FundingStep | undefined },
  onStep: (step: FundingStep) => void,
): Promise<void> {
  const { token, purse, amount } = parameters;
  const underlyingAmount = amount * token.rate;
  const from = FUNDING_STEPS.indexOf(parameters.startAt ?? 'mint');
  const due = (step: FundingStep) => FUNDING_STEPS.indexOf(step) >= from;

  if (due('mint')) {
    onStep('mint');
    await send(clients, signer, { address: token.underlying, abi: underlyingAbi, functionName: 'mint', args: [signer.address, underlyingAmount] });
  }
  if (due('approve')) {
    onStep('approve');
    await send(clients, signer, { address: token.underlying, abi: underlyingAbi, functionName: 'approve', args: [token.address, underlyingAmount] });
  }
  if (due('wrap')) {
    onStep('wrap');
    await send(clients, signer, { address: token.address, abi: confidentialTokenAbi, functionName: 'wrap', args: [signer.address, underlyingAmount] });
  }
  onStep('encrypt');
  // Encrypted for the token contract: it is the token that checks this proof, not the purse.
  const enc = await encryptUint64(clients, { value: amount, contractAddress: token.address, userAddress: signer.address });
  onStep('transfer');
  await send(clients, signer, {
    address: token.address,
    abi: confidentialTokenAbi,
    functionName: 'confidentialTransfer',
    args: [purse, enc.handle, enc.inputProof],
  });
}

export type TokenTransfer = { readonly from: Address; readonly to: Address; readonly amount: Hex; readonly blockNumber: bigint; readonly transactionHash: Hex };

/** The token's most recent confidential transfers, by anyone: what any observer of the chain gets. */
export async function readRecentTransfers(clients: Clients, token: Address, blocks = 5000n): Promise<TokenTransfer[]> {
  const head = await clients.publicClient.getBlockNumber();
  const logs = await clients.publicClient.getContractEvents({
    address: token,
    abi: confidentialTokenAbi,
    eventName: 'ConfidentialTransfer',
    fromBlock: head > blocks ? head - blocks : 0n,
    toBlock: head,
  });
  return logs
    .map((l) => ({ from: l.args.from!, to: l.args.to!, amount: l.args.amount!, blockNumber: l.blockNumber, transactionHash: l.transactionHash }))
    .reverse();
}
