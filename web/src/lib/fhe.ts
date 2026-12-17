// The only file that talks to @fhevm/sdk. No React, no DOM: it runs under node too.
import type { Address, Hex } from 'viem';
import { createFhevmClient, hasFhevmRuntimeConfig, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import { bscTestnet, defineFhevmChain, sepolia, type FhevmChain } from '@fhevm/sdk/chains';
import type { Clients } from './clients.ts';

type Fhevm = ReturnType<typeof createFhevmClient>;
type TransportKeyPair = Awaited<ReturnType<Fhevm['generateTransportKeyPair']>>;
type SignedPermit = Awaited<ReturnType<Fhevm['signUnifiedDecryptionPermit']>>;

/** What the SDK calls on a signer: `signTypedData`, with the account passed as an address. */
export type TypedDataSigner = {
  signTypedData(parameters: {
    account: string;
    domain: Record<string, unknown>;
    types: Record<string, unknown>;
    primaryType: string;
    message: Record<string, unknown>;
  }): Promise<Hex>;
};

export type EncryptedInput = { readonly handle: Hex; readonly inputProof: Hex };

export const ZERO_HANDLE: Hex = `0x${'00'.repeat(32)}`;
/** Handles per relayer request; euint64 values, kept well under the protocol's per-request bit limit. */
const DECRYPT_BATCH = 16;
const PERMIT_SECONDS = 24 * 60 * 60;

/** The SDK's chain definition for BSC testnet, with the relayer from our config. */
export function fhevmChainFor(clients: Clients): FhevmChain {
  const { config } = clients;
  if (bscTestnet.id !== config.chainId) throw new Error('The FHEVM chain definition does not match the configured chain.');
  if (bscTestnet.fhevm.relayerUrl === config.relayerUrl) return bscTestnet;
  return defineFhevmChain({ ...bscTestnet, fhevm: { ...bscTestnet.fhevm, relayerUrl: config.relayerUrl } });
}

const fhevmByClients = new WeakMap<Clients, Promise<Fhevm>>();

/**
 * One SDK client per set of chain clients. Loading it compiles the TFHE and KMS
 * WebAssembly modules and reads the host contracts, so it is created on first use.
 */
export function getFhevm(clients: Clients): Promise<Fhevm> {
  let pending = fhevmByClients.get(clients);
  if (!pending) {
    pending = (async () => {
      if (!hasFhevmRuntimeConfig()) setFhevmRuntimeConfig({});
      const fhevm = createFhevmClient({
        publicClient: clients.publicClient,
        chain: fhevmChainFor(clients),
        // BSC is not Ethereum: the FHE public key is checked against KMSGeneration on Sepolia.
        options: { keyVerification: { chain: sepolia, client: clients.keyVerificationClient } },
      });
      await fhevm.ready;
      return fhevm;
    })();
    pending.catch(() => fhevmByClients.delete(clients));
    fhevmByClients.set(clients, pending);
  }
  return pending;
}

/**
 * Encrypts one uint64 for `contractAddress`, to be sent by `userAddress`.
 * The proof is bound to both: the same ciphertext cannot be replayed by another sender or to another contract.
 */
export async function encryptUint64(
  clients: Clients,
  parameters: { value: bigint; contractAddress: Address; userAddress: Address },
): Promise<EncryptedInput> {
  if (parameters.value < 0n || parameters.value > 0xffff_ffff_ffff_ffffn) {
    throw new Error('The amount does not fit the token (64 bits).');
  }
  const fhevm = await getFhevm(clients);
  const result = await fhevm.encryptValue({
    value: { type: 'uint64', value: parameters.value },
    contractAddress: parameters.contractAddress,
    userAddress: parameters.userAddress,
  });
  return { handle: result.encryptedValue as Hex, inputProof: result.inputProof as Hex };
}

/**
 * A reader's decryption session: one transport key pair and one signed permit per
 * (signer, contracts), kept in memory so the wallet is asked to sign once.
 */
export class DecryptSession {
  readonly clients: Clients;
  readonly address: Address;
  readonly signer: TypedDataSigner;
  #keyPair: TransportKeyPair | undefined;
  #permits = new Map<string, { permit: SignedPermit; expiresAt: number }>();
  #pendingPermits = new Map<string, Promise<SignedPermit>>();

  constructor(clients: Clients, address: Address, signer: TypedDataSigner) {
    this.clients = clients;
    this.address = address;
    this.signer = signer;
  }

  /** True when decrypting for these contracts will not open a signature request. */
  hasPermit(contractAddresses: readonly Address[]): boolean {
    const entry = this.#permits.get(keyOf(contractAddresses));
    return entry !== undefined && entry.expiresAt > Date.now() / 1000 + 60;
  }

  async #permit(fhevm: Fhevm, contractAddresses: readonly Address[]): Promise<{ keyPair: TransportKeyPair; permit: SignedPermit }> {
    this.#keyPair ??= await fhevm.generateTransportKeyPair();
    const keyPair = this.#keyPair;
    const key = keyOf(contractAddresses);
    const cached = this.#permits.get(key);
    if (cached && cached.expiresAt > Date.now() / 1000 + 60) return { keyPair, permit: cached.permit };

    let pending = this.#pendingPermits.get(key);
    if (!pending) {
      // A little in the past: the SDK refuses a start time ahead of its own clock.
      const startTimestamp = Math.floor(Date.now() / 1000) - 60;
      const parameters = {
        contractAddresses: [...contractAddresses],
        startTimestamp,
        durationSeconds: PERMIT_SECONDS,
        signerAddress: this.address,
        signer: this.signer,
        transportKeyPair: keyPair,
      };
      pending = (
        this.clients.config.permit === 'legacy'
          ? fhevm.signLegacyDecryptionPermit(parameters)
          : fhevm.signUnifiedDecryptionPermit(parameters)
      ).then((permit) => {
        this.#permits.set(key, { permit, expiresAt: startTimestamp + PERMIT_SECONDS });
        return permit;
      });
      pending.finally(() => this.#pendingPermits.delete(key)).catch(() => undefined);
      this.#pendingPermits.set(key, pending);
    }
    return { keyPair, permit: await pending };
  }

  /**
   * Decrypts euint64 handles that `contractAddress` and this reader are both allowed on.
   * Handles that were never written (all zero) come back as 0 without a request.
   */
  async decryptUint64(contractAddress: Address, handles: readonly Hex[]): Promise<Map<Hex, bigint>> {
    const out = new Map<Hex, bigint>();
    const wanted = [...new Set(handles)].filter((h) => {
      if (BigInt(h) === 0n) {
        out.set(h, 0n);
        return false;
      }
      return true;
    });
    if (wanted.length === 0) return out;

    const fhevm = await getFhevm(this.clients);
    const { keyPair, permit } = await this.#permit(fhevm, [contractAddress]);
    for (let i = 0; i < wanted.length; i += DECRYPT_BATCH) {
      const batch = wanted.slice(i, i + DECRYPT_BATCH);
      const values = await fhevm.decryptValues({
        encryptedValues: batch,
        contractAddress,
        transportKeyPair: keyPair,
        signedPermit: permit,
      });
      batch.forEach((handle, n) => {
        const clear = values[n];
        if (clear === undefined || typeof clear.value === 'boolean') throw new Error('The relayer returned an unexpected value.');
        out.set(handle, BigInt(clear.value));
      });
    }
    return out;
  }
}

function keyOf(contractAddresses: readonly Address[]): string {
  return contractAddresses.map((a) => a.toLowerCase()).sort().join(',');
}

export type TolerantResult = { readonly values: Map<Hex, bigint>; readonly refused: readonly Hex[] };

/**
 * Like `decryptUint64`, but a handle the reader is not allowed on does not sink the others:
 * when the batch is refused, each handle is tried alone and the refused ones are listed.
 */
export async function decryptTolerant(session: DecryptSession, contractAddress: Address, handles: readonly Hex[]): Promise<TolerantResult> {
  try {
    return { values: await session.decryptUint64(contractAddress, handles), refused: [] };
  } catch (error) {
    const unique = [...new Set(handles)];
    if (unique.length < 2 || !session.hasPermit([contractAddress])) throw error;
    const values = new Map<Hex, bigint>();
    const refused: Hex[] = [];
    let last: unknown = error;
    for (const handle of unique) {
      try {
        for (const [k, v] of await session.decryptUint64(contractAddress, [handle])) values.set(k, v);
      } catch (inner) {
        refused.push(handle);
        last = inner;
      }
    }
    if (values.size === 0) throw last;
    return { values, refused };
  }
}
