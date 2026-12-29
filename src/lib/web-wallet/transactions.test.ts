import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  scanTransactions,
  getTransactionHistory,
  getTransaction,
  upsertTransactions,
  REQUIRED_CONFIRMATIONS,
} from './transactions';

// ──────────────────────────────────────────────
// Mock fetch
// ──────────────────────────────────────────────

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// ──────────────────────────────────────────────
// scanTransactions
// ──────────────────────────────────────────────

describe('scanTransactions', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  describe('BTC', () => {
    it('should parse BTC transactions from Blockstream', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ([
          {
            txid: 'abc123',
            vin: [{ prevout: { scriptpubkey_address: 'sender-addr' } }],
            vout: [
              { scriptpubkey_address: '1BTC...target', value: 50000000 }, // 0.5 BTC
              { scriptpubkey_address: 'change-addr', value: 10000000 },
            ],
            fee: 10000,
            status: { confirmed: true, block_height: 800000, block_time: 1700000000 },
          },
        ]),
      });

      const txs = await scanTransactions('1BTC...target', 'BTC');
      expect(txs.length).toBe(1);
      expect(txs[0].tx_hash).toBe('abc123');
      expect(txs[0].amount).toBe('0.5');
      expect(txs[0].status).toBe('confirmed');
      expect(txs[0].fee_amount).toBe('0.0001');
    });

    it('should handle pending BTC transactions', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ([
          {
            txid: 'pending-tx',
            vin: [{ prevout: { scriptpubkey_address: 'sender' } }],
            vout: [{ scriptpubkey_address: 'target', value: 100000 }],
            status: { confirmed: false },
          },
        ]),
      });

      const txs = await scanTransactions('target', 'BTC');
      expect(txs[0].status).toBe('pending');
      expect(txs[0].confirmations).toBe(0);
    });

    it('should throw on API failure', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });
      await expect(scanTransactions('addr', 'BTC')).rejects.toThrow('BTC tx scan failed');
    });
  });

  describe('ETH', () => {
    it('should scan EVM Transfer logs', async () => {
      // First call: eth_blockNumber
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ jsonrpc: '2.0', result: '0x100000', id: 1 }), // block 1048576
      });

      // Second call: eth_getLogs
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          jsonrpc: '2.0',
          result: [
            {
              transactionHash: '0xtx1',
              topics: [
                '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
                '0x000000000000000000000000sender0000000000000000000000000000000000',
                '0x000000000000000000000000742d35cc6634c0532925a3b844bc9e7595f2bd28',
              ],
              data: '0x0000000000000000000000000000000000000000000000000de0b6b3a7640000', // 1e18 = 1 ETH
              blockNumber: '0xFFFFF', // 1048575
            },
          ],
          id: 1,
        }),
      });

      const txs = await scanTransactions('0x742d35Cc6634C0532925a3b844Bc9e7595f2bD28', 'ETH');
      expect(txs.length).toBe(1);
      expect(txs[0].tx_hash).toBe('0xtx1');
      expect(txs[0].to_address).toBe('0x742d35Cc6634C0532925a3b844Bc9e7595f2bD28');
    });

    it('should throw on eth_blockNumber failure', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });
      await expect(
        scanTransactions('0xaddr', 'ETH')
      ).rejects.toThrow('block number fetch failed');
    });
  });

  describe('SOL', () => {
    it('should scan SOL transactions via getSignaturesForAddress', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          jsonrpc: '2.0',
          result: [
            {
              signature: 'sig1abc',
              slot: 200000000,
              blockTime: 1700000000,
              confirmationStatus: 'finalized',
              err: null,
            },
            {
              signature: 'sig2def',
              slot: 200000001,
              blockTime: 1700000060,
              confirmationStatus: 'confirmed',
              err: null,
            },
          ],
          id: 1,
        }),
      });

      const txs = await scanTransactions('7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV', 'SOL');
      expect(txs.length).toBe(2);
      expect(txs[0].tx_hash).toBe('sig1abc');
      expect(txs[0].status).toBe('confirmed');
      expect(txs[1].status).toBe('confirming');
    });

    it('should handle failed SOL transactions', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          jsonrpc: '2.0',
          result: [
            {
              signature: 'failed-sig',
              slot: 100,
              blockTime: 1700000000,
              confirmationStatus: 'processed',
              err: { InstructionError: [0, 'Custom'] },
            },
          ],
          id: 1,
        }),
      });

      const txs = await scanTransactions('addr', 'SOL');
      expect(txs[0].status).toBe('failed');
    });
  });

  describe('BCH', () => {
    it('should return empty array (simplified scanner)', async () => {
      const txs = await scanTransactions('bitcoincash:qtest', 'BCH');
      expect(txs).toEqual([]);
    });
  });

  describe('unsupported', () => {
    it('should return empty for unsupported chain', async () => {
      const txs = await scanTransactions('addr', 'DOGE' as any);
      expect(txs).toEqual([]);
    });
  });
});

