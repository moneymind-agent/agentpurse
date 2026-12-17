import { useCallback, useRef, useState, type ReactNode } from 'react';
import type { Hex } from 'viem';
import { explain } from '../lib/errors.ts';
import { formatAmount, shortAddress, shortHandle } from '../lib/format.ts';
import { useApp } from './context.ts';

export const FHE_WAIT = 'Encrypting takes a few seconds';
export const DECRYPT_WAIT = 'Decrypting takes a few seconds; the wallet asks for one signature per session';

export type Action = {
  readonly busy: boolean;
  readonly note: string;
  readonly error: string;
  readonly done: string;
  /** Runs one task at a time; `say` updates the line under the button while it runs. */
  readonly run: (task: (say: (note: string) => void) => Promise<string | void>) => Promise<void>;
};

export function useAction(): Action {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const lock = useRef(false);
  const run = useCallback<Action['run']>(async (task) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setDone('');
    setNote('Working…');
    try {
      const result = await task(setNote);
      setDone(result || 'Done.');
    } catch (e) {
      console.error(e);
      setError(explain(e));
    } finally {
      lock.current = false;
      setBusy(false);
      setNote('');
    }
  }, []);
  return { busy, note, error, done, run };
}

export function Status({ action }: { action: Action }) {
  if (action.busy) {
    return (
      <p className="status pending" role="status">
        <span className="spinner" aria-hidden="true" /> {action.note}
      </p>
    );
  }
  if (action.error) {
    return (
      <p className="status error" role="alert">
        {action.error}
      </p>
    );
  }
  if (action.done) {
    return (
      <p className="status ok" role="status">
        {action.done}
      </p>
    );
  }
  return null;
}

export function Addr({ value, full = false }: { value: string; full?: boolean }) {
  const { config } = useApp();
  if (/^0x0{40}$/i.test(value)) return <span className="muted">none</span>;
  return (
    <a className="mono" href={`${config.explorerUrl}/address/${value}`} target="_blank" rel="noreferrer" title={value}>
      {full ? value : shortAddress(value)}
    </a>
  );
}

export function Tx({ hash }: { hash: string }) {
  const { config } = useApp();
  if (/^0x0{64}$/i.test(hash)) return <span className="muted">not found in the scan</span>;
  return (
    <a className="mono" href={`${config.explorerUrl}/tx/${hash}`} target="_blank" rel="noreferrer" title={hash}>
      {shortAddress(hash)}
    </a>
  );
}

/** A ciphertext handle as the chain shows it. */
export function Handle({ value }: { value: Hex }) {
  if (BigInt(value) === 0n) return <span className="muted">not set</span>;
  return (
    <span className="mono handle" title={`${value} (a pointer to a ciphertext; the value is not on the chain)`}>
      {shortHandle(value)}
    </span>
  );
}

/** A decrypted amount if this browser has it, otherwise a lock. `count` shows a plain number (strikes). */
export function Secret({ handle, count = false }: { handle: Hex; count?: boolean }) {
  const { clear, decimals } = useApp();
  if (BigInt(handle) === 0n) return <span className="muted">not set</span>;
  const v = clear.get(handle);
  if (v === undefined) return <span className="locked" title="Encrypted. Press Decrypt to read it.">encrypted</span>;
  return <span className="clear">{count ? v.toString() : formatAmount(v, decimals)}</span>;
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="label">{label}</span>
      {children}
      {hint ? <span className="hint">{hint}</span> : null}
    </label>
  );
}

export function Card({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="card">
      <header className="card-head">
        <h3>{title}</h3>
        {aside}
      </header>
      {children}
    </section>
  );
}

export const UNITS = { seconds: 1, minutes: 60, hours: 3600, days: 86400 } as const;
export type Unit = keyof typeof UNITS;

export function DurationInput(props: { value: string; unit: Unit; onValue: (v: string) => void; onUnit: (u: Unit) => void; units?: readonly Unit[] }) {
  const units = props.units ?? (['minutes', 'hours', 'days'] as const);
  return (
    <span className="duration">
      <input inputMode="numeric" value={props.value} onChange={(e) => props.onValue(e.target.value)} />
      <select value={props.unit} onChange={(e) => props.onUnit(e.target.value as Unit)}>
        {units.map((u) => (
          <option key={u} value={u}>
            {u}
          </option>
        ))}
      </select>
    </span>
  );
}
