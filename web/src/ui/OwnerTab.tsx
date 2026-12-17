import { useEffect, useMemo, useState } from 'react';
import type { Address, Hex } from 'viem';
import { PlainError } from '../lib/errors.ts';
import { DecryptSession, decryptTolerant } from '../lib/fhe.ts';
import { formatAmount, formatDuration, formatTime, parseAddress, parseAmount, parsePositiveInt } from '../lib/format.ts';
import * as purseLib from '../lib/purse.ts';
import { FUNDING_STEPS, fundPurse, readUnderlyingBalance, type FundingStep } from '../lib/token.ts';
import { connectInjected, injectedProvider, type Signer } from '../lib/wallet.ts';
import { Addr, Card, DECRYPT_WAIT, DurationInput, FHE_WAIT, Field, Handle, Secret, Status, UNITS, useAction, type Unit } from './bits.tsx';
import { useApp } from './context.ts';

const WALLET_WAIT = 'Confirm in the wallet, then wait for the block…';
const stepNote = (say: (s: string) => void) => (step: 'encrypt' | 'send') => say(step === 'encrypt' ? `${FHE_WAIT}…` : WALLET_WAIT);

const FUNDING_LABELS: Record<Exclude<FundingStep, 'encrypt'>, string> = {
  mint: 'Mint plain test USDC to your wallet',
  approve: 'Approve the wrapper to take it',
  wrap: 'Wrap it into confidential cUSDC',
  transfer: 'Encrypt the amount and send it to the purse',
};

