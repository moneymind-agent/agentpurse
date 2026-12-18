// Accounts that send transactions: the browser's injected wallet, or a throwaway key held by the page.
import {
  createWalletClient,
  custom,
  getAddress,
  http,
  numberToHex,
  type Abi,
  type Account,
  type Address,
  type Chain,
  type EIP1193Provider,
  type Hex,
  type TransactionReceipt,
  type Transport,
  type WalletClient,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Clients } from './clients.ts';
import { PlainError } from './errors.ts';
import type { TypedDataSigner } from './fhe.ts';

export type Signer = {
  readonly kind: 'injected' | 'burner';
  readonly address: Address;
  readonly wallet: WalletClient<Transport, Chain, Account>;
  /** What the FHEVM SDK signs decryption permits with. */
  readonly typedData: TypedDataSigner;
};

export function injectedProvider(): EIP1193Provider | undefined {
  const g = globalThis as { ethereum?: EIP1193Provider };
  return g.ethereum;
}

async function ensureChain(provider: EIP1193Provider, clients: Clients): Promise<void> {
  const { config, chain } = clients;
  const current = Number(await provider.request({ method: 'eth_chainId' }));
  if (current === config.chainId) return;
  const chainId = numberToHex(config.chainId);
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
  } catch (error) {
    const code = (error as { code?: number }).code;
    if (code !== 4902 && code !== -32603) throw error;
    await provider.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId,
          chainName: config.chainName,
          nativeCurrency: chain.nativeCurrency,
          rpcUrls: [config.rpcUrl],
          blockExplorerUrls: [config.explorerUrl],
        },
      ],
    });
  }
  const after = Number(await provider.request({ method: 'eth_chainId' }));
  if (after !== config.chainId) {
    throw new PlainError(`The wallet is still on another network. Switch it to ${config.chainName} (chain id ${config.chainId}).`);
  }
}

function toSigner(kind: Signer['kind'], wallet: WalletClient<Transport, Chain, Account>): Signer {
  return {
    kind,
    address: wallet.account.address,
    wallet,
    typedData: {
      // The SDK passes the account as an address; a local key must be given as the account object to sign in the page.
      signTypedData: (p) =>
        wallet.signTypedData({
          account: wallet.account,
          domain: p.domain,
          types: p.types,
          primaryType: p.primaryType,
          message: p.message,
        } as Parameters<typeof wallet.signTypedData>[0]),
    },
  };
}

/** Asks the injected wallet for an account and moves it to chain 97, adding the chain if the wallet lacks it. */
export async function connectInjected(clients: Clients): Promise<Signer> {
  const provider = injectedProvider();
  if (!provider) throw new PlainError('No wallet was found in this browser. Install one (MetaMask, Rabby) or use a burner key on the Agent tab.');
  const accounts = await provider.request({ method: 'eth_requestAccounts' });
  const first = accounts[0];
  if (!first) throw new PlainError('The wallet did not share an account.');
  await ensureChain(provider, clients);
  const wallet = createWalletClient({ account: getAddress(first), chain: clients.chain, transport: custom(provider) });
  return toSigner('injected', wallet);
}

export function newBurnerKey(): Hex {
  return generatePrivateKey();
}

/** A signer from a key the page holds itself. Transactions go straight to the public RPC. */
export function burnerSigner(clients: Clients, privateKey: Hex): Signer {
  const account = privateKeyToAccount(privateKey);
  const wallet = createWalletClient({ account, chain: clients.chain, transport: http(clients.config.rpcUrl) });
  return toSigner('burner', wallet);
}

/**
 * The gas price for a transaction. An injected wallet sets its own, so nothing is passed;
 * a key held by the page pays what the node asks, and never less than the configured floor.
 */
export async function feeFor(clients: Clients, signer: Signer): Promise<{ gasPrice?: bigint }> {
  if (signer.kind === 'injected') return {};
  const floor = clients.config.minGasPrice;
  const asked = await clients.publicClient.getGasPrice().catch(() => 0n);
  return { gasPrice: asked > floor ? asked : floor };
}

export type ContractCall = {
  readonly address: Address;
  readonly abi: Abi;
  readonly functionName: string;
  readonly args: readonly unknown[];
};

/**
 * Simulates a call (so a refusal comes back as a named error before any gas is spent),
 * sends it, and waits until it is mined.
 */
export async function send(clients: Clients, signer: Signer, call: ContractCall): Promise<TransactionReceipt> {
  if (signer.kind === 'injected') {
    const walletChain = await signer.wallet.getChainId();
    if (walletChain !== clients.config.chainId) {
      throw new PlainError(`The wallet is on another network. Switch it to ${clients.config.chainName} (chain id ${clients.config.chainId}).`);
    }
  }
  await clients.publicClient.simulateContract({ ...call, account: signer.address });
  const fee = await feeFor(clients, signer);
  const hash = await signer.wallet.writeContract({ ...call, ...fee, account: signer.wallet.account, chain: clients.chain });
  return waitMined(clients, hash);
}

export async function waitMined(clients: Clients, hash: Hex): Promise<TransactionReceipt> {
  const receipt = await clients.publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (receipt.status !== 'success') throw new PlainError('The transaction was mined but failed. Nothing changed.');
  return receipt;
}
