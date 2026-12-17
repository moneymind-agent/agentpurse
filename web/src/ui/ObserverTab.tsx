import { useEffect, useMemo, useState } from 'react';
import type { Hex } from 'viem';
import { explain } from '../lib/errors.ts';
import { formatAmount, formatDuration, formatTime } from '../lib/format.ts';
import { NO_HOLD, trustedPayeesOf, type PurseEvent } from '../lib/purse.ts';
import { readRecentTransfers, type TokenTransfer } from '../lib/token.ts';
import { Addr, Card, Handle, Tx } from './bits.tsx';
import { useApp } from './context.ts';

type Row = { what: string; handle: Hex; readers: string; count?: boolean };

function isHandle(v: unknown): v is Hex {
  return typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v);
}

function EventArgs({ event }: { event: PurseEvent }) {
  const parts = Object.entries(event.args).map(([key, value]) => {
    let shown: React.ReactNode;
    if (isHandle(value)) shown = <Handle value={value} />;
    else if (typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value)) shown = <Addr value={value} />;
    else if (typeof value === 'bigint') shown = value === NO_HOLD ? 'none' : value.toString();
    else shown = String(value);
    return (
      <span key={key} className="arg">
        <span className="muted">{key}</span> {shown}
      </span>
    );
  });
  return <>{parts.length > 0 ? parts : <span className="muted">no data</span>}</>;
}

