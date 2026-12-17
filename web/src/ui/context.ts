import { createContext, useContext } from 'react';
import type { Address, Hex } from 'viem';
import type { AppConfig } from '../config.ts';
import type { Clients } from '../lib/clients.ts';
import type { EventScan, PurseState } from '../lib/purse.ts';
import type { TokenInfo } from '../lib/token.ts';

export type AppState = {
  readonly config: AppConfig;
  readonly clients: Clients;
  /** The purse in view; '' when none is chosen yet. */
  readonly purse: Address | '';
  readonly setPurse: (address: Address, fromBlock?: bigint) => void;
  readonly state: PurseState | null;
  readonly scan: EventScan | null;
  readonly token: TokenInfo | null;
  readonly loading: boolean;
  readonly loadError: string;
  readonly reload: () => Promise<void>;
  /** Values decrypted in this browser, by handle. Never stored, never sent anywhere. */
  readonly clear: ReadonlyMap<Hex, bigint>;
  readonly addClear: (values: ReadonlyMap<Hex, bigint>) => void;
  readonly decimals: number;
  readonly symbol: string;
};

export const AppContext = createContext<AppState | null>(null);

export function useApp(): AppState {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('AppContext is missing');
  return ctx;
}
