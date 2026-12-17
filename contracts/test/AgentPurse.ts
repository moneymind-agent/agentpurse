import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { parseEventLogs } from 'viem';

const USD = 1_000_000n; // the token has 6 decimals
const NO_HOLD = 2n ** 256n - 1n;
const HOUR = 3600;
const DAY = 86400;

void describe('AgentPurse', async function () {
  const connection = await network.create();
  const { fhevm, viem, networkHelpers } = connection;
  const publicClient = await viem.getPublicClient();
  const [owner, agent, agent2, shop, stranger, auditor, outsider] = await viem.getWalletClients();

  /** A purse holding 1000, one agent (cap 100, budget 250 a day), shop trusted, threshold 20, veto 1 h, 3 strikes. */
  async function setup() {
    const token = await viem.deployContract('MockConfidentialToken');
    const purse = await viem.deployContract('AgentPurse', [token.address, HOUR, 3n]);
    await token.write.mint([purse.address, 1000n * USD]);
    await setAgent(purse, agent.account.address, 100n * USD, 250n * USD, DAY);
    await purse.write.setTrustedPayee([shop.account.address, true]);
    const t = await enc(purse.address, owner.account.address, 20n * USD);
    await purse.write.setPayeeThreshold([t.externalEuint64, t.inputProof]);
    return { token, purse };
  }

  type Purse = Awaited<ReturnType<typeof setup>>['purse'];
  type Token = Awaited<ReturnType<typeof setup>>['token'];

  function enc(contractAddress: string, userAddress: string, value: bigint) {
    return fhevm.helpers.encryptUint64({ value, contractAddress, userAddress });
  }

  function dec(handle: `0x${string}`, contractAddress: string, userAddress: string) {
    return fhevm.helpers.decryptUint64({ euint64: handle, contractAddress, userAddress });
  }

  async function setAgent(purse: Purse, who: `0x${string}`, cap: bigint, budget: bigint, period: number) {
    const c = await enc(purse.address, owner.account.address, cap);
    const b = await enc(purse.address, owner.account.address, budget);
    await purse.write.setAgent([who, c.externalEuint64, c.inputProof, b.externalEuint64, b.inputProof, period]);
  }

  /** The agent pays; returns what the agent itself can decrypt, plus the hold id. */
  async function pay(purse: Purse, from: typeof agent, to: `0x${string}`, amount: bigint) {
    const a = await enc(purse.address, from.account.address, amount);
    const hash = await purse.write.pay([to, a.externalEuint64, a.inputProof], { account: from.account });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    const [log] = parseEventLogs({ abi: purse.abi, logs: receipt.logs, eventName: 'Payment' });
    return {
      hash,
      holdId: log.args.holdId,
      sentHandle: log.args.sent,
      heldHandle: log.args.held,
      sent: await dec(log.args.sent, purse.address, from.account.address),
      held: await dec(log.args.held, purse.address, from.account.address),
    };
  }

  async function counters(purse: Purse, who: `0x${string}`) {
    const [, , , , , spent, strikes] = await purse.read.agentInfo([who]);
    return {
      spent: await dec(spent, purse.address, owner.account.address),
      strikes: await dec(strikes, purse.address, owner.account.address),
    };
  }

  async function balanceOf(token: Token, who: typeof agent) {
    const handle = await token.read.confidentialBalanceOf([who.account.address]);
    return dec(handle, token.address, who.account.address);
  }

  void it('pays a trusted payee at once when the amount is within the limits', async function () {
    const { token, purse } = await setup();
    const p = await pay(purse, agent, shop.account.address, 60n * USD);

    assert.equal(p.sent, 60n * USD);
    assert.equal(p.held, 0n);
    assert.equal(p.holdId, NO_HOLD);
    assert.equal(await balanceOf(token, shop), 60n * USD);
    assert.deepEqual(await counters(purse, agent.account.address), { spent: 60n * USD, strikes: 0n });
  });

  void it('moves nothing and counts a strike when a payment is above the cap, without reverting', async function () {
    const { token, purse } = await setup();
    const p = await pay(purse, agent, shop.account.address, 101n * USD);

    assert.equal(p.sent, 0n);
    assert.equal(p.held, 0n);
    assert.equal(await balanceOf(token, shop), 0n);
    assert.deepEqual(await counters(purse, agent.account.address), { spent: 0n, strikes: 1n });
  });

  void it('enforces the budget across payments and refills it when the period ends', async function () {
    const { purse } = await setup();
    assert.equal((await pay(purse, agent, shop.account.address, 100n * USD)).sent, 100n * USD);
    assert.equal((await pay(purse, agent, shop.account.address, 100n * USD)).sent, 100n * USD);
    assert.equal((await pay(purse, agent, shop.account.address, 51n * USD)).sent, 0n); // 251 > 250
    assert.equal((await pay(purse, agent, shop.account.address, 50n * USD)).sent, 50n * USD); // exactly 250
    assert.deepEqual(await counters(purse, agent.account.address), { spent: 250n * USD, strikes: 1n });

    await networkHelpers.time.increase(DAY);
    assert.equal((await pay(purse, agent, shop.account.address, 70n * USD)).sent, 70n * USD);
    // The budget is new; the strike is not forgotten.
    assert.deepEqual(await counters(purse, agent.account.address), { spent: 70n * USD, strikes: 1n });
  });

  void it('pays an unknown payee at once up to the threshold and opens a hold either way', async function () {
    const { token, purse } = await setup();
    const p = await pay(purse, agent, stranger.account.address, 20n * USD);

    assert.equal(p.sent, 20n * USD);
    assert.equal(p.held, 0n);
    assert.equal(p.holdId, 0n); // a hold exists although it holds zero: the chain cannot tell the two cases apart
    assert.equal(await purse.read.holdCount(), 1n);
    assert.equal(await balanceOf(token, stranger), 20n * USD);
  });

  void it('holds a payment above the threshold and releases it after the veto window', async function () {
    const { token, purse } = await setup();
    const p = await pay(purse, agent, stranger.account.address, 80n * USD);

    assert.equal(p.sent, 0n);
    assert.equal(p.held, 80n * USD);
    assert.equal(p.holdId, 0n);
    // Reserved at once, so held payments cannot add up to more than the budget.
    assert.deepEqual(await counters(purse, agent.account.address), { spent: 80n * USD, strikes: 0n });

    await assert.rejects(purse.write.release([0n], { account: outsider.account }), /HoldNotDue/);
    await networkHelpers.time.increase(HOUR);
    await purse.write.release([0n], { account: outsider.account });

    assert.equal(await balanceOf(token, stranger), 80n * USD);
    await assert.rejects(purse.write.release([0n]), /HoldNotPending/);
    await assert.rejects(purse.write.veto([0n]), /HoldNotPending/);
  });

  void it('lets the owner veto a hold, which returns the amount to the budget', async function () {
    const { token, purse } = await setup();
    await pay(purse, agent, stranger.account.address, 80n * USD);
    await purse.write.veto([0n]);

    assert.deepEqual(await counters(purse, agent.account.address), { spent: 0n, strikes: 0n });
    await networkHelpers.time.increase(HOUR);
    await assert.rejects(purse.write.release([0n], { account: outsider.account }), /HoldNotPending/);
    assert.equal(await balanceOf(token, stranger), 0n);
  });

  void it('does not return a vetoed amount to a later period', async function () {
    const { purse } = await setup();
    await pay(purse, agent, stranger.account.address, 80n * USD);
    await networkHelpers.time.increase(DAY);
    await pay(purse, agent, shop.account.address, 10n * USD); // rolls the period
    await purse.write.veto([0n]);

    assert.deepEqual(await counters(purse, agent.account.address), { spent: 10n * USD, strikes: 0n });
  });

  void it('lets the owner release a hold early', async function () {
    const { token, purse } = await setup();
    await pay(purse, agent, stranger.account.address, 80n * USD);
    await purse.write.release([0n]);
    assert.equal(await balanceOf(token, stranger), 80n * USD);
  });

  void it('locks an agent after three refusals and unlocks it when the owner clears the strikes', async function () {
    const { purse } = await setup();
    for (let i = 0; i < 3; i++) {
      assert.equal((await pay(purse, agent, shop.account.address, 500n * USD)).sent, 0n);
    }
    // A payment that every limit allows is refused now, and the agent sees the same zero as before.
    assert.equal((await pay(purse, agent, shop.account.address, 1n * USD)).sent, 0n);
    assert.deepEqual(await counters(purse, agent.account.address), { spent: 0n, strikes: 4n });

    await purse.write.clearStrikes([agent.account.address]);
    assert.equal((await pay(purse, agent, shop.account.address, 1n * USD)).sent, 1n * USD);
  });

  void it('moves nothing and counts no strike when the purse is short', async function () {
    const token = await viem.deployContract('MockConfidentialToken');
    const purse = await viem.deployContract('AgentPurse', [token.address, HOUR, 3n]);
    await token.write.mint([purse.address, 5n * USD]);
    await setAgent(purse, agent.account.address, 100n * USD, 250n * USD, DAY);
    await purse.write.setTrustedPayee([shop.account.address, true]);

    assert.equal((await pay(purse, agent, shop.account.address, 60n * USD)).sent, 0n);
    assert.deepEqual(await counters(purse, agent.account.address), { spent: 0n, strikes: 0n });
  });

  void it('keeps agents apart: each has its own limits and counters', async function () {
    const { purse } = await setup();
    await setAgent(purse, agent2.account.address, 10n * USD, 10n * USD, DAY);
    assert.equal((await pay(purse, agent2, shop.account.address, 11n * USD)).sent, 0n);
    assert.equal((await pay(purse, agent, shop.account.address, 11n * USD)).sent, 11n * USD);
    assert.deepEqual(await counters(purse, agent2.account.address), { spent: 0n, strikes: 1n });
    assert.deepEqual(await counters(purse, agent.account.address), { spent: 11n * USD, strikes: 0n });
    assert.equal(await purse.read.agentCount(), 2n);

    // Payees are listed once, whatever their trust is now.
    await purse.write.setTrustedPayee([shop.account.address, false]);
    await purse.write.setTrustedPayee([stranger.account.address, true]);
    assert.equal(await purse.read.payeeCount(), 2n);
    assert.equal((await purse.read.payeeAt([0n])).toLowerCase(), shop.account.address.toLowerCase());
    assert.equal(await purse.read.trustedPayee([shop.account.address]), false);
  });

  void it('tightening a limit keeps what was spent in the period', async function () {
    const { purse } = await setup();
    await pay(purse, agent, shop.account.address, 90n * USD);
    await setAgent(purse, agent.account.address, 100n * USD, 100n * USD, DAY);
    assert.equal((await pay(purse, agent, shop.account.address, 20n * USD)).sent, 0n);
    assert.equal((await pay(purse, agent, shop.account.address, 10n * USD)).sent, 10n * USD);
    assert.equal(await purse.read.agentCount(), 1n);
  });

  void it('does not let the agent or an outsider decrypt the limits, the counters or the purse balance', async function () {
    const { token, purse } = await setup();
    const p = await pay(purse, agent, shop.account.address, 60n * USD);
    const [, , , cap, budget, spent, strikes] = await purse.read.agentInfo([agent.account.address]);
    const threshold = await purse.read.payeeThreshold();
    const balance = await token.read.confidentialBalanceOf([purse.address]);

    for (const who of [agent, outsider]) {
      for (const handle of [cap, budget, spent, strikes, threshold]) {
        await assert.rejects(dec(handle, purse.address, who.account.address));
      }
      await assert.rejects(dec(balance, purse.address, who.account.address));
    }
    // The outcome of a payment is the agent's to read, and not an outsider's.
    await assert.rejects(dec(p.sentHandle, purse.address, outsider.account.address));
    assert.equal(await dec(cap, purse.address, owner.account.address), 100n * USD);
    assert.equal(await dec(threshold, purse.address, owner.account.address), 20n * USD);
  });

  void it('lets the owner read the purse balance after sharing it, and withdraw', async function () {
    const { token, purse } = await setup();
    await purse.write.shareBalance();
    const balance = await token.read.confidentialBalanceOf([purse.address]);
    assert.equal(await dec(balance, purse.address, owner.account.address), 1000n * USD);

    const w = await enc(purse.address, owner.account.address, 400n * USD);
    await purse.write.withdraw([owner.account.address, w.externalEuint64, w.inputProof]);
    assert.equal(await balanceOf(token, owner), 400n * USD);
  });

  void it('gives a named auditor the limits and the counters, old and new', async function () {
    const { purse } = await setup();
    await purse.write.setAuditor([auditor.account.address]);
    await pay(purse, agent, shop.account.address, 60n * USD);
    const [, , , cap, , spent] = await purse.read.agentInfo([agent.account.address]);

    assert.equal(await dec(cap, purse.address, auditor.account.address), 100n * USD);
    assert.equal(await dec(spent, purse.address, auditor.account.address), 60n * USD);
  });

  void it('hands the limits to a new owner on a two-step transfer', async function () {
    const { purse } = await setup();
    await purse.write.transferOwnership([outsider.account.address]);
    await assert.rejects(purse.write.acceptOwnership({ account: stranger.account }), /NotPendingOwner/);
    await purse.write.acceptOwnership({ account: outsider.account });

    const [, , , cap] = await purse.read.agentInfo([agent.account.address]);
    assert.equal(await dec(cap, purse.address, outsider.account.address), 100n * USD);
    await assert.rejects(purse.write.setVetoWindow([1]), /NotOwner/);
  });

  void it('refuses callers who are not the owner or not an agent', async function () {
    const { purse } = await setup();
    const a = await enc(purse.address, outsider.account.address, 1n * USD);
    await assert.rejects(
      purse.write.pay([shop.account.address, a.externalEuint64, a.inputProof], { account: outsider.account }),
      /NotAgent/,
    );
    await assert.rejects(purse.write.veto([0n], { account: agent.account }), /NotOwner/);
    await assert.rejects(
      purse.write.setTrustedPayee([agent.account.address, true], { account: agent.account }),
      /NotOwner/,
    );
    await assert.rejects(purse.write.clearStrikes([agent.account.address], { account: agent.account }), /NotOwner/);

    await purse.write.revokeAgent([agent.account.address]);
    const b = await enc(purse.address, agent.account.address, 1n * USD);
    await assert.rejects(
      purse.write.pay([shop.account.address, b.externalEuint64, b.inputProof], { account: agent.account }),
      /NotAgent/,
    );
  });

  void it('stays inside the protocol’s computation limit for one transaction', async function () {
    const { purse } = await setup();
    const p = await pay(purse, agent, stranger.account.address, 80n * USD); // the longest path
    const hcu = await fhevm.computeTransactionHCU(p.hash);
    console.log(`      pay() to an unknown payee: ${String(hcu.globalHCU)} HCU, depth ${String(hcu.maxHCUDepth)}`);
    assert.ok(hcu.globalHCU < 20_000_000);
    assert.ok(hcu.maxHCUDepth < 5_000_000);
  });
});