export function ObserverTab({ active }: { active: boolean }) {
  const { clients, config, state, scan, clear, decimals, symbol, token } = useApp();
  const [transfers, setTransfers] = useState<TokenTransfer[] | null>(null);
  const [transfersError, setTransfersError] = useState('');

  // Live proof that needs no purse: the token's latest transfers, as any node serves them.
  useEffect(() => {
    if (!active || transfers) return;
    let gone = false;
    readRecentTransfers(clients, state?.token ?? config.token).then(
      (t) => !gone && setTransfers(t.slice(0, 12)),
      (e) => !gone && setTransfersError(explain(e)),
    );
    return () => {
      gone = true;
    };
  }, [active, clients, config.token, state?.token, transfers]);

  const rows = useMemo<Row[]>(() => {
    if (!state) return [];
    const out: Row[] = [
      { what: 'Purse balance', handle: state.balance, readers: 'owner and auditor, after shareBalance' },
      { what: 'Payee threshold', handle: state.payeeThreshold, readers: 'owner, auditor' },
    ];
    state.agents.forEach((a, i) => {
      const n = `Agent ${i + 1}`;
      out.push(
        { what: `${n}: cap per payment`, handle: a.cap, readers: 'owner, auditor' },
        { what: `${n}: budget per period`, handle: a.budget, readers: 'owner, auditor' },
        { what: `${n}: spent this period`, handle: a.spent, readers: 'owner, auditor' },
        { what: `${n}: strikes`, handle: a.strikes, readers: 'owner, auditor', count: true },
      );
    });
    for (const h of state.holds) out.push({ what: `Hold ${h.id}: amount`, handle: h.amount, readers: 'owner, the paying agent, auditor' });
    for (const e of scan?.events ?? []) {
      if (e.name !== 'Payment') continue;
      const tag = `Payment in block ${e.blockNumber}`;
      out.push(
        { what: `${tag}: sent at once`, handle: e.args.sent as Hex, readers: 'the paying agent, owner, auditor' },
        { what: `${tag}: held`, handle: e.args.held as Hex, readers: 'the paying agent, owner, auditor' },
      );
    }
    return out;
  }, [state, scan]);

  const known = rows.filter((r) => clear.has(r.handle)).length;
  const trusted = scan ? trustedPayeesOf(scan.events) : [];

  return (
    <div className="stack">
      <Card title="What anyone can read">
        <p className="muted">
          This tab uses no wallet and no key. It reads the public RPC ({new URL(config.rpcUrl).host}) like any observer, indexer or competitor would, and shows everything it
          gets.
        </p>
        {state ? (
          <dl className="facts">
            <dt>Purse</dt>
            <dd>
              <Addr value={state.address} full />
            </dd>
            <dt>Owner</dt>
            <dd>
              <Addr value={state.owner} full />
            </dd>
            <dt>Auditor</dt>
            <dd>
              <Addr value={state.auditor} full />
            </dd>
            <dt>Token</dt>
            <dd>
              <Addr value={state.token} full /> {token ? `(${token.symbol})` : ''}
            </dd>
            <dt>Veto window</dt>
            <dd>{formatDuration(state.vetoWindow)}</dd>
            <dt>Strike limit</dt>
            <dd>{state.maxStrikes.toString()}</dd>
            <dt>Agents</dt>
            <dd>
              {state.agents.length === 0
                ? 'none'
                : state.agents.map((a, i) => (
                    <span key={a.address} className="arg">
                      {i + 1}. <Addr value={a.address} /> {a.active ? 'active' : 'revoked'}, period {formatDuration(a.period)}
                    </span>
                  ))}
            </dd>
            <dt>Trusted payees</dt>
            <dd>
              {trusted.length === 0
                ? 'none in the history read'
                : trusted.map((p) => (
                    <span key={p} className="arg">
                      <Addr value={p} />
                    </span>
                  ))}
            </dd>
            <dt>Read at block</dt>
            <dd>{state.blockNumber.toString()}</dd>
          </dl>
        ) : (
          <p className="muted">No purse is loaded yet. The token section below already shows live chain data.</p>
        )}
      </Card>

      <Card title="Side by side: the chain, and the people with the key">
        <p className="muted">
          Left: what the chain stores for each number, a 32-byte handle that points to a ciphertext. Right: the number itself, shown only if the owner or an agent has decrypted
          it in this same browser tab ({known} of {rows.length} so far). An observer never gets the right column.
        </p>
        {rows.length > 0 ? (
          <div className="table-wrap">
            <table className="sbs">
              <thead>
                <tr>
                  <th>Number</th>
                  <th>What the chain sees</th>
                  <th>Who can decrypt</th>
                  <th className="num">What they see</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const v = clear.get(r.handle);
                  return (
                    <tr key={`${r.what}-${i}`}>
                      <td>{r.what}</td>
                      <td>
                        <Handle value={r.handle} />
                      </td>
                      <td className="muted">{r.readers}</td>
                      <td className="num">
                        {BigInt(r.handle) === 0n ? (
                          <span className="muted">not set</span>
                        ) : v === undefined ? (
                          <span className="locked">hidden</span>
                        ) : (
                          <span className="clear">{r.count ? v.toString() : `${formatAmount(v, decimals)} ${symbol}`}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">Load a purse to fill this table.</p>
        )}
        <p className="hint">
          Handles change whenever a value is written, also when the value stays the same, and a refused payment produces handles just like a successful one. Counting or comparing
          handles tells an observer nothing about the amounts.
        </p>
      </Card>

      <Card title="Event log of the purse">
        {scan && scan.events.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Block</th>
                  <th>Event</th>
                  <th>Data on chain</th>
                  <th>Tx</th>
                </tr>
              </thead>
              <tbody>
                {[...scan.events].reverse().map((e) => (
                  <tr key={`${e.transactionHash}-${e.logIndex}`}>
                    <td>{e.timestamp ? formatTime(e.timestamp) : '—'}</td>
                    <td>{e.blockNumber.toString()}</td>
                    <td>{e.name}</td>
                    <td className="args">
                      <EventArgs event={e} />
                    </td>
                    <td>
                      <Tx hash={e.transactionHash} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">{state ? 'No event in the block range that was read.' : 'Load a purse to read its events.'}</p>
        )}
        {scan ? (
          <p className="hint">
            Blocks {scan.fromBlock.toString()} to {scan.toBlock.toString()}, read from {new URL(config.logsRpcUrl).host}.
          </p>
        ) : null}
      </Card>

      <Card title={`The token itself: latest ${symbol} transfers by anyone`}>
        <p className="muted">Sender and receiver are public. The amount is a handle here too.</p>
        {transfersError ? <p className="status error">{transfersError}</p> : null}
        {transfers && transfers.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Block</th>
                  <th>From</th>
                  <th>To</th>
                  <th>Amount on chain</th>
                  <th>Tx</th>
                </tr>
              </thead>
              <tbody>
                {transfers.map((t) => (
                  <tr key={`${t.transactionHash}-${t.amount}`}>
                    <td>{t.blockNumber.toString()}</td>
                    <td>{BigInt(t.from) === 0n ? <span className="muted">newly wrapped</span> : <Addr value={t.from} />}</td>
                    <td>
                      <Addr value={t.to} />
                    </td>
                    <td>
                      <Handle value={t.amount} />
                    </td>
                    <td>
                      <Tx hash={t.transactionHash} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : transfers ? (
          <p className="muted">No transfer in the last 5000 blocks.</p>
        ) : transfersError ? null : (
          <p className="muted">Reading…</p>
        )}
      </Card>
    </div>
  );
}