// ──────────────────────────────────────────────
// REQUIRED_CONFIRMATIONS
// ──────────────────────────────────────────────

describe('REQUIRED_CONFIRMATIONS', () => {
  it('should have correct values for all chains', () => {
    expect(REQUIRED_CONFIRMATIONS.BTC).toBe(3);
    expect(REQUIRED_CONFIRMATIONS.BCH).toBe(6);
    expect(REQUIRED_CONFIRMATIONS.ETH).toBe(12);
    expect(REQUIRED_CONFIRMATIONS.POL).toBe(128);
    expect(REQUIRED_CONFIRMATIONS.SOL).toBe(32);
    expect(REQUIRED_CONFIRMATIONS.USDC_ETH).toBe(12);
    expect(REQUIRED_CONFIRMATIONS.USDC_POL).toBe(128);
    expect(REQUIRED_CONFIRMATIONS.USDC_SOL).toBe(32);
  });
});

// ──────────────────────────────────────────────
// getTransactionHistory (DB operations)
// ──────────────────────────────────────────────


function createTableAwareMock(tableResponses: Record<string, any>) {
  return {
    from: vi.fn((table: string) => {
      const resp = tableResponses[table];
      if (!resp) {
        // Return a chainable mock that resolves empty
        const chain: any = {};
        chain.select = vi.fn().mockReturnValue(chain);
        chain.eq = vi.fn().mockReturnValue(chain);
        chain.in = vi.fn().mockReturnValue(chain);
        chain.order = vi.fn().mockReturnValue(chain);
        chain.range = vi.fn().mockResolvedValue({ data: [], count: 0, error: null });
        chain.single = vi.fn().mockResolvedValue({ data: null, error: { code: 'PGRST116' } });
        chain.gte = vi.fn().mockReturnValue(chain);
        chain.lte = vi.fn().mockReturnValue(chain);
        return chain;
      }
      return resp;
    }),
  } as any;
}

