import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { recordLogin } from './login-event';

function client(insert: (row: unknown) => unknown) {
  return { from: vi.fn(() => ({ insert })) } as unknown as SupabaseClient;
}

describe('recordLogin', () => {
  afterEach(() => vi.restoreAllMocks());

  it('writes one auth.login row with the method', async () => {
    const insert = vi.fn(async () => ({ error: null }));
    await recordLogin(client(insert), 'merchant-1', 'passkey');
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auth.login',
        actor_type: 'merchant',
        merchant_id: 'merchant-1',
        detail: { method: 'passkey' },
      }),
    );
  });

  it('never fails the sign-in when the write fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const insert = vi.fn(async () => {
      throw new Error('database is down');
    });
    await expect(recordLogin(client(insert), 'merchant-1', 'password')).resolves.toBeUndefined();
  });
});