export function OwnerTab({ signer, setSigner }: { signer: Signer | null; setSigner: (s: Signer | null) => void }) {
  const app = useApp();
  const { clients, config, purse, state, scan, token, decimals, symbol } = app;
  const session = useMemo(() => (signer ? new DecryptSession(clients, signer.address, signer.typedData) : null), [clients, signer]);
  const isOwner = !!signer && !!state && signer.address.toLowerCase() === state.owner.toLowerCase();
  const isAuditor = !!signer && !!state && signer.address.toLowerCase() === state.auditor.toLowerCase();

  // The wallet may change account or network behind the page: drop the signer and ask again.
  useEffect(() => {
    const provider = injectedProvider();
    if (!provider || !signer) return;
    const reset = () => setSigner(null);
    provider.on('accountsChanged', reset);
    provider.on('chainChanged', reset);
    return () => {
      provider.removeListener('accountsChanged', reset);
      provider.removeListener('chainChanged', reset);
    };
  }, [signer, setSigner]);

  const need = () => {
    if (!signer) throw new PlainError('Connect a wallet first.');
    if (!purse || !state) throw new PlainError('Deploy or load a purse first.');
    return { signer, purse, state };
  };
  const amount = (text: string) => parseAmount(text, decimals);

  // ── wallet ──
  const connect = useAction();
  // ── deploy ──
  const deploy = useAction();
  const [vetoValue, setVetoValue] = useState(String(config.deployDefaults.vetoWindowSeconds / 60));
  const [vetoUnit, setVetoUnit] = useState<Unit>('minutes');
  const [strikes, setStrikes] = useState(String(config.deployDefaults.maxStrikes));
  // ── funding ──
  const fund = useAction();
  const [fundAmount, setFundAmount] = useState('1000');
  const [fundStep, setFundStep] = useState<FundingStep | null>(null);
  const [fundFailed, setFundFailed] = useState<FundingStep | null>(null);
  const [fundDone, setFundDone] = useState(false);
  // ── balance / decrypt ──
  const balance = useAction();
  const decrypt = useAction();
  // ── agents ──
  const agentForm = useAction();
  const agentRow = useAction();
  const [agentAddress, setAgentAddress] = useState('');
  const [cap, setCap] = useState('100');
  const [budget, setBudget] = useState('250');
  const [periodValue, setPeriodValue] = useState('1');
  const [periodUnit, setPeriodUnit] = useState<Unit>('days');
  // ── policy ──
  const threshold = useAction();
  const [thresholdText, setThresholdText] = useState('20');
  const trust = useAction();
  const [payee, setPayee] = useState('');
  const settings = useAction();
  const [auditor, setAuditor] = useState('');
  const [newVetoValue, setNewVetoValue] = useState('60');
  const [newVetoUnit, setNewVetoUnit] = useState<Unit>('minutes');
  const [newStrikes, setNewStrikes] = useState('3');
  // ── holds / withdraw ──
  const holds = useAction();
  const withdraw = useAction();
  const [withdrawTo, setWithdrawTo] = useState('');
  const [withdrawAmount, setWithdrawAmount] = useState('');

  const trusted = useMemo(() => (scan ? purseLib.trustedPayeesOf(scan.events) : []), [scan]);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const tokenMatches = !state || state.token.toLowerCase() === config.token.toLowerCase();

  const doFund = (startAt?: FundingStep) =>
    fund.run(async (say) => {
      const n = need();
      if (!token) throw new PlainError('The token could not be read yet. Refresh and try again.');
      const value = amount(fundAmount);
      setFundFailed(null);
      setFundDone(false);
      let current: FundingStep = startAt ?? 'mint';
      try {
        await fundPurse(clients, n.signer, { token, purse: n.purse, amount: value, startAt }, (step) => {
          current = step;
          setFundStep(step);
          say(step === 'encrypt' ? `${FHE_WAIT}…` : `${FUNDING_LABELS[step]}: ${WALLET_WAIT}`);
        });
      } catch (e) {
        setFundFailed(current === 'encrypt' ? 'transfer' : current);
        throw e;
      }
      setFundStep(null);
      setFundDone(true);
      await app.reload();
      return `The purse received ${formatAmount(value, decimals)} ${symbol}. Its balance is encrypted; use "Share and decrypt" to read it.`;
    });

  const fundingState = (step: Exclude<FundingStep, 'encrypt'>): 'done' | 'active' | 'failed' | 'todo' => {
    const shown = fundStep === 'encrypt' ? 'transfer' : fundStep;
    if (fundDone) return 'done';
    if (fundFailed === step) return 'failed';
    if (!shown) return 'todo';
    const at = FUNDING_STEPS.indexOf(shown);
    const me = FUNDING_STEPS.indexOf(step);
    if (me < at) return 'done';
    if (me === at) return fund.busy ? 'active' : 'failed';
    return 'todo';
  };

  const decryptAll = () =>
    decrypt.run(async (say) => {
      const n = need();
      if (!session) throw new PlainError('Connect a wallet first.');
      const handles: Hex[] = [n.state.payeeThreshold];
      for (const a of n.state.agents) handles.push(a.cap, a.budget, a.spent, a.strikes);
      for (const h of n.state.holds) handles.push(h.amount);
      say(`${DECRYPT_WAIT}…`);
      const result = await decryptTolerant(session, n.purse, handles);
      app.addClear(result.values);
      return result.refused.length > 0
        ? `Decrypted ${result.values.size} values. ${result.refused.length} could not be read by this account (they were written before it was given access).`
        : `Decrypted ${result.values.size} values. They stay in this browser tab only.`;
    });

  const shareAndDecrypt = () =>
    balance.run(async (say) => {
      const n = need();
      if (!session) throw new PlainError('Connect a wallet first.');
      say('Checking who may read the balance; if the owner is not on the current balance yet, the wallet asks for one transaction…');
      const handle = isAuditor && !isOwner ? n.state.balance : await purseLib.shareBalance(clients, n.signer, n.purse, n.state.token);
      if (BigInt(handle) === 0n) return 'The purse has never received the token: its balance is zero.';
      say(`${DECRYPT_WAIT}…`);
      const values = await session.decryptUint64(n.purse, [handle]);
      app.addClear(values);
      await app.reload();
      return `The purse holds ${formatAmount(values.get(handle) ?? 0n, decimals)} ${symbol}.`;
    });

  const submitAgent = () =>
    agentForm.run(async (say) => {
      const n = need();
      const agent = parseAddress(agentAddress, 'agent address');
      const seconds = parsePositiveInt(periodValue, 'The period') * UNITS[periodUnit];
      await purseLib.setAgent(clients, n.signer, n.purse, { agent, cap: amount(cap), budget: amount(budget), periodSeconds: seconds }, stepNote(say));
      await app.reload();
      return `Agent ${agent} is set. Its cap and budget are on the chain as ciphertexts.`;
    });

  const rowAction = (label: string, work: (n: ReturnType<typeof need>) => Promise<unknown>, action = agentRow) =>
    action.run(async (say) => {
      const n = need();
      say(WALLET_WAIT);
      await work(n);
      await app.reload();
      return label;
    });

  return (
    <div className="stack">
      <Card title="1. Wallet">
        {signer ? (
          <p>
            Connected as <Addr value={signer.address} full />.{' '}
            {state ? (isOwner ? 'This account owns the purse.' : isAuditor ? 'This account is the auditor: it can decrypt, not change.' : 'This account is not the owner of the loaded purse; owner actions will be refused.') : ''}
          </p>
        ) : (
          <p className="muted">The owner signs with a browser wallet on {config.chainName}. The page asks the wallet to switch or add the network.</p>
        )}
        <button
          onClick={() =>
            connect.run(async () => {
              const s = await connectInjected(clients);
              setSigner(s);
              return `Connected ${s.address}.`;
            })
          }
          disabled={connect.busy}
        >
          {signer ? 'Reconnect' : 'Connect wallet'}
        </button>
        <Status action={connect} />
      </Card>

      <Card title="2. Purse">
        {state ? (
          <dl className="facts">
            <dt>Address</dt>
            <dd>
              <Addr value={state.address} full />
            </dd>
            <dt>Owner</dt>
            <dd>
              <Addr value={state.owner} full />
            </dd>
            <dt>Token</dt>
            <dd>
              <Addr value={state.token} /> {token ? `${token.name}, ${token.decimals} decimals` : ''}
            </dd>
            <dt>Veto window</dt>
            <dd>{formatDuration(state.vetoWindow)}</dd>
            <dt>Locks after</dt>
            <dd>{state.maxStrikes.toString()} refused payments</dd>
            <dt>Auditor</dt>
            <dd>
              <Addr value={state.auditor} full />
            </dd>
          </dl>
        ) : (
          <p className="muted">No purse is loaded. Paste an address above, or deploy your own here: the connected account becomes its owner.</p>
        )}
        <details open={!state}>
          <summary>Deploy your own purse</summary>
          <div className="row">
            <Field label="Veto window" hint="How long a held payment waits before anyone may release it.">
              <DurationInput value={vetoValue} unit={vetoUnit} onValue={setVetoValue} onUnit={setVetoUnit} units={['seconds', 'minutes', 'hours']} />
            </Field>
            <Field label="Max strikes" hint="Refused payments after which an agent is locked.">
              <input inputMode="numeric" value={strikes} onChange={(e) => setStrikes(e.target.value)} />
            </Field>
          </div>
          <p className="hint">
            Pays in <Addr value={config.token} /> ({symbol}, the confidential test token). Deploying costs testnet gas (about 2.6 million gas).
          </p>
          <button
            disabled={deploy.busy}
            onClick={() =>
              deploy.run(async (say) => {
                if (!signer) throw new PlainError('Connect a wallet first.');
                const seconds = /^0+$/.test(vetoValue.trim()) ? 0 : parsePositiveInt(vetoValue, 'The veto window') * UNITS[vetoUnit];
                const maxStrikes = BigInt(parsePositiveInt(strikes, 'Max strikes'));
                say(WALLET_WAIT);
                const d = await purseLib.deployPurse(clients, signer, { token: config.token, vetoWindowSeconds: seconds, maxStrikes });
                app.setPurse(d.address, d.blockNumber);
                return `Deployed at ${d.address}. The address of this page now carries it, so the link can be shared.`;
              })
            }
          >
            Deploy purse
          </button>
          <Status action={deploy} />
        </details>
      </Card>

      <Card title="3. Get demo cUSDC into the purse">
        {tokenMatches ? (
          <>
            <p className="muted">Four transactions from your wallet. The test USDC is free to mint; only testnet gas is spent.</p>
            <div className="row">
              <Field label={`Amount (${symbol})`}>
                <input inputMode="decimal" value={fundAmount} onChange={(e) => setFundAmount(e.target.value)} />
              </Field>
            </div>
            <ol className="steps">
              {(Object.keys(FUNDING_LABELS) as Array<keyof typeof FUNDING_LABELS>).map((s) => (
                <li key={s} className={`step ${fundingState(s)}`}>
                  <span className="step-mark" aria-hidden="true" />
                  {FUNDING_LABELS[s]}
                  <span className="step-state">{{ done: 'done', active: 'in progress', failed: 'stopped here', todo: '' }[fundingState(s)]}</span>
                </li>
              ))}
            </ol>
            <div className="row">
              <button disabled={fund.busy || !state} onClick={() => void doFund()}>
                Run the four steps
              </button>
              {fundFailed && !fund.busy ? (
                <button className="quiet" onClick={() => void doFund(fundFailed)}>
                  Continue from the stopped step
                </button>
              ) : null}
              {signer && token ? (
                <button
                  className="quiet"
                  disabled={fund.busy}
                  onClick={() =>
                    fund.run(async () => {
                      const v = await readUnderlyingBalance(clients, token.underlying, signer.address);
                      return `Your wallet holds ${formatAmount(v, decimals)} plain test USDC (not yet wrapped).`;
                    })
                  }
                >
                  Check plain balance
                </button>
              ) : null}
            </div>
            <Status action={fund} />
          </>
        ) : (
          <p className="muted">This purse pays in another token than the demo cUSDC, so the demo funding steps do not apply. Send its token to the purse address.</p>
        )}
      </Card>

      <Card
        title="4. Purse balance"
        aside={
          <button disabled={balance.busy || !state} onClick={() => void shareAndDecrypt()}>
            Share and decrypt
          </button>
        }
      >
        {state ? (
          <p>
            On chain: <Handle value={state.balance} /> · Decrypted here: <Secret handle={state.balance} /> {symbol}
          </p>
        ) : (
          <p className="muted">Load a purse to see its balance handle.</p>
        )}
        <p className="hint">
          The token gives the balance a new ciphertext with every transfer, and the owner has to be let onto each new one: after the balance has moved, reading it
          costs one transaction (<code>shareBalance</code>) before the decryption.
        </p>
        <Status action={balance} />
      </Card>

      <Card
        title="5. Agents"
        aside={
          <button disabled={decrypt.busy || !state} onClick={() => void decryptAll()}>
            Decrypt
          </button>
        }
      >
        <Status action={decrypt} />
        {state && state.agents.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Agent</th>
                  <th>State</th>
                  <th>Period</th>
                  <th className="num">Cap</th>
                  <th className="num">Budget</th>
                  <th className="num">Spent</th>
                  <th className="num">Strikes</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {state.agents.map((a) => (
                  <tr key={a.address}>
                    <td>
                      <Addr value={a.address} />
                    </td>
                    <td>{a.active ? 'active' : 'revoked'}</td>
                    <td title={`Current period started ${formatTime(a.periodStart)}`}>{formatDuration(a.period)}</td>
                    <td className="num">
                      <Secret handle={a.cap} />
                    </td>
                    <td className="num">
                      <Secret handle={a.budget} />
                    </td>
                    <td className="num">
                      <Secret handle={a.spent} />
                      {a.periodStart + a.period <= nowSeconds ? <span className="hint" title="The period has ended. The counter resets with the agent's next payment."> *</span> : null}
                    </td>
                    <td className="num">
                      <Secret handle={a.strikes} count />
                    </td>
                    <td className="actions">
                      <button className="quiet" disabled={agentRow.busy} onClick={() => void rowAction('Strikes cleared.', (n) => purseLib.clearStrikes(clients, n.signer, n.purse, a.address))}>
                        Clear strikes
                      </button>
                      {a.active ? (
                        <button className="quiet danger" disabled={agentRow.busy} onClick={() => void rowAction('Agent revoked.', (n) => purseLib.revokeAgent(clients, n.signer, n.purse, a.address))}>
                          Revoke
                        </button>
                      ) : null}
                      <button
                        className="quiet"
                        onClick={() => {
                          setAgentAddress(a.address);
                          setPeriodValue(String(a.period % 86400 === 0 ? a.period / 86400 : a.period % 3600 === 0 ? a.period / 3600 : Math.max(1, Math.round(a.period / 60))));
                          setPeriodUnit(a.period % 86400 === 0 ? 'days' : a.period % 3600 === 0 ? 'hours' : 'minutes');
                        }}
                      >
                        Edit
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">No agent yet.</p>
        )}
        <p className="hint">
          * The period has ended; the spent counter shows the old period until the agent pays again. An agent is locked when its strikes reach{' '}
          {state ? state.maxStrikes.toString() : 'the limit'}.
        </p>
        <Status action={agentRow} />

        <h4>Add an agent or replace its limits</h4>
        <div className="row">
          <Field label="Agent address" hint="For a burner agent, copy it from the Agent tab.">
            <input className="wide" placeholder="0x…" value={agentAddress} onChange={(e) => setAgentAddress(e.target.value)} spellCheck={false} />
          </Field>
          <Field label={`Cap per payment (${symbol})`}>
            <input inputMode="decimal" value={cap} onChange={(e) => setCap(e.target.value)} />
          </Field>
          <Field label={`Budget per period (${symbol})`}>
            <input inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} />
          </Field>
          <Field label="Period">
            <DurationInput value={periodValue} unit={periodUnit} onValue={setPeriodValue} onUnit={setPeriodUnit} />
          </Field>
        </div>
        <button disabled={agentForm.busy} onClick={() => void submitAgent()}>
          Encrypt and set agent
        </button>
        <Status action={agentForm} />
      </Card>

      <Card title="6. Payees and policy">
        <h4>Payee threshold</h4>
        <p className="muted">
          A payment to an unknown payee goes out at once up to this amount and is held above it. {state ? (
            <>
              Current: <Secret handle={state.payeeThreshold} /> {symbol}.{' '}
            </>
          ) : null}
          A new purse starts at zero: every payment to an unknown payee is held.
        </p>
        <div className="row">
          <Field label={`Threshold (${symbol})`}>
            <input inputMode="decimal" value={thresholdText} onChange={(e) => setThresholdText(e.target.value)} />
          </Field>
          <button
            disabled={threshold.busy}
            onClick={() =>
              threshold.run(async (say) => {
                const n = need();
                await purseLib.setPayeeThreshold(clients, n.signer, n.purse, amount(thresholdText), stepNote(say));
                await app.reload();
                return 'The threshold is set, encrypted.';
              })
            }
          >
            Encrypt and set
          </button>
        </div>
        <Status action={threshold} />

        <h4>Trusted payees</h4>
        {trusted.length > 0 ? (
          <ul className="plain">
            {trusted.map((p) => (
              <li key={p}>
                <Addr value={p} full />{' '}
                <button className="quiet" disabled={trust.busy} onClick={() => void rowAction('Payee is no longer trusted.', (n) => purseLib.setTrustedPayee(clients, n.signer, n.purse, p, false), trust)}>
                  Untrust
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">None found in the event history that was read.</p>
        )}
        <div className="row">
          <Field label="Payee address">
            <input className="wide" placeholder="0x…" value={payee} onChange={(e) => setPayee(e.target.value)} spellCheck={false} />
          </Field>
          <button disabled={trust.busy} onClick={() => void rowAction('Payee trusted: payments to it are never held.', (n) => purseLib.setTrustedPayee(clients, n.signer, n.purse, parseAddress(payee, 'payee address'), true), trust)}>
            Trust
          </button>
          <button className="quiet" disabled={trust.busy} onClick={() => void rowAction('Payee is no longer trusted.', (n) => purseLib.setTrustedPayee(clients, n.signer, n.purse, parseAddress(payee, 'payee address'), false), trust)}>
            Untrust
          </button>
          <button
            className="quiet"
            disabled={trust.busy}
            onClick={() =>
              trust.run(async () => {
                if (!purse) throw new PlainError('Load a purse first.');
                const p = parseAddress(payee, 'payee address');
                return (await purseLib.isTrustedPayee(clients, purse, p)) ? `${p} is trusted.` : `${p} is not trusted.`;
              })
            }
          >
            Check
          </button>
        </div>
        <Status action={trust} />

        <h4>Auditor, veto window, strike limit</h4>
        <div className="row">
          <Field label="Auditor address" hint="May decrypt every limit and counter. Leave empty to remove.">
            <input className="wide" placeholder="0x…" value={auditor} onChange={(e) => setAuditor(e.target.value)} spellCheck={false} />
          </Field>
          <button
            disabled={settings.busy}
            onClick={() =>
              void rowAction('Auditor set.', (n) => purseLib.setAuditor(clients, n.signer, n.purse, auditor.trim() ? parseAddress(auditor, 'auditor address') : (`0x${'00'.repeat(20)}` as Address)), settings)
            }
          >
            Set auditor
          </button>
        </div>
        <div className="row">
          <Field label="Veto window">
            <DurationInput value={newVetoValue} unit={newVetoUnit} onValue={setNewVetoValue} onUnit={setNewVetoUnit} units={['seconds', 'minutes', 'hours']} />
          </Field>
          <button
            disabled={settings.busy}
            onClick={() =>
              void rowAction(
                'Veto window set. It applies to holds opened from now on.',
                (n) => purseLib.setVetoWindow(clients, n.signer, n.purse, /^0+$/.test(newVetoValue.trim()) ? 0 : parsePositiveInt(newVetoValue, 'The veto window') * UNITS[newVetoUnit]),
                settings,
              )
            }
          >
            Set veto window
          </button>
          <Field label="Max strikes">
            <input inputMode="numeric" value={newStrikes} onChange={(e) => setNewStrikes(e.target.value)} />
          </Field>
          <button disabled={settings.busy} onClick={() => void rowAction('Strike limit set.', (n) => purseLib.setMaxStrikes(clients, n.signer, n.purse, BigInt(parsePositiveInt(newStrikes, 'Max strikes'))), settings)}>
            Set max strikes
          </button>
        </div>
        <Status action={settings} />
      </Card>

      <Card title="7. Held payments">
        {state && state.holds.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Agent</th>
                  <th>Payee</th>
                  <th>Release time</th>
                  <th>State</th>
                  <th className="num">Amount</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {[...state.holds].reverse().map((h) => (
                  <tr key={h.id.toString()}>
                    <td>{h.id.toString()}</td>
                    <td>
                      <Addr value={h.agent} />
                    </td>
                    <td>
                      <Addr value={h.payee} />
                    </td>
                    <td>{formatTime(h.releaseAt)}</td>
                    <td>{h.state === 'pending' ? (h.releaseAt <= nowSeconds ? 'pending, due' : 'pending') : h.state}</td>
                    <td className="num">
                      <Secret handle={h.amount} />
                    </td>
                    <td className="actions">
                      {h.state === 'pending' ? (
                        <>
                          <button className="quiet danger" disabled={holds.busy} onClick={() => void rowAction(`Hold ${h.id} vetoed. Nothing goes to the payee.`, (n) => purseLib.vetoHold(clients, n.signer, n.purse, h.id), holds)}>
                            Veto
                          </button>
                          <button className="quiet" disabled={holds.busy} onClick={() => void rowAction(`Hold ${h.id} released to the payee.`, (n) => purseLib.releaseHold(clients, n.signer, n.purse, h.id), holds)}>
                            Release
                          </button>
                        </>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">No hold yet.</p>
        )}
        <p className="hint">
          Every payment to an unknown payee opens a hold, also when it holds zero: the chain cannot tell the two apart. Press Decrypt (section 5) to see which holds carry money.
        </p>
        <Status action={holds} />
      </Card>

      <Card title="8. Withdraw">
        <div className="row">
          <Field label="To" hint="Empty = the connected account.">
            <input className="wide" placeholder={signer?.address ?? '0x…'} value={withdrawTo} onChange={(e) => setWithdrawTo(e.target.value)} spellCheck={false} />
          </Field>
          <Field label={`Amount (${symbol})`}>
            <input inputMode="decimal" value={withdrawAmount} onChange={(e) => setWithdrawAmount(e.target.value)} />
          </Field>
          <button
            disabled={withdraw.busy}
            onClick={() =>
              withdraw.run(async (say) => {
                const n = need();
                const to = withdrawTo.trim() ? parseAddress(withdrawTo, 'receiving address') : n.signer.address;
                const value = amount(withdrawAmount);
                await purseLib.withdraw(clients, n.signer, n.purse, to, value, stepNote(say));
                await app.reload();
                return `Withdrawal sent to ${to}. If the purse held less than ${formatAmount(value, decimals)}, nothing moved; check the balance.`;
              })
            }
          >
            Encrypt and withdraw
          </button>
        </div>
        <Status action={withdraw} />
      </Card>
    </div>
  );
}
