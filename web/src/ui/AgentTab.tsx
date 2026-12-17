import { useCallback, useEffect, useMemo, useState } from 'react';
import { formatEther, type Hex } from 'viem';
import { PlainError } from '../lib/errors.ts';
import { DecryptSession, decryptTolerant } from '../lib/fhe.ts';
import { formatAmount, formatTime, parseAddress, parseAmount } from '../lib/format.ts';
import { describeOutcome, mergePayments, NO_HOLD, pay, paymentsOf, type PaymentEvent } from '../lib/purse.ts';
import { forgetBurnerKey, loadBurnerKey, loadPayments, rememberPayment, saveBurnerKey } from '../lib/storage.ts';
import { burnerSigner, connectInjected, newBurnerKey, type Signer } from '../lib/wallet.ts';
import { Addr, Card, DECRYPT_WAIT, FHE_WAIT, Field, Handle, Status, Tx, useAction } from './bits.tsx';
import { useApp } from './context.ts';

export function AgentTab({ signer, setSigner }: { signer: Signer | null; setSigner: (s: Signer | null) => void }) {
  const app = useApp();
  const { clients, config, purse, state, scan, clear, decimals, symbol } = app;
  const session = useMemo(() => (signer ? new DecryptSession(clients, signer.address, signer.typedData) : null), [clients, signer]);

  const account = useAction();
  const payAction = useAction();
  const decrypt = useAction();
  const [payee, setPayee] = useState('');
  const [amountText, setAmountText] = useState('');
  const [gas, setGas] = useState<bigint | null>(null);
  const [copied, setCopied] = useState(false);
  const [remembered, setRemembered] = useState<PaymentEvent[]>([]);

  // A burner key from earlier in this browser session comes back on reload.
  useEffect(() => {
    if (signer) return;
    const key = loadBurnerKey();
    if (key) setSigner(burnerSigner(clients, key));
  }, [clients, signer, setSigner]);

  const refreshGas = useCallback(async () => {
    if (!signer) return setGas(null);
    try {
      setGas(await clients.publicClient.getBalance({ address: signer.address }));
    } catch {
      setGas(null);
    }
  }, [clients, signer]);

  useEffect(() => {
    void refreshGas();
  }, [refreshGas, state]);

  useEffect(() => {
    setRemembered(signer && purse ? loadPayments(purse, signer.address) : []);
  }, [signer, purse]);

  const me = signer && state ? state.agents.find((a) => a.address.toLowerCase() === signer.address.toLowerCase()) : undefined;
  const payments = useMemo(
    () => (signer ? mergePayments(scan ? paymentsOf(scan.events) : [], remembered, state?.holds ?? [], signer.address) : []),
    [scan, remembered, state, signer],
  );

  const useBurner = () =>
    account.run(async () => {
      const key = loadBurnerKey() ?? newBurnerKey();
      saveBurnerKey(key);
      const s = burnerSigner(clients, key);
      setSigner(s);
      return `Burner agent ready: ${s.address}.`;
    });

  const submit = () =>
    payAction.run(async (say) => {
      if (!signer) throw new PlainError('Choose an agent account first.');
      if (!purse || !state) throw new PlainError('Load a purse first.');
      const to = parseAddress(payee, 'payee address');
      const value = parseAmount(amountText, decimals);
      const result = await pay(clients, signer, purse, to, value, (step) =>
        say(step === 'encrypt' ? `${FHE_WAIT}…` : signer.kind === 'burner' ? 'Sending the payment and waiting for the block…' : 'Confirm in the wallet, then wait for the block…'),
      );
      if (result.payment) {
        rememberPayment(purse, signer.address, result.payment);
        setRemembered(loadPayments(purse, signer.address));
      }
      await app.reload();
      return 'The payment transaction went through. That alone says nothing: press "Decrypt outcomes" to learn how much moved.';
    });

  const decryptOutcomes = () =>
    decrypt.run(async (say) => {
      if (!signer || !session) throw new PlainError('Choose an agent account first.');
      if (!purse) throw new PlainError('Load a purse first.');
      const handles: Hex[] = [];
      for (const p of payments) {
        if (p.sentKnown) handles.push(p.sent);
        handles.push(p.held);
      }
      if (handles.length === 0) return 'There is no payment to decrypt yet.';
      say(`${DECRYPT_WAIT}…`);
      const result = await decryptTolerant(session, purse, handles);
      app.addClear(result.values);
      return result.refused.length > 0 ? `Decrypted ${result.values.size} values; ${result.refused.length} were refused.` : `Decrypted ${result.values.size} values.`;
    });

  const fmt = { amount: (v: bigint) => `${formatAmount(v, decimals)} ${symbol}`, time: formatTime };

  return (
    <div className="stack">
      <Card title="1. Agent account">
        <p className="muted">
          An agent is software, so it does not need a wallet extension. A burner key is made in this browser and kept in this tab's session storage only: close the tab and
          it is gone. Do not send it anything of value.
        </p>
        {signer ? (
          <dl className="facts">
            <dt>Address</dt>
            <dd>
              <Addr value={signer.address} full />{' '}
              <button
                className="quiet"
                onClick={() => {
                  void navigator.clipboard?.writeText(signer.address).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  });
                }}
              >
                {copied ? 'Copied' : 'Copy'}
              </button>
            </dd>
            <dt>Kind</dt>
            <dd>{signer.kind === 'burner' ? 'burner key in this browser tab' : 'browser wallet'}</dd>
            <dt>Gas</dt>
            <dd>
              {gas === null ? 'unknown' : `${Number(formatEther(gas)).toFixed(5)} tBNB`}{' '}
              {gas === 0n ? <span className="warn">This address needs a little tBNB for gas before it can pay. Send some from any testnet wallet or a BNB testnet faucet.</span> : null}{' '}
              <button className="quiet" onClick={() => void refreshGas()}>
                Recheck
              </button>
            </dd>
            <dt>In the purse</dt>
            <dd>
              {!state
                ? 'no purse loaded'
                : me
                  ? me.active
                    ? 'registered and active'
                    : 'registered, but revoked by the owner'
                  : 'not registered. Give this address to the owner (Owner tab, section 5).'}
            </dd>
          </dl>
        ) : null}
        <div className="row">
          <button disabled={account.busy} onClick={() => void useBurner()}>
            {signer?.kind === 'burner' ? 'Burner key in use' : 'Use a burner key in this browser'}
          </button>
          <button
            className="quiet"
            disabled={account.busy}
            onClick={() =>
              account.run(async () => {
                const s = await connectInjected(clients);
                setSigner(s);
                return `Connected ${s.address}.`;
              })
            }
          >
            Use the browser wallet
          </button>
          {signer?.kind === 'burner' ? (
            <button
              className="quiet danger"
              disabled={account.busy}
              onClick={() => {
                if (window.confirm('Forget this burner key? Its address and any tBNB on it are lost.')) {
                  forgetBurnerKey();
                  setSigner(null);
                }
              }}
            >
              Forget burner key
            </button>
          ) : null}
        </div>
        <Status action={account} />
      </Card>

      <Card title="2. Pay">
        <p className="muted">
          The agent does not know its cap, its budget, the payee threshold or its strikes. It asks, and learns only what moved.
        </p>
        <div className="row">
          <Field label="Payee">
            <input className="wide" placeholder="0x…" value={payee} onChange={(e) => setPayee(e.target.value)} spellCheck={false} />
          </Field>
          <Field label={`Amount (${symbol})`}>
            <input inputMode="decimal" placeholder="25.00" value={amountText} onChange={(e) => setAmountText(e.target.value)} />
          </Field>
          <button disabled={payAction.busy} onClick={() => void submit()}>
            Encrypt and pay
          </button>
        </div>
        <Status action={payAction} />
      </Card>

      <Card
        title="3. My payments"
        aside={
          <button disabled={decrypt.busy || payments.length === 0} onClick={() => void decryptOutcomes()}>
            Decrypt outcomes
          </button>
        }
      >
        <Status action={decrypt} />
        {payments.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Payee</th>
                  <th>Tx</th>
                  <th>Sent (chain)</th>
                  <th>Held (chain)</th>
                  <th>Outcome</th>
                </tr>
              </thead>
              <tbody>
                {payments.map((p) => {
                  const sent = p.sentKnown ? clear.get(p.sent) : undefined;
                  const held = clear.get(p.held);
                  const hold = p.holdId === NO_HOLD ? undefined : state?.holds.find((h) => h.id === p.holdId);
                  let outcome: { kind: string; text: string };
                  if (p.sentKnown && sent !== undefined && held !== undefined) outcome = describeOutcome(sent, held, hold, fmt);
                  else if (!p.sentKnown && held !== undefined && held > 0n) outcome = describeOutcome(0n, held, hold, fmt);
                  else if (!p.sentKnown && held !== undefined) outcome = { kind: 'unknown', text: 'Nothing was held. What was sent at once is in an event this node no longer serves.' };
                  else outcome = { kind: 'unknown', text: 'Encrypted. Decrypt to see what moved.' };
                  return (
                    <tr key={`${p.transactionHash}-${p.holdId}-${p.held}`}>
                      <td>{p.timestamp ? formatTime(p.timestamp) : '—'}</td>
                      <td>
                        <Addr value={p.payee} />
                      </td>
                      <td>
                        <Tx hash={p.transactionHash} />
                      </td>
                      <td>{p.sentKnown ? <Handle value={p.sent} /> : <span className="muted">unknown</span>}</td>
                      <td>
                        <Handle value={p.held} />
                      </td>
                      <td className={`outcome ${outcome.kind}`}>{outcome.text}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">{signer ? 'This agent has no payment in the history that was read.' : 'Choose an agent account to see its payments.'}</p>
        )}
        <p className="hint">
          "Nothing moved" is all an agent gets when a payment is refused. Over the cap, over the budget, locked after too many strikes, or a purse that is short: the four
          cases are indistinguishable from here, and that is the point. Someone who takes over the agent cannot probe for the limits. Network: {config.chainName}.
        </p>
      </Card>
    </div>
  );
}
