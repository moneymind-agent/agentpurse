// Read-only smoke test of src/lib against BSC testnet. Sends no transaction and needs no funded account.
//   node scripts/smoke.ts            (node 22.18+ runs TypeScript directly)
import { encodeDeployData, parseAbi, type Address } from 'viem';
import { resolveConfig } from '../src/config.ts';
import { agentPurseAbi, agentPurseBytecode, confidentialTokenAbi, underlyingAbi } from '../src/lib/abi.ts';
import { createClients } from '../src/lib/clients.ts';
import { explain } from '../src/lib/errors.ts';
import { DecryptSession, encryptUint64, getFhevm } from '../src/lib/fhe.ts';
import { formatAmount, parseAmount } from '../src/lib/format.ts';
import { isAllowed, readEvents, readPurse } from '../src/lib/purse.ts';
import { readBalanceHandle, readToken } from '../src/lib/token.ts';
import { burnerSigner, newBurnerKey } from '../src/lib/wallet.ts';

const config = resolveConfig(process.argv[2] ?? '');
const clients = createClients(config);
const { publicClient } = clients;
const DEAD: Address = '0x000000000000000000000000000000000000dEaD';
const REGISTRY: Address = '0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43';
let failures = 0;

async function step(name: string, run: () => Promise<string>): Promise<void> {
  const t = Date.now();
  try {
    console.log(`ok   ${name}: ${await run()} (${Date.now() - t} ms)`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${explain(error)}`);
  }
}

await step('chain id', async () => {
  const id = await publicClient.getChainId();
  if (id !== config.chainId) throw new Error(`expected ${config.chainId}, got ${id}`);
  return `${id}, block ${await publicClient.getBlockNumber()}`;
});

const token = await readToken(clients, config.token);
await step('token', async () => {
  if (token.underlying.toLowerCase() !== config.underlying.toLowerCase()) throw new Error('underlying differs from config');
  if (token.decimals !== config.decimals) throw new Error('decimals differ from config');
  return `${token.name} (${token.symbol}), ${token.decimals} decimals, rate ${token.rate}, underlying ${token.underlying}`;
});

await step('multicall3', async () => {
  const [name, symbol] = await publicClient.multicall({
    allowFailure: false,
    contracts: [
      { address: token.address, abi: confidentialTokenAbi, functionName: 'name' },
      { address: token.address, abi: confidentialTokenAbi, functionName: 'symbol' },
    ],
  });
  return `batched read answered: ${name} / ${symbol}`;
});

await step('underlying', async () => {
  const name = await publicClient.readContract({ address: token.underlying, abi: underlyingAbi, functionName: 'name' });
  await publicClient.simulateContract({ address: token.underlying, abi: underlyingAbi, functionName: 'mint', args: [DEAD, 1_000_000n], account: DEAD });
  return `${name}; mint(address,uint256) simulates from an arbitrary account`;
});

await step('registry', async () => {
  const code = await publicClient.getCode({ address: REGISTRY });
  if (!code || code === '0x') throw new Error('no code');
  const abi = parseAbi(['function getConfidentialTokenAddress(address) view returns (bool, address)']);
  try {
    const [found, wrapper] = await publicClient.readContract({ address: REGISTRY, abi, functionName: 'getConfidentialTokenAddress', args: [token.underlying] });
    return `code present; getConfidentialTokenAddress(USDCMock) = ${found}, ${wrapper}`;
  } catch {
    return 'code present; getConfidentialTokenAddress did not answer (ABI unverified)';
  }
});

await step('fhevm host contracts', async () => {
  const names = Object.entries(config.fhevm).filter(([k]) => k !== 'decryption' && k !== 'inputVerification');
  for (const [name, address] of names) {
    const code = await publicClient.getCode({ address });
    if (!code || code === '0x') throw new Error(`${name} has no code at ${address}`);
  }
  return `${names.map(([k]) => k).join(', ')} have code on chain ${config.chainId}`;
});

await step('acl read', async () => {
  const handle = await readBalanceHandle(clients, token.address, DEAD);
  const allowed = await isAllowed(clients, handle, DEAD);
  const stranger = await isAllowed(clients, handle, '0x0000000000000000000000000000000000000001');
  if (BigInt(handle) !== 0n && (!allowed || stranger)) throw new Error('persistAllowed gave an unexpected answer');
  return `balance handle of 0x…dEaD is ${handle.length - 2} hex chars; holder allowed=${allowed}, stranger allowed=${stranger}`;
});

await step('purse reader on a non-purse', async () => {
  try {
    await readPurse(clients, token.address);
  } catch (error) {
    return `refused as expected: "${explain(error)}"`;
  }
  throw new Error('the token was accepted as a purse');
});

await step('event scan', async () => {
  const head = await publicClient.getBlockNumber();
  const scan = await readEvents(clients, token.address, head - 120_000n);
  if (scan.failedRanges > 0) throw new Error(`${scan.failedRanges} block ranges could not be read`);
  const old = await clients.logsClient.getLogs({ address: token.address, fromBlock: head - 120_000n, toBlock: head - 115_001n });
  return `blocks ${scan.fromBlock}..${scan.toBlock} (about 15 hours) in chunks of ${config.logsChunk}, no failed range, ${scan.events.length} purse events (the token emits none); the history node returned ${old.length} token logs from the oldest chunk`;
});

await step('deploy simulation', async () => {
  const data = encodeDeployData({ abi: agentPurseAbi, bytecode: agentPurseBytecode, args: [token.address, 3600, 3n] });
  const result = await publicClient.call({ account: DEAD, data });
  const gas = await publicClient.estimateGas({ account: DEAD, data });
  return `constructor runs against the FHEVM host contracts: eth_call returned ${((result.data?.length ?? 2) - 2) / 2} bytes of runtime code, estimated gas ${gas}`;
});

await step('amount parsing', async () => {
  const v = parseAmount('12.5', token.decimals);
  if (v !== 12_500_000n) throw new Error('parse mismatch');
  return `"12.5" -> ${v} -> "${formatAmount(v, token.decimals)}"`;
});

const burner = burnerSigner(clients, newBurnerKey());

await step('sdk init', async () => {
  const fhevm = await getFhevm(clients);
  return `protocol ${fhevm.protocolVersion.version} (${fhevm.protocolVersion.comparator}), tfhe ${fhevm.tfheVersion}, tkms ${fhevm.tkmsVersion}`;
});

await step('encrypt via relayer', async () => {
  const enc = await encryptUint64(clients, { value: 1_000_000n, contractAddress: token.address, userAddress: burner.address });
  return `handle length ${(enc.handle.length - 2) / 2} bytes, proof length ${(enc.inputProof.length - 2) / 2} bytes`;
});

await step('decrypt permit and refusal', async () => {
  const session = new DecryptSession(clients, burner.address, burner.typedData);
  const handle = await readBalanceHandle(clients, token.address, DEAD);
  try {
    await session.decryptUint64(token.address, [handle]);
  } catch (error) {
    if (!session.hasPermit([token.address])) throw error;
    return `${config.permit} permit signed by a throwaway key and cached; decrypting another account's balance refused: "${explain(error)}"`;
  }
  throw new Error('a stranger decrypted a balance');
});

console.log(failures === 0 ? '\nsmoke: all steps passed' : `\nsmoke: ${failures} step(s) failed`);
process.exit(failures === 0 ? 0 : 1);