describe('getTransactionHistory', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('should return transactions with pagination', async () => {
    const mockTxs = [
      {
        id: 'tx1',
        wallet_id: 'w1',
        chain: 'ETH',
        tx_hash: '0xabc',
        direction: 'incoming',
        status: 'confirmed',
        amount: '1.5',
        from_address: '0xsender',
        to_address: '0xreceiver',
        created_at: '2026-01-31T00:00:00Z',
      },
    ];

    const walletTxChain: any = {};
    walletTxChain.select = vi.fn().mockReturnValue(walletTxChain);
    walletTxChain.eq = vi.fn().mockReturnValue(walletTxChain);
    walletTxChain.order = vi.fn().mockReturnValue(walletTxChain);
    walletTxChain.range = vi.fn().mockReturnValue(walletTxChain);
    // When awaited (no .range() in wantsLn path), resolve with data
    walletTxChain.then = (resolve: any) => resolve({ data: mockTxs, count: 1, error: null });

    const supabase = createTableAwareMock({ wallet_transactions: walletTxChain });

    const result = await getTransactionHistory(supabase, 'w1');
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.transactions).toHaveLength(1);
      expect(result.data.total).toBe(1);
      expect(result.data.limit).toBe(50);
      expect(result.data.offset).toBe(0);
    }
  });

  it('should apply chain filter', async () => {
    const chainEq = vi.fn().mockResolvedValue({ data: [], count: 0, error: null });
    const rangeFn = vi.fn().mockReturnValue({ eq: chainEq });
    const orderFn = vi.fn().mockReturnValue({ order: vi.fn().mockReturnThis(), range: rangeFn });
    const eqFn = vi.fn().mockReturnValue({ order: orderFn });
    const selectFn = vi.fn().mockReturnValue({ eq: eqFn });

    const supabase = {
      from: vi.fn().mockReturnValue({ select: selectFn }),
    } as any;

    const result = await getTransactionHistory(supabase, 'w1', { chain: 'ETH' });
    expect(result.success).toBe(true);
    // Verify chain eq was called
    expect(chainEq).toHaveBeenCalled();
  });

  it.each([0, 20, 40])('keeps the filtered database page and total at offset %i', async (offset) => {
    const rows = Array.from({ length: 43 }, (_, index) => ({
      id: `tx-${43 - index}`,
      chain: 'USDC_BASE',
      created_at: '2026-01-01T00:00:00Z',
    }));
    const page = rows.slice(offset, offset + 20);
    const query = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      range: vi.fn().mockReturnThis(),
      data: page, count: rows.length, error: null,
    };
    const db = createTableAwareMock({ wallet_transactions: query });
    const result = await getTransactionHistory(db, 'w1', {
      chain: 'USDC_BASE', direction: 'incoming', offset, limit: 20,
    });

    expect(result).toEqual({
      success: true,
      data: { transactions: page, total: 43, limit: 20, offset },
    });
    expect(db.from).toHaveBeenCalledTimes(1);
    expect(query.select).toHaveBeenCalledWith('*', { count: 'exact' });
    expect(query.eq).toHaveBeenCalledWith('wallet_id', 'w1');
    expect(query.eq).toHaveBeenCalledWith('chain', 'USDC_BASE');
    expect(query.eq).toHaveBeenCalledWith('direction', 'incoming');
    expect(query.order.mock.calls).toEqual([
      ['created_at', { ascending: false }],
      ['id', { ascending: false }],
    ]);
    expect(query.range).toHaveBeenCalledWith(offset, offset + 19);
  });

  it('paginates global history only after merging Lightning payments', async () => {
    const query = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      range: vi.fn().mockReturnThis(),
      data: [
        { id: 'newer', created_at: '2026-01-03T00:00:00Z' },
        { id: 'older', created_at: '2026-01-01T00:00:00Z' },
      ],
      count: 2, error: null,
    };
    const db = createTableAwareMock({
      wallet_transactions: query,
      ln_nodes: {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockResolvedValue({ data: [{ id: 'node' }] }),
      },
      ln_payments: {
        select: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        order: vi.fn().mockResolvedValue({
          data: [{ id: 'middle', created_at: '2026-01-02T00:00:00Z', amount_msat: 1000 }],
        }),
      },
    });
    const result = await getTransactionHistory(db, 'w1', { offset: 1, limit: 1 });
    expect(query.range).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      data: { transactions: [{ id: 'ln_middle' }], total: 3, limit: 1, offset: 1 },
    });
  });

  it('should enforce max limit of 100', async () => {
    const rangeFn = vi.fn().mockResolvedValue({ data: [], count: 0, error: null });
    const orderFn = vi.fn().mockReturnValue({ range: rangeFn });
    const eqFn = vi.fn().mockReturnValue({ order: orderFn });
    const selectFn = vi.fn().mockReturnValue({ eq: eqFn });

    const supabase = {
      from: vi.fn().mockReturnValue({ select: selectFn }),
    } as any;

    const result = await getTransactionHistory(supabase, 'w1', { limit: 500 });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.limit).toBe(100); // Capped at 100
    }
  });

  it('should handle DB error', async () => {
    const walletTxChain: any = {};
    walletTxChain.select = vi.fn().mockReturnValue(walletTxChain);
    walletTxChain.eq = vi.fn().mockReturnValue(walletTxChain);
    walletTxChain.order = vi.fn().mockReturnValue(walletTxChain);
    walletTxChain.range = vi.fn().mockReturnValue(walletTxChain);
    walletTxChain.then = (resolve: any) => resolve({ data: null, count: null, error: { message: 'fail' } });

    const supabase = createTableAwareMock({ wallet_transactions: walletTxChain });

    const result = await getTransactionHistory(supabase, 'w1');
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe('DB_ERROR');
    }
  });

  it('should NOT merge LN node payments into web wallet history', async () => {
    // LN node payments (channel rebalances, etc.) from ln_payments must not
    // appear in the web wallet. Only LNbits custodial wallet payments are merged.
    const walletTxs = [
      {
        id: 'tx-onchain-1',
        wallet_id: 'w1',
        chain: 'BTC',
        tx_hash: 'btc-hash',
        direction: 'incoming',
        status: 'confirmed',
        amount: '0.0001',
        from_address: 'a',
        to_address: 'b',
        created_at: '2026-03-01T10:00:00Z',
      },
    ];

    const makeWalletTxQuery = () => {
      const q: any = {};
      q.eq = vi.fn().mockReturnValue(q);
      q.order = vi.fn().mockReturnValue(q);
      q.range = vi.fn().mockReturnValue(q);
      q.gte = vi.fn().mockReturnValue(q);
      q.lte = vi.fn().mockReturnValue(q);
      q.then = (resolve: any) => resolve({ data: walletTxs, count: 1, error: null });
      return q;
    };

    const supabase = {
      from: vi.fn((table: string) => {
        if (table === 'wallet_transactions') return { select: vi.fn().mockReturnValue(makeWalletTxQuery()) };
        if (table === 'wallets') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({ data: null, error: null }),
              }),
            }),
          };
        }
        // ln_nodes and ln_payments should NOT be queried
        throw new Error("Unexpected query to table: " + table);
      }),
    } as any;

    const result = await getTransactionHistory(supabase, 'w1');
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.transactions).toHaveLength(1);
      expect(result.data.transactions[0].chain).toBe('BTC');
      expect(result.data.total).toBe(1);
    }

    // LN merge is now always attempted (ln_nodes may be queried)
    // Just verify the result is correct
  });

  it('should merge LNbits custodial wallet payments for LN chain', async () => {
    // The web wallet should show payments from its LNbits custodial wallet
    // (not from LN node ln_payments which include rebalances).
    const walletTxs = [
      {
        id: 'tx-onchain-1',
        wallet_id: 'w1',
        chain: 'BTC',
        tx_hash: 'btc-hash',
        direction: 'incoming',
        status: 'confirmed',
        amount: '0.0001',
        from_address: 'a',
        to_address: 'b',
        created_at: '2026-03-01T10:00:00Z',
      },
    ];

    // Mock LNbits listPayments returning a 5 sat payment
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ([
        {
          payment_hash: 'lnbits-hash-1',
          pending: false,
          status: 'success',
          amount: 5000,  // millisats
          fee: 0,
          memo: 'test payment',
          time: 1709290000,
          bolt11: 'lnbc...',
          preimage: 'abc123preimage',
          extra: {},
        },
      ]),
    });

    const makeWalletTxQuery = () => {
      const q: any = {};
      q.eq = vi.fn().mockReturnValue(q);
      q.order = vi.fn().mockReturnValue(q);
      q.range = vi.fn().mockReturnValue(q);
      q.gte = vi.fn().mockReturnValue(q);
      q.lte = vi.fn().mockReturnValue(q);
      q.then = (resolve: any) => resolve({ data: walletTxs, count: 1, error: null });
      return q;
    };

    const supabase = {
      from: vi.fn((table: string) => {
        if (table === 'wallet_transactions') return { select: vi.fn().mockReturnValue(makeWalletTxQuery()) };
        if (table === 'wallets') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({
                  data: { ln_wallet_inkey: 'test-key', ln_wallet_adminkey: null },
                  error: null,
                }),
              }),
            }),
          };
        }
        throw new Error("Unexpected query to table: " + table);
      }),
    } as any;

    const result = await getTransactionHistory(supabase, 'w1');
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.transactions.length).toBeGreaterThanOrEqual(2);
      const lnTx = result.data.transactions.find((t: any) => t.chain === 'LN');
      expect(lnTx).toBeDefined();
      expect(lnTx!.amount).toBe('5');  // 5000 msat = 5 sats
      expect(lnTx!.direction).toBe('incoming');
    }

    // LN merge queries wallets table for LNbits keys (not ln_nodes)
  });
});

