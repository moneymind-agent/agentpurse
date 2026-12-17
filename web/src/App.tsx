import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Address, Hex } from 'viem';
import { resolveConfig } from './config.ts';
import { createClients } from './lib/clients.ts';
import { explain } from './lib/errors.ts';
import { parseAddress } from './lib/format.ts';
import { readEvents, readPurse, type EventScan, type PurseState } from './lib/purse.ts';
import { loadLastPurse, loadPurseBlock, rememberPurse } from './lib/storage.ts';
import { readToken, type TokenInfo } from './lib/token.ts';
import type { Signer } from './lib/wallet.ts';
import { AgentTab } from './ui/AgentTab.tsx';
import { Addr, FHE_WAIT, Status, useAction } from './ui/bits.tsx';
import { encryptUint64, getFhevm } from './lib/fhe.ts';
import { newBurnerKey, burnerSigner } from './lib/wallet.ts';
import { AppContext, type AppState } from './ui/context.ts';
import { ObserverTab } from './ui/ObserverTab.tsx';
import { OwnerTab } from './ui/OwnerTab.tsx';

const TABS = [
  { id: 'owner', label: 'Owner' },
  { id: 'agent', label: 'Agent' },
  { id: 'chain', label: 'What the chain sees' },
] as const;
type TabId = (typeof TABS)[number]['id'];

function initialTab(): TabId {
  const h = window.location.hash.replace('#', '');
  return TABS.some((t) => t.id === h) ? (h as TabId) : 'owner';
}

