/**
 * Escrow Service Tests
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  createEscrow,
  getEscrow,
  getEscrowEvents,
  listEscrows,
  releaseEscrow,
  refundEscrow,
  disputeEscrow,
  markEscrowFunded,
  markEscrowSettled,
  expireStaleEscrows,
} from './service';
import { randomBytes } from 'crypto';

// A fresh 32-byte key per run, rather than a hardcoded constant.
//
// This was `'test-encryption-key-0123456789abcdef'` — 36 characters and not hex
// — which the escrow path accepted because it only checked the variable was
// non-empty. A hardcoded strong key fixed that but left a key-shaped literal in
// the repo, which a credential scanner flags on every diff and a reader has to
// stop and verify is not live. Generating it removes both problems.
const TEST_ENCRYPTION_KEY = randomBytes(32).toString('hex');

// ── Mock Setup ──────────────────────────────────────────────

// Mock system wallet
vi.mock('../wallets/system-wallet', () => ({
  deriveSystemPaymentAddress: vi.fn().mockResolvedValue({
    address: '0xEscrowAddress1234567890abcdef',
    privateKey: 'mock-private-key-hex',
    derivationPath: "m/44'/60'/0'/0/0",
  }),
  // Escrow addresses are minted through mintSystemAddress (pool while the
  // operator keys are locked; key sealed to the operator vault).
  mintSystemAddress: vi.fn().mockResolvedValue({
    address: '0xEscrowAddress1234567890abcdef',
    index: 1,
    derivationPath: "m/44'/60'/0'/0/1",
    keyGeneration: 1,
    storedKey: 'encrypted-private-key',
    fromPool: false,
  }),
  getCommissionWallet: vi.fn().mockReturnValue('0xCommissionWallet'),
  getCommissionRate: vi.fn().mockReturnValue(0.01),
  generatePaymentAddress: vi.fn(),
  getFeePercentage: vi.fn().mockReturnValue(0.01),
  // IA-016: escrow legs are now checked against the reserved platform wallets,
  // the way /api/payments/create has always checked its payout leg.
  isPlatformFeeWallet: vi.fn().mockReturnValue(false),
}));

vi.mock('../crypto/encryption', () => ({
  encrypt: vi.fn().mockResolvedValue('encrypted-private-key'),
  decrypt: vi.fn().mockResolvedValue('mock-private-key-hex'),
}));

vi.mock('../rates/tatum', () => ({
  getCryptoPrice: vi.fn().mockResolvedValue(3000), // $3000 per ETH
}));

vi.mock('../webhooks/service', () => ({
  sendEscrowWebhook: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('../payments/fees', () => ({
  getFeePercentage: vi.fn().mockReturnValue(0.01),
}));

// Mock crypto.randomUUID
vi.stubGlobal('crypto', {
  randomUUID: () => 'mock-uuid-1234',
});

// Mock process.env
// A real 32-byte hex key. This was `'test-encryption-key-0123456789abcdef'`,
// which is 36 characters and not hex — the escrow path accepted it because it
// only checked the variable was non-empty. `requireEncryptionKey` rejects it,
// which is the point: an unusable key must stop a custody operation, not be
// silently used as one.
vi.stubEnv('ENCRYPTION_KEY', TEST_ENCRYPTION_KEY);

function createMockSupabase(overrides: Record<string, any> = {}) {
  const defaultEscrow = {
    id: 'esc-uuid-1',
    depositor_address: '0xDepositor123',
    beneficiary_address: '0xBeneficiary456',
    arbiter_address: null,
    escrow_address_id: 'addr-uuid-1',
    escrow_address: '0xEscrowAddress1234567890abcdef',
    chain: 'ETH',
    amount: 1.0,
    amount_usd: 3000,
    fee_amount: 0.01,
    deposited_amount: null,
    status: 'created',
    deposit_tx_hash: null,
    settlement_tx_hash: null,
    fee_tx_hash: null,
    metadata: { job: 'test gig' },
    dispute_reason: null,
    dispute_resolution: null,
    release_token: 'esc_release123',
    beneficiary_token: 'esc_benef456',
    business_id: null,
    created_at: '2026-02-05T00:00:00Z',
    funded_at: null,
    released_at: null,
    settled_at: null,
    disputed_at: null,
    refunded_at: null,
    expires_at: '2026-02-06T00:00:00Z',
    updated_at: '2026-02-05T00:00:00Z',
  };

  const mockChain = {
    select: vi.fn().mockReturnThis(),
    insert: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    lt: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    range: vi.fn().mockReturnThis(),
    single: vi.fn().mockResolvedValue({ data: overrides.singleData ?? defaultEscrow, error: null }),
  };

  return {
    from: vi.fn((table: string) => {
      if (overrides[table]) return overrides[table];
      return mockChain;
    }),
    _mockChain: mockChain,
    _defaultEscrow: defaultEscrow,
  };
}

// ── Tests ───────────────────────────────────────────────────

describe('Escrow Service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('createEscrow', () => {
    it('should validate required fields', async () => {
      const supabase = createMockSupabase() as any;
      const result = await createEscrow(supabase, {
        chain: 'ETH',
        amount: -1,
        depositor_address: '0xDepositor123',
        beneficiary_address: '0xBeneficiary456',
      });
      expect(result.success).toBe(false);
      expect(result.error?.toLowerCase()).toContain('amount must be greater than zero');
    });

    it('should reject same depositor and beneficiary', async () => {
      const supabase = createMockSupabase() as any;
      const result = await createEscrow(supabase, {
        chain: 'ETH',
        amount: 1.0,
        depositor_address: '0xSameAddress123',
        beneficiary_address: '0xSameAddress123',
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain('different addresses');
    });

    it('should reject short addresses', async () => {
      const supabase = createMockSupabase() as any;
      const result = await createEscrow(supabase, {
        chain: 'ETH',
        amount: 1.0,
        depositor_address: 'short',
        beneficiary_address: '0xBeneficiary456',
      });
      expect(result.success).toBe(false);
      expect(result.error?.toLowerCase()).toContain('depositor_address must be at least 10 characters');
    });

    it('rejects an escrow leg that is malformed for its chain (IA-016)', async () => {
      // Escrow addresses were validated by `.min(10)` and nothing else, while
      // /api/payments/create validates the same kind of payout leg properly.
      // A malformed address means a release broadcasts somewhere unspendable
      // and the funds are gone with no recourse.
      const supabase = { from: vi.fn() } as any;

      const result = await createEscrow(supabase, {
        chain: 'ETH',
        amount: 1.0,
        depositor_address: '0x1111111111111111111111111111111111111111',
        beneficiary_address: 'not-an-ethereum-address-but-long-enough',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('beneficiary_address');
      // Rejected before any database work.
      expect(supabase.from).not.toHaveBeenCalled();
    });

    it('rejects an escrow leg pointed at a platform fee wallet (IA-016)', async () => {
      // Naming a platform wallet makes the escrow leg indistinguishable from a
      // fee payment and corrupts reconciliation on both — which is exactly why
      // payments/create rejects it there.
      const { isPlatformFeeWallet } = await import('../wallets/system-wallet');
      vi.mocked(isPlatformFeeWallet).mockImplementation(
        (address: string) => address === '0x3333333333333333333333333333333333333333'
      );

      const supabase = { from: vi.fn() } as any;

      const result = await createEscrow(supabase, {
        chain: 'ETH',
        amount: 1.0,
        depositor_address: '0x1111111111111111111111111111111111111111',
        beneficiary_address: '0x3333333333333333333333333333333333333333',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('may not be a platform wallet');
      expect(supabase.from).not.toHaveBeenCalled();

      vi.mocked(isPlatformFeeWallet).mockReturnValue(false);
    });

    it('should create escrow with valid input', async () => {
      const insertedEscrow = {
        id: 'new-escrow-id',
        depositor_address: '0x1111111111111111111111111111111111111111',
        beneficiary_address: '0x2222222222222222222222222222222222222222',
        escrow_address: '0xEscrowAddress1234567890abcdef',
        chain: 'ETH',
        amount: 1.0,
        amount_usd: 3000,
        fee_amount: 0.01,
        status: 'created',
        metadata: {},
        release_token: 'esc_test',
        beneficiary_token: 'esc_test2',
        created_at: '2026-02-05T00:00:00Z',
        expires_at: '2026-02-06T00:00:00Z',
        updated_at: '2026-02-05T00:00:00Z',
        escrow_address_id: null,
        arbiter_address: null,
        deposited_amount: null,
        deposit_tx_hash: null,
        settlement_tx_hash: null,
        fee_tx_hash: null,
        dispute_reason: null,
        dispute_resolution: null,
        business_id: null,
        funded_at: null,
        released_at: null,
        settled_at: null,
        disputed_at: null,
        refunded_at: null,
      };

      // Track which table is being called to return appropriate data
      const supabase = {
        from: vi.fn((table: string) => {
          const chain: any = {};
          chain.select = vi.fn().mockReturnValue(chain);
          chain.insert = vi.fn().mockReturnValue(chain);
          chain.update = vi.fn().mockReturnValue(chain);
          chain.eq = vi.fn().mockReturnValue(chain);
          chain.single = vi.fn();

          if (table === 'system_wallet_indexes') {
            chain.single.mockResolvedValue({ data: { next_index: 5 }, error: null });
          } else if (table === 'payment_addresses') {
            chain.single.mockResolvedValue({ data: { id: 'addr-1' }, error: null });
          } else if (table === 'escrows') {
            chain.single.mockResolvedValue({ data: insertedEscrow, error: null });
          } else {
            // escrow_events — insert doesn't need single
            chain.single.mockResolvedValue({ data: null, error: null });
          }

          return chain;
        }),
      } as any;

      const result = await createEscrow(supabase, {
        chain: 'ETH',
        amount: 1.0,
        depositor_address: '0x1111111111111111111111111111111111111111',
        beneficiary_address: '0x2222222222222222222222222222222222222222',
        metadata: { job: 'code review' },
      });

      if (!result.success) {
        console.error('createEscrow failed:', result.error);
      }
      expect(result.success).toBe(true);
      expect(result.escrow).toBeDefined();
      expect(result.escrow!.escrow_address).toBe('0xEscrowAddress1234567890abcdef');
      expect(result.escrow!.status).toBe('created');
      expect(result.escrow!.release_token).toBeDefined();
      expect(result.escrow!.beneficiary_token).toBeDefined();
      // Verify tokens are NOT the internal ones (they're generated fresh)
      expect(result.escrow!.release_token).toMatch(/^esc_/);
      expect(result.escrow!.beneficiary_token).toMatch(/^esc_/);
    });

    describe('marketplace fee', () => {
      function capturingSupabase() {
        const inserts: Record<string, any>[] = [];
        const supabase = {
          from: vi.fn((table: string) => {
            const chain: any = {};
            chain.select = vi.fn().mockReturnValue(chain);
            chain.update = vi.fn().mockReturnValue(chain);
            chain.eq = vi.fn().mockReturnValue(chain);
            chain.insert = vi.fn((row: Record<string, any>) => {
              if (table === 'escrows') inserts.push(row);
              return chain;
            });
            chain.single = vi.fn().mockImplementation(async () => {
              if (table === 'system_wallet_indexes') return { data: { next_index: 5 }, error: null };
              if (table === 'payment_addresses') return { data: { id: 'addr-1' }, error: null };
              if (table === 'escrows') return { data: { id: 'esc-1', ...inserts[inserts.length - 1] }, error: null };
              return { data: null, error: null };
            });
            return chain;
          }),
        } as any;
        return { supabase, inserts };
      }

      const base = {
        chain: 'ETH' as const,
        amount: 2.0,
        depositor_address: '0x1111111111111111111111111111111111111111',
        beneficiary_address: '0x2222222222222222222222222222222222222222',
        business_id: '11111111-1111-4111-8111-111111111111',
      };

      it('stores the fee amount and payee when a percent is given', async () => {
        const { supabase, inserts } = capturingSupabase();
        const result = await createEscrow(supabase, {
          ...base,
          marketplace_fee_percent: 5,
          marketplace_fee_address: '0x3333333333333333333333333333333333333333',
        });
        expect(result.success).toBe(true);
        expect(inserts[0].marketplace_fee_percent).toBe(5);
        expect(inserts[0].marketplace_fee_amount).toBeCloseTo(0.1);
        expect(inserts[0].marketplace_fee_address).toBe('0x3333333333333333333333333333333333333333');
      });

      it('stores a zero fee and no payee when no percent is given', async () => {
        const { supabase, inserts } = capturingSupabase();
        const result = await createEscrow(supabase, base);
        expect(result.success).toBe(true);
        expect(inserts[0].marketplace_fee_amount).toBe(0);
        expect(inserts[0].marketplace_fee_address).toBeNull();
      });

      it('refuses a fee with no owning business', async () => {
        const { supabase } = capturingSupabase();
        const { business_id: _omit, ...noBusiness } = base;
        const result = await createEscrow(supabase, {
          ...noBusiness,
          marketplace_fee_percent: 5,
          marketplace_fee_address: '0x3333333333333333333333333333333333333333',
        });
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/owning business/);
      });

      it('refuses a fee with no payee', async () => {
        const { supabase } = capturingSupabase();
        const result = await createEscrow(supabase, { ...base, marketplace_fee_percent: 5 });
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/wallet to receive the marketplace fee/);
      });

      it('notify_parties: false stores no emails and looks none up', async () => {
        const { supabase, inserts } = capturingSupabase();
        const result = await createEscrow(supabase, {
          ...base,
          depositor_email: 'payer@example.com',
          beneficiary_email: 'payee@example.com',
          notify_parties: false,
        });
        expect(result.success).toBe(true);
        expect(inserts[0].depositor_email).toBeNull();
        expect(inserts[0].beneficiary_email).toBeNull();
        // The wallet-to-email lookup reads merchant_wallets / business_wallets;
        // with notifications off it must not run at all.
        const tables = (supabase.from as any).mock.calls.map((c: any[]) => c[0]);
        expect(tables).not.toContain('merchant_wallets');
        expect(tables).not.toContain('business_wallets');
      });

      it('keeps supplied emails when notify_parties is left out', async () => {
        const { supabase, inserts } = capturingSupabase();
        const result = await createEscrow(supabase, {
          ...base,
          depositor_email: 'payer@example.com',
          beneficiary_email: 'payee@example.com',
        });
        expect(result.success).toBe(true);
        expect(inserts[0].depositor_email).toBe('payer@example.com');
        expect(inserts[0].beneficiary_email).toBe('payee@example.com');
      });

      it('refuses a percent above 20', async () => {
        const { supabase } = capturingSupabase();
        const result = await createEscrow(supabase, {
          ...base,
          marketplace_fee_percent: 25,
          marketplace_fee_address: '0x3333333333333333333333333333333333333333',
        });
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/at most 20/);
      });
    });
  });

  describe('releaseEscrow', () => {
    it('should reject invalid release token', async () => {
      const fundedEscrow = {
        id: 'esc-1',
        status: 'funded',
        release_token: 'esc_correct_token',
        beneficiary_token: 'esc_benef',
        depositor_address: '0xDep',
        beneficiary_address: '0xBen',
      };

      const supabase = createMockSupabase({ singleData: fundedEscrow }) as any;
      const result = await releaseEscrow(supabase, 'esc-1', 'wrong_token');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Unauthorized');
    });

    it('should reject release on non-funded escrow', async () => {
      const createdEscrow = {
        id: 'esc-1',
        status: 'created',
        release_token: 'esc_correct',
        beneficiary_token: 'esc_benef',
        depositor_address: '0xDep',
        beneficiary_address: '0xBen',
      };

      const supabase = createMockSupabase({ singleData: createdEscrow }) as any;
      const result = await releaseEscrow(supabase, 'esc-1', 'esc_correct');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Cannot release');
    });

    it('should release funded escrow with correct token', async () => {
      const fundedEscrow = {
        id: 'esc-1',
        status: 'funded',
        release_token: 'esc_correct',
        beneficiary_token: 'esc_benef',
        depositor_address: '0xDepositor12345',
        beneficiary_address: '0xBeneficiary67890',
        deposited_amount: 1.0,
        amount: 1.0,
        escrow_address: '0xEscrow',
        chain: 'ETH',
      };

      const releasedEscrow = { ...fundedEscrow, status: 'released', released_at: new Date().toISOString() };

      let callCount = 0;
      const mockChain = {
        select: vi.fn().mockReturnThis(),
        insert: vi.fn().mockReturnThis(),
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        single: vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1) return Promise.resolve({ data: fundedEscrow, error: null });
          if (callCount === 2) return Promise.resolve({ data: releasedEscrow, error: null });
          return Promise.resolve({ data: null, error: null });
        }),
      };

      const supabase = { from: vi.fn(() => mockChain) } as any;
      const result = await releaseEscrow(supabase, 'esc-1', 'esc_correct');

      expect(result.success).toBe(true);
      expect(result.escrow?.status).toBe('released');
    });
  });

  describe('refundEscrow', () => {
    const PAST = new Date(Date.now() - 60_000).toISOString();
    const FUTURE = new Date(Date.now() + 60 * 60_000).toISOString();

    it('should reject refund on non-funded escrow', async () => {
      const escrow = {
        id: 'esc-1',
        status: 'released',
        release_token: 'esc_tok',
        beneficiary_token: 'esc_ben',
        expires_at: PAST,
      };

      const supabase = createMockSupabase({ singleData: escrow }) as any;
      const result = await refundEscrow(supabase, 'esc-1', 'esc_tok');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Cannot refund');
    });

    it('refuses a depositor refund while the escrow is still live (CP-025)', async () => {
      // The depositor's token used to refund on the spot, at any moment the
      // escrow was funded — the buyer pulling their money back whenever they
      // liked. The escrow protected the buyer from the seller and the seller
      // from nobody, which is the one thing an escrow exists to do.
      const escrow = {
        id: 'esc-1',
        status: 'funded',
        release_token: 'esc_tok',
        beneficiary_token: 'esc_ben',
        expires_at: FUTURE,
      };

      const supabase = createMockSupabase({ singleData: escrow }) as any;
      const result = await refundEscrow(supabase, 'esc-1', 'esc_tok');

      expect(result.success).toBe(false);
      expect(result.error).toContain('before the escrow expires');
    });

    it('allows the beneficiary to refund at any time (CP-025)', async () => {
      // The beneficiary is relinquishing their own claim, so their token alone
      // is enough — this is the cooperative path and must stay open.
      const escrow = {
        id: 'esc-1',
        status: 'funded',
        release_token: 'esc_tok',
        beneficiary_token: 'esc_ben',
        expires_at: FUTURE,
      };

      const supabase = createMockSupabase({ singleData: escrow }) as any;
      const result = await refundEscrow(supabase, 'esc-1', 'esc_ben');

      expect(result.success).toBe(true);
    });

    it('allows the depositor to refund once the deadline has passed (CP-025)', async () => {
      // The depositor must not be locked in forever; expiry is the safety valve.
      const escrow = {
        id: 'esc-1',
        status: 'funded',
        release_token: 'esc_tok',
        beneficiary_token: 'esc_ben',
        expires_at: PAST,
      };

      const supabase = createMockSupabase({ singleData: escrow }) as any;
      const result = await refundEscrow(supabase, 'esc-1', 'esc_tok');

      expect(result.success).toBe(true);
    });

    it('treats an unreadable expiry as not-yet-expired (CP-025)', async () => {
      // `new Date(undefined)` is an Invalid Date and every comparison against
      // one is false, so a naive `expires_at > now` check would grant exactly
      // the refund the gate exists to withhold.
      const escrow = {
        id: 'esc-1',
        status: 'funded',
        release_token: 'esc_tok',
        beneficiary_token: 'esc_ben',
        expires_at: undefined,
      };

      const supabase = createMockSupabase({ singleData: escrow }) as any;
      const result = await refundEscrow(supabase, 'esc-1', 'esc_tok');

      expect(result.success).toBe(false);
      expect(result.error).toContain('before the escrow expires');
    });

    it('rejects a token that is neither party (CP-025)', async () => {
      const escrow = {
        id: 'esc-1',
        status: 'funded',
        release_token: 'esc_tok',
        beneficiary_token: 'esc_ben',
        expires_at: PAST,
      };

      const supabase = createMockSupabase({ singleData: escrow }) as any;
      const result = await refundEscrow(supabase, 'esc-1', 'esc_not_a_party');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Unauthorized');
    });
  });

  describe('disputeEscrow', () => {
    it('should require reason of at least 10 chars', async () => {
      const fundedEscrow = {
        id: 'esc-1',
        status: 'funded',
        release_token: 'esc_tok',
        beneficiary_token: 'esc_ben',
      };

      const supabase = createMockSupabase({ singleData: fundedEscrow }) as any;
      const result = await disputeEscrow(supabase, 'esc-1', 'esc_tok', 'short');

      expect(result.success).toBe(false);
      expect(result.error).toContain('at least 10 characters');
    });

    it('should allow beneficiary to dispute', async () => {
      const fundedEscrow = {
        id: 'esc-1',
        status: 'funded',
        release_token: 'esc_dep_tok',
        beneficiary_token: 'esc_ben_tok',
        depositor_address: '0xDepositor12345',
        beneficiary_address: '0xBeneficiary67890',
      };

      const disputedEscrow = { ...fundedEscrow, status: 'disputed' };

      let callCount = 0;
      const mockChain = {
        select: vi.fn().mockReturnThis(),
        insert: vi.fn().mockReturnThis(),
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        single: vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1) return Promise.resolve({ data: fundedEscrow, error: null });
          if (callCount === 2) return Promise.resolve({ data: disputedEscrow, error: null });
          return Promise.resolve({ data: null, error: null });
        }),
      };

      const supabase = { from: vi.fn(() => mockChain) } as any;
      const result = await disputeEscrow(
        supabase, 'esc-1', 'esc_ben_tok',
        'Work was not delivered as described in the agreement'
      );

      expect(result.success).toBe(true);
      expect(result.escrow?.status).toBe('disputed');
    });
  });

  describe('markEscrowFunded', () => {
    it('should mark escrow as funded', async () => {
      const fundedEscrow = {
        id: 'esc-1',
        status: 'funded',
        deposited_amount: 1.0,
        deposit_tx_hash: '0xtx123',
        escrow_address: '0xEscrow',
        chain: 'ETH',
        amount: 1.0,
        depositor_address: '0xDep',
        beneficiary_address: '0xBen',
      };

      let callCount = 0;
      const mockChain = {
        select: vi.fn().mockReturnThis(),
        insert: vi.fn().mockReturnThis(),
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        single: vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1) return Promise.resolve({ data: fundedEscrow, error: null });
          return Promise.resolve({ data: null, error: null });
        }),
      };

      const supabase = { from: vi.fn(() => mockChain) } as any;
      const result = await markEscrowFunded(supabase, 'esc-1', 1.0, '0xtx123');

      expect(result.success).toBe(true);
      expect(result.escrow?.status).toBe('funded');
    });
  });

  describe('markEscrowSettled', () => {
    it('should mark escrow as settled', async () => {
      const settledEscrow = {
        id: 'esc-1',
        status: 'settled',
        settlement_tx_hash: '0xsettle123',
        fee_tx_hash: '0xfee123',
        escrow_address: '0xEscrow',
        chain: 'ETH',
        amount: 1.0,
        depositor_address: '0xDep',
        beneficiary_address: '0xBen',
      };

      let callCount = 0;
      const mockChain = {
        select: vi.fn().mockReturnThis(),
        insert: vi.fn().mockReturnThis(),
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        single: vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1) return Promise.resolve({ data: settledEscrow, error: null });
          return Promise.resolve({ data: null, error: null });
        }),
      };

      const supabase = { from: vi.fn(() => mockChain) } as any;
      const result = await markEscrowSettled(supabase, 'esc-1', '0xsettle123', '0xfee123');

      expect(result.success).toBe(true);
      expect(result.escrow?.status).toBe('settled');
    });
  });

  describe('expireStaleEscrows', () => {
    it('should expire unfunded escrows past deadline', async () => {
      const mockChain = {
        select: vi.fn().mockReturnThis(),
        insert: vi.fn().mockReturnThis(),
        update: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        lt: vi.fn().mockReturnThis(),
        single: vi.fn().mockResolvedValue({ data: null, error: null }),
      };

      // Make select return array of expired escrows
      mockChain.select.mockReturnValueOnce(
        Promise.resolve({ data: [{ id: 'esc-1' }, { id: 'esc-2' }], error: null })
      );

      const supabase = { from: vi.fn(() => mockChain) } as any;
      const result = await expireStaleEscrows(supabase);

      expect(result.expired).toBe(2);
    });
  });

  describe('getEscrow', () => {
    it('should return public escrow without tokens', async () => {
      const escrow = {
        id: 'esc-1',
        status: 'funded',
        release_token: 'secret_release',
        beneficiary_token: 'secret_benef',
        escrow_address_id: 'addr-1',
        depositor_address: '0xDep1234567890',
        beneficiary_address: '0xBen1234567890',
        escrow_address: '0xEsc1234567890',
        chain: 'ETH',
        amount: 1.0,
      };

      const supabase = createMockSupabase({ singleData: escrow }) as any;
      const result = await getEscrow(supabase, 'esc-1');

      expect(result.success).toBe(true);
      expect(result.escrow).toBeDefined();
      // Tokens must NOT be exposed
      expect((result.escrow as any).release_token).toBeUndefined();
      expect((result.escrow as any).beneficiary_token).toBeUndefined();
      expect((result.escrow as any).escrow_address_id).toBeUndefined();
    });
  });
});
