import { formatUnits, getAddress, isAddress, parseUnits, type Address, type Hex } from 'viem';

/** Parses a whole-unit amount ("12.5") into token base units. Throws a sentence on bad input. */
export function parseAmount(text: string, decimals: number): bigint {
  const t = text.trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error('Enter an amount as a number, for example 25 or 12.50.');
  const fraction = t.split('.')[1] ?? '';
  if (fraction.length > decimals) throw new Error(`An amount has at most ${decimals} decimal places.`);
  const value = parseUnits(t, decimals);
  if (value > 0xffff_ffff_ffff_ffffn) throw new Error('This amount is larger than the token can hold.');
  return value;
}

export function formatAmount(value: bigint, decimals: number): string {
  const s = formatUnits(value, decimals);
  const [whole = '0', fraction = ''] = s.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${grouped}.${fraction.padEnd(2, '0')}`;
}

export function parseAddress(text: string, what = 'address'): Address {
  const t = text.trim();
  if (!isAddress(t, { strict: false })) throw new Error(`The ${what} is not a valid address (0x followed by 40 hex characters).`);
  return getAddress(t);
}

export function parsePositiveInt(text: string, what: string): number {
  const t = text.trim();
  if (!/^\d+$/.test(t) || Number(t) <= 0 || !Number.isSafeInteger(Number(t))) throw new Error(`${what} must be a whole number above zero.`);
  return Number(t);
}

export function shortAddress(a: string): string {
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

export function shortHandle(h: Hex): string {
  return `${h.slice(0, 10)}…${h.slice(-6)}`;
}

export function formatTime(seconds: number | bigint): string {
  const d = new Date(Number(seconds) * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function formatDuration(seconds: number): string {
  if (seconds % 86400 === 0) return seconds === 86400 ? '1 day' : `${seconds / 86400} days`;
  if (seconds % 3600 === 0) return seconds === 3600 ? '1 hour' : `${seconds / 3600} hours`;
  if (seconds % 60 === 0) return seconds === 60 ? '1 minute' : `${seconds / 60} minutes`;
  return `${seconds} seconds`;
}