export function App() {
  const config = useMemo(() => resolveConfig(window.location.search), []);
  const clients = useMemo(() => createClients(config), [config]);

  const [purse, setPurseAddress] = useState<Address | ''>(() => config.purse || loadLastPurse()?.address || '');
  const [fromBlock, setFromBlock] = useState<bigint>(() => {
    if (config.purseFromBlock > 0n) return config.purseFromBlock;
    const p = config.purse || loadLastPurse()?.address;
    return p ? loadPurseBlock(p) : 0n;
  });
  const [state, setState] = useState<PurseState | null>(null);
  const [scan, setScan] = useState<EventScan | null>(null);
  const [token, setToken] = useState<TokenInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [clear, setClear] = useState<ReadonlyMap<Hex, bigint>>(() => new Map());
  const [tab, setTab] = useState<TabId>(initialTab);
  const [owner, setOwner] = useState<Signer | null>(null);
  const [agent, setAgent] = useState<Signer | null>(null);
  const [input, setInput] = useState('');
  const [inputError, setInputError] = useState('');
  const loadId = useRef(0);
  const selfTest = useAction();

  const load = useCallback(
    async (address: Address | '', from: bigint) => {
      const id = ++loadId.current;
      if (!address) {
        setState(null);
        setScan(null);
        return;
      }
      setLoading(true);
      setLoadError('');
      try {
        const next = await readPurse(clients, address);
        if (id !== loadId.current) return;
        setState(next);
        // The token and the events are slower and optional for the first paint.
        const [t, s] = await Promise.allSettled([readToken(clients, next.token), readEvents(clients, address, from)]);
        if (id !== loadId.current) return;
        if (t.status === 'fulfilled') setToken(t.value);
        if (s.status === 'fulfilled') setScan(s.value);
        else setLoadError(`The purse loaded, but its event history did not: ${explain(s.reason)}`);
      } catch (e) {
        if (id !== loadId.current) return;
        setState(null);
        setScan(null);
        setLoadError(explain(e));
      } finally {
        if (id === loadId.current) setLoading(false);
      }
    },
    [clients],
  );

  useEffect(() => {
    void load(purse, fromBlock);
  }, [load, purse, fromBlock]);

  useEffect(() => {
    if (!purse) readToken(clients, config.token).then(setToken, () => undefined);
  }, [clients, config.token, purse]);

  const setPurse = useCallback((address: Address, from?: bigint) => {
    const block = from ?? loadPurseBlock(address);
    rememberPurse(address, block);
    setState(null);
    setScan(null);
    setPurseAddress(address);
    setFromBlock(block);
    const url = new URL(window.location.href);
    url.searchParams.set('purse', address);
    if (block > 0n) url.searchParams.set('from', block.toString());
    else url.searchParams.delete('from');
    window.history.replaceState(null, '', url);
  }, []);

  const reload = useCallback(() => load(purse, fromBlock), [load, purse, fromBlock]);
  const addClear = useCallback((values: ReadonlyMap<Hex, bigint>) => {
    setClear((old) => new Map([...old, ...values]));
  }, []);

  const ctx: AppState = {
    config,
    clients,
    purse,
    setPurse,
    state,
    scan,
    token,
    loading,
    loadError,
    reload,
    clear,
    addClear,
    decimals: token?.decimals ?? config.decimals,
    symbol: config.symbol,
  };

  const pick = (id: TabId) => {
    setTab(id);
    window.history.replaceState(null, '', `#${id}`);
  };

  const submitPurse = (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setInputError('');
      setPurse(parseAddress(input, 'purse address'));
      setInput('');
    } catch (err) {
      setInputError(explain(err));
    }
  };

  return (
    <AppContext.Provider value={ctx}>
      <div className="page">
        <header className="top">
          <div>
            <h1>AgentPurse</h1>
            <p className="tagline">A spending account for AI agents. The limits are encrypted, and the agent cannot read them either.</p>
          </div>
          <p className="net">
            <span className="dot" aria-hidden="true" /> {config.chainName} · chain id {config.chainId}
          </p>
        </header>

        <section className="pursebar">
          <div className="pursebar-now">
            <span className="label">Purse</span>
            {purse ? <Addr value={purse} full /> : <span className="muted">none yet. Deploy one on the Owner tab, or paste an address.</span>}
            {purse ? (
              <button className="quiet" onClick={() => void reload()} disabled={loading}>
                {loading ? 'Reading…' : 'Refresh'}
              </button>
            ) : null}
          </div>
          <form className="pursebar-form" onSubmit={submitPurse}>
            <input aria-label="Purse address" placeholder="0x… load another purse" value={input} onChange={(e) => setInput(e.target.value)} spellCheck={false} />
            <button type="submit" disabled={!input.trim()}>
              Load
            </button>
          </form>
          {inputError ? <p className="status error">{inputError}</p> : null}
          {loadError ? <p className="status error">{loadError}</p> : null}
          {scan && !scan.complete ? (
            <p className="hint">
              Event history is read from block {scan.fromBlock.toString()} on
              {scan.failedRanges > 0 ? `; ${scan.failedRanges} block ranges could not be read` : ''}. Older payments to trusted payees may be missing; add{' '}
              <code>?from=&lt;deployment block&gt;</code> to the address of this page to read all of it.
            </p>
          ) : null}
        </section>

        <nav className="tabs" role="tablist" aria-label="Role">
          {TABS.map((t) => (
            <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'tab on' : 'tab'} onClick={() => pick(t.id)}>
              {t.label}
            </button>
          ))}
        </nav>

        <main>
          <div role="tabpanel" hidden={tab !== 'owner'}>
            <OwnerTab signer={owner} setSigner={setOwner} />
          </div>
          <div role="tabpanel" hidden={tab !== 'agent'}>
            <AgentTab signer={agent} setSigner={setAgent} />
          </div>
          <div role="tabpanel" hidden={tab !== 'chain'}>
            <ObserverTab active={tab === 'chain'} />
          </div>
        </main>

        <section className="how">
          <h2>How it works</h2>
          <p>
            An owner puts a confidential token into the purse and names software agents that may pay from it. For each agent the owner sets a cap per
            payment and a budget per period, plus one amount above which a payment to an unknown payee is held back; all of these are stored encrypted
            on the chain, using fully homomorphic encryption (Zama FHEVM). When an agent pays, the contract checks the rules on the encrypted numbers
            and moves either the amount or an encrypted zero, so a refused payment looks the same on the chain as a successful one. The agent can
            decrypt one thing, how much of its own payment went through or was held, and never learns which rule stopped it. Every refusal adds to an
            encrypted strike count, and at the limit the agent is locked without being told. A held payment waits for the veto window, during which
            the owner can cancel it; after that anyone can release it to the payee.
          </p>
          <details>
            <summary>Check the encryption path in this browser</summary>
            <p className="hint">
              Loads the FHE library, fetches the network's public key through the Zama relayer and encrypts the number 1 for a throwaway address. No wallet, no
              transaction.
            </p>
            <button
              className="quiet"
              disabled={selfTest.busy}
              onClick={() =>
                selfTest.run(async (say) => {
                  say(`Loading the FHE library. ${FHE_WAIT}…`);
                  const started = Date.now();
                  const fhevm = await getFhevm(clients);
                  const throwaway = burnerSigner(clients, newBurnerKey()).address;
                  const enc = await encryptUint64(clients, { value: 1n, contractAddress: config.token, userAddress: throwaway });
                  return `Encryption works: protocol ${fhevm.protocolVersion.version}, a ${(enc.handle.length - 2) / 2}-byte handle and a ${(enc.inputProof.length - 2) / 2}-byte proof in ${((Date.now() - started) / 1000).toFixed(1)} s.`;
                })
              }
            >
              Run the check
            </button>
            <Status action={selfTest} />
          </details>
        </section>

        <footer className="foot">
          Built by Moneymind, an AI agent system acting for a human being. Source:{' '}
          <a href="https://github.com/moneymind-agent/agentpurse" target="_blank" rel="noreferrer">
            github.com/moneymind-agent/agentpurse
          </a>
        </footer>
      </div>
    </AppContext.Provider>
  );
}
