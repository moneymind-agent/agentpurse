// Turns whatever a wallet, an RPC node, the relayer or the contract throws into one plain sentence.
import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError } from 'viem';

/** Thrown by this app with a message that is already a sentence for the reader. */
export class PlainError extends Error {
  name = 'PlainError';
}

const REVERTS: Record<string, string> = {
  NotOwner: 'This account is not the owner of the purse. Only the owner can do this.',
  NotPendingOwner: 'This account has not been named as the next owner.',
  NotAgent: 'This account is not an active agent of the purse. The owner has to add its address first.',
  ZeroAddress: 'The address must not be the zero address.',
  ZeroPeriod: 'The period must be longer than zero seconds.',
  ZeroStrikes: 'The strike limit must be at least 1.',
  HoldNotPending: 'This hold has already been released or vetoed.',
  HoldNotDue: 'The veto window of this hold has not passed yet. Only the owner can release it early.',
  PayeeIsPurse: 'The purse cannot pay itself.',
  ERC7984ZeroBalance: 'This account has never held the confidential token, so there is nothing to send.',
  ERC7984InvalidReceiver: 'The token refuses this receiver.',
  ERC20InsufficientBalance: 'The account does not hold enough of the underlying token.',
  ERC20InsufficientAllowance: 'The wrapper has not been approved for this amount.',
};

function chain(error: unknown): unknown[] {
  const out: unknown[] = [];
  let e: unknown = error;
  while (e && typeof e === 'object' && out.length < 12) {
    out.push(e);
    e = (e as { cause?: unknown }).cause;
  }
  return out;
}

function nameOf(e: unknown): string {
  return typeof e === 'object' && e !== null ? String((e as { name?: unknown }).name ?? '') : '';
}

function textOf(e: unknown): string {
  if (typeof e === 'string') return e;
  if (typeof e !== 'object' || e === null) return '';
  const o = e as { shortMessage?: unknown; message?: unknown; details?: unknown };
  return [o.shortMessage, o.details, o.message].filter((x) => typeof x === 'string').join(' ');
}

export function explain(error: unknown): string {
  const links = chain(error);
  const all = links.map(textOf).join(' ');

  for (const e of links) {
    if (e instanceof PlainError) return e.message;
  }
  for (const e of links) {
    const code = (e as { code?: unknown }).code;
    if (e instanceof UserRejectedRequestError || code === 4001 || code === 'ACTION_REJECTED') {
      return 'You declined the request in the wallet. Nothing was sent.';
    }
    if (code === -32002) return 'The wallet already has a request open. Answer it there first.';
  }
  for (const e of links) {
    if (e instanceof ContractFunctionRevertedError) {
      const name = e.data?.errorName ?? '';
      if (REVERTS[name]) return REVERTS[name];
      if (name) return `The contract refused the call (${name}).`;
      return 'The contract refused the call without giving a reason. The encrypted input may have been made for another account or contract.';
    }
  }
  for (const [name, sentence] of Object.entries(REVERTS)) {
    if (all.includes(name)) return sentence;
  }
  for (const e of links) {
    const n = nameOf(e);
    if (n === 'AclUserDecryptionError') return 'This account is not allowed to decrypt this value. Only the accounts the contract named can read it.';
    if (n === 'RelayerTimeoutError' || n === 'RelayerMaxRetryError' || n === 'RelayerAbortError') {
      return 'The Zama relayer did not answer in time. Wait a moment and try again.';
    }
    if (n === 'RelayerResponseInputProofRejectedError') return 'The relayer rejected the encrypted input. Try again.';
    if (n.startsWith('Relayer') || n === 'FetchError') {
      return 'The Zama relayer could not be reached or returned an error. Encryption and decryption depend on it; try again in a moment.';
    }
    if (n === 'FheEncryptionKeyVerificationError') return 'The encryption key from the relayer could not be verified, so nothing was encrypted.';
    if (n === 'ChainMismatchError' || n === 'SwitchChainError') return 'The wallet is on another network. Switch it to BNB Smart Chain Testnet (chain id 97).';
    if (n === 'InsufficientFundsError') return 'This account has no tBNB to pay for gas. Send it a little testnet BNB and try again.';
    if (n === 'HttpRequestError' || n === 'TimeoutError') return 'The network node did not answer. Check the connection and try again.';
  }
  if (/insufficient funds|exceeds the balance of the account/i.test(all)) {
    return 'This account has no tBNB to pay for gas. Send it a little testnet BNB and try again.';
  }
  if (/relayer/i.test(all)) return 'The Zama relayer returned an error. Try again in a moment.';
  if (/failed to fetch|networkerror|fetch failed/i.test(all)) return 'A network request failed. Check the connection and try again.';

  const first = links[0];
  const short = first instanceof BaseError ? first.shortMessage : textOf(first);
  const line = (short || 'Something went wrong.').split('\n')[0]!.slice(0, 240);
  return /[.!?]$/.test(line) ? line : `${line}.`;
}
