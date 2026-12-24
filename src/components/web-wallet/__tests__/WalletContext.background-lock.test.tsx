/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';

const destroy = vi.fn();
const fakeWallet = {
  destroy,
  getTotalBalanceUSD: vi.fn().mockResolvedValue({ totalUsd: 0 }),
  getChains: vi.fn().mockReturnValue([]),
  deriveAddress: vi.fn(),
};

vi.mock('@/lib/wallet-sdk', () => ({
  Wallet: { fromSeed: vi.fn(async () => fakeWallet) },
}));
vi.mock('@/lib/web-wallet/client-crypto', () => ({
  encryptWithPassword: vi.fn(),
  decryptWithPassword: vi.fn(async () => 'seed words'),
}));
vi.mock('@/lib/web-wallet/migration', () => ({ ensureMigrated: vi.fn() }));
vi.mock('@/lib/web-wallet/wallet-registry', () => {
  const entry = { id: 'w1', encrypted: 'x', chains: [], label: 'W' };
  return {
    getActiveWalletId: () => 'w1',
    setActiveWalletId: vi.fn(),
    getActiveWallet: () => entry,
    addWalletToRegistry: vi.fn(),
    removeWalletFromRegistry: vi.fn(),
    updateWalletInRegistry: vi.fn(),
    getAllWallets: () => [entry],
    hasAnyWallet: () => true,
    getWalletCount: () => 1,
    onWalletRegistryChange: () => () => {},
  };
});

import {
  WebWalletProvider,
  useWebWallet,
  BACKGROUND_LOCK_MS,
} from '../WalletContext';

function Probe() {
  const w = useWebWallet();
  return (
    <>
      <button onClick={() => void w.unlock('pw')}>unlock</button>
      <div data-testid="state">{w.isUnlocked ? 'unlocked' : 'locked'}</div>
    </>
  );
}

function setVisibility(v: 'hidden' | 'visible') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v });
  document.dispatchEvent(new Event('visibilitychange'));
}

async function mountUnlocked() {
  render(
    <WebWalletProvider>
      <Probe />
    </WebWalletProvider>
  );
  await act(async () => {
    fireEvent.click(screen.getByText('unlock'));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByTestId('state').textContent).toBe('unlocked');
}

describe('web wallet background lock grace period', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    destroy.mockClear();
  });
  afterEach(() => {
    setVisibility('visible');
    vi.useRealTimers();
  });

  it('waits 10 seconds', () => {
    expect(BACKGROUND_LOCK_MS).toBe(10_000);
  });

  it('stays unlocked when the tab returns within the grace period', async () => {
    await mountUnlocked();
    act(() => setVisibility('hidden'));
    act(() => vi.advanceTimersByTime(BACKGROUND_LOCK_MS - 1000));
    act(() => setVisibility('visible'));
    act(() => vi.advanceTimersByTime(BACKGROUND_LOCK_MS * 2));
    expect(screen.getByTestId('state').textContent).toBe('unlocked');
    expect(destroy).not.toHaveBeenCalled();
  });

  it('locks after the tab stays hidden for 10 seconds', async () => {
    await mountUnlocked();
    act(() => setVisibility('hidden'));
    expect(screen.getByTestId('state').textContent).toBe('unlocked');
    act(() => vi.advanceTimersByTime(BACKGROUND_LOCK_MS));
    expect(screen.getByTestId('state').textContent).toBe('locked');
    expect(destroy).toHaveBeenCalled();
  });

  it('locks on return if the background timer was frozen past the grace period', async () => {
    await mountUnlocked();
    act(() => setVisibility('hidden'));
    // Move the wall clock without firing timers (frozen background tab).
    vi.setSystemTime(Date.now() + BACKGROUND_LOCK_MS + 5000);
    act(() => setVisibility('visible'));
    expect(screen.getByTestId('state').textContent).toBe('locked');
  });
});
