import type { MemberSnapshot } from './snapshot';

export type DemoProfile = 'credit-union' | 'crypto';
const asOf = '2026-11-30T18:00:00Z';

export const demos = {
  'credit-union': {
    version: 1, institution: 'Cedar Valley Demo CU', asOf,
    positions: [
      { id: 'checking', label: 'Everyday checking', kind: 'deposit', asset: 'USD', network: null, balance: '1840.25' },
      { id: 'savings', label: 'Share savings', kind: 'deposit', asset: 'USD', network: null, balance: '6250.00' },
      { id: 'btc', label: 'Linked wallet', kind: 'wallet', asset: 'BTC', network: 'Bitcoin', balance: '0.01840000' },
    ],
    activity: [
      { positionId: 'checking', description: 'Grocery purchase', date: '2026-11-30T16:20:00Z', change: '-64.75' },
      { positionId: 'savings', description: 'Savings contribution', date: '2026-11-29T10:00:00Z', change: '125.00' },
    ],
  },
  crypto: {
    version: 1, institution: 'Juniper Demo Treasury', asOf,
    positions: [
      { id: 'btc', label: 'Cold storage', kind: 'wallet', asset: 'BTC', network: 'Bitcoin', balance: '0.07500000' },
      { id: 'usdc', label: 'Operating wallet', kind: 'wallet', asset: 'USDC', network: 'Base', balance: '845.250000' },
    ],
    activity: [
      { positionId: 'usdc', description: 'Invoice receipt', date: '2026-11-30T17:05:00Z', change: '250.000000' },
      { positionId: 'btc', description: 'Transfer into cold storage', date: '2026-11-28T09:00:00Z', change: '0.01500000' },
    ],
  },
} satisfies Record<DemoProfile, MemberSnapshot>;
export function getDemo(profile: string): MemberSnapshot | undefined {
  if (profile === 'credit-union' || profile === 'crypto') return demos[profile];
}