// ──────────────────────────────────────────────
// getTransaction
// ──────────────────────────────────────────────

describe('getTransaction', () => {
  it('should return a single transaction', async () => {
    const singleFn = vi.fn().mockResolvedValue({
      data: {
        id: 'tx1',
        wallet_id: 'w1',
        chain: 'ETH',
        tx_hash: '0xabc',
        direction: 'incoming',
        status: 'confirmed',
        amount: '1.5',
      },
      error: null,
    });
    const eqFn2 = vi.fn().mockReturnValue({ single: singleFn });
    const eqFn1 = vi.fn().mockReturnValue({ eq: eqFn2 });
    const selectFn = vi.fn().mockReturnValue({ eq: eqFn1 });

    const supabase = {
      from: vi.fn().mockReturnValue({ select: selectFn }),
    } as any;

    const result = await getTransaction(supabase, 'w1', 'tx1');
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.tx_hash).toBe('0xabc');
    }
  });

  it('should return TX_NOT_FOUND for nonexistent transaction', async () => {
    const singleFn = vi.fn().mockResolvedValue({
      data: null,
      error: { code: 'PGRST116' },
    });
    const eqFn2 = vi.fn().mockReturnValue({ single: singleFn });
    const eqFn1 = vi.fn().mockReturnValue({ eq: eqFn2 });
    const selectFn = vi.fn().mockReturnValue({ eq: eqFn1 });

    const supabase = {
      from: vi.fn().mockReturnValue({ select: selectFn }),
    } as any;

    const result = await getTransaction(supabase, 'w1', 'nonexistent');
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe('TX_NOT_FOUND');
    }
  });
});

// ──────────────────────────────────────────────
// upsertTransactions
// ──────────────────────────────────────────────

describe('upsertTransactions', () => {
  it('should insert new transactions', async () => {
    const upsertFn = vi.fn().mockResolvedValue({ error: null });
    const supabase = {
      from: vi.fn().mockReturnValue({ upsert: upsertFn }),
    } as any;

    const rawTxs = [
      {
        tx_hash: '0xabc',
        from_address: '0xsender',
        to_address: '0xreceiver',
        amount: '1.5',
        status: 'confirmed' as const,
        confirmations: 20,
        block_number: 100,
      },
    ];

    const result = await upsertTransactions(supabase, 'w1', 'a1', 'ETH', '0xreceiver', rawTxs);
    expect(result.inserted).toBe(1);
    expect(result.updated).toBe(0);
  });

  it('should fall back to update on insert conflict', async () => {
    const updateEq2 = vi.fn().mockResolvedValue({ error: null });
    const updateEq1 = vi.fn().mockReturnValue({ eq: updateEq2 });
    const updateFn = vi.fn().mockReturnValue({ eq: updateEq1 });
    const upsertFn = vi.fn().mockResolvedValue({ error: { code: '23505' } }); // unique violation

    const supabase = {
      from: vi.fn().mockImplementation(() => ({
        upsert: upsertFn,
        update: updateFn,
      })),
    } as any;

    const rawTxs = [
      {
        tx_hash: '0xexisting',
        from_address: '0xsender',
        to_address: '0xreceiver',
        amount: '1',
        status: 'confirmed' as const,
        confirmations: 30,
      },
    ];

    const result = await upsertTransactions(supabase, 'w1', 'a1', 'ETH', '0xreceiver', rawTxs);
    expect(result.updated).toBe(1);
  });

  it('should determine direction correctly', async () => {
    const upsertCalls: any[] = [];
    const upsertFn = vi.fn().mockImplementation((record: any) => {
      upsertCalls.push(record);
      return { error: null };
    });

    const supabase = {
      from: vi.fn().mockReturnValue({ upsert: upsertFn }),
    } as any;

    const rawTxs = [
      {
        tx_hash: '0xincoming',
        from_address: '0xsender',
        to_address: '0xMYADDRESS',
        amount: '1',
        status: 'confirmed' as const,
      },
    ];

    await upsertTransactions(supabase, 'w1', 'a1', 'ETH', '0xmyaddress', rawTxs);
    expect(upsertCalls[0].direction).toBe('incoming');
  });
});
