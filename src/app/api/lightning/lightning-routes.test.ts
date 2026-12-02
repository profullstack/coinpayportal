import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// Key storage is covered by src/lib/lightning/key-encryption.test.ts (it now
// fails closed without LN_KEY_ENCRYPTION_KEY); here the keys pass through.
vi.mock('@/lib/lightning/key-encryption', () => ({
  encryptLnKey: (k: string) => k,
  decryptLnKey: (k: string) => k,
  lnKeyEncryptionConfigured: () => true,
  LnKeyEncryptionError: class LnKeyEncryptionError extends Error {},
}));


// ──────────────────────────────────────────────
// Mock Supabase
// ──────────────────────────────────────────────

const mockSingle = vi.fn();
const mockChain: any = {};
['select', 'insert', 'update', 'delete', 'eq', 'in', 'order', 'range'].forEach((m) => {
  mockChain[m] = vi.fn().mockReturnValue(mockChain);
});
mockChain.single = mockSingle;

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn(() => mockChain),
    channel: vi.fn(() => ({
      on: vi.fn().mockReturnThis(),
      subscribe: vi.fn(),
    })),
    removeChannel: vi.fn(),
  })),
}));

// ──────────────────────────────────────────────
// Mock Lightning Service
// ──────────────────────────────────────────────

const mockProvisionNode = vi.fn();
const mockGetNode = vi.fn();
const mockCreateOffer = vi.fn();
const mockGetOffer = vi.fn();
const mockListOffers = vi.fn();
const mockListPayments = vi.fn();
const mockGetPaymentStatus = vi.fn();
const mockRecordPayment = vi.fn();

vi.mock('@/lib/lightning/lightning-service', () => ({
  getLightningService: () => ({
    provisionNode: mockProvisionNode,
    getNode: mockGetNode,
    createOffer: mockCreateOffer,
    getOffer: mockGetOffer,
    listOffers: mockListOffers,
    listPayments: mockListPayments,
    getPaymentStatus: mockGetPaymentStatus,
    recordPayment: mockRecordPayment,
  }),
  LightningService: vi.fn(),
}));

const mockCreateUserWallet = vi.fn();
const mockWaitForExtensions = vi.fn().mockResolvedValue(true);
const mockPayInvoice = vi.fn();
vi.mock('@/lib/lightning/lnbits', () => ({
  createUserWallet: (...args: any[]) => mockCreateUserWallet(...args),
  waitForExtensions: (...args: any[]) => mockWaitForExtensions(...args),
  payInvoice: (...args: any[]) => mockPayInvoice(...args),
}));

const mockAuthenticateWalletRequest = vi.fn();
vi.mock('@/lib/web-wallet/auth', () => ({
  authenticateWalletRequest: (...args: any[]) => mockAuthenticateWalletRequest(...args),
}));

// GET /offers is merchant-authenticated and scoped to one business. It used to
// be open: no auth, optional business_id, unbounded limit — one anonymous
// request returned every merchant's offers and the revenue against them.
const mockAuthenticateRequest = vi.fn();
vi.mock('@/lib/auth/middleware', () => ({
  authenticateRequest: (...args: any[]) => mockAuthenticateRequest(...args),
}));

const mockVerifyBusinessAccess = vi.fn();
vi.mock('@/lib/wallets/supported-coins', () => ({
  verifyBusinessAccess: (...args: any[]) => mockVerifyBusinessAccess(...args),
}));

// POST /nodes may attach the node to a business only through a wallet link;
// an account-level link is checked against the linking merchant's access.
const mockAuthorizeBusiness = vi.fn();
vi.mock('@/lib/auth/authz', () => ({
  authorizeBusiness: (...args: any[]) => mockAuthorizeBusiness(...args),
}));

vi.mock('@/lib/supabase/server', () => ({
  createServerClient: vi.fn(async () => ({ from: vi.fn(() => mockChain) })),
}));

// ──────────────────────────────────────────────
// Mock wallet keys
// ──────────────────────────────────────────────

vi.mock('@/lib/web-wallet/keys', () => ({
  mnemonicToSeed: vi.fn(() => Buffer.alloc(64, 0xaa).toString('hex')),
  isValidMnemonic: vi.fn((m: string) => m && m.split(' ').length >= 12),
}));

// ──────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────

function makeRequest(url: string, options?: RequestInit) {
  return new NextRequest(new URL(url, 'http://localhost:3000'), options);
}

// ──────────────────────────────────────────────
// Tests
// ──────────────────────────────────────────────

describe('Lightning Route Handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost:54321');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key');
    mockAuthenticateWalletRequest.mockResolvedValue({ success: true, walletId: 'w-1' });
    mockAuthenticateRequest.mockResolvedValue({
      success: true,
      context: { type: 'merchant', merchantId: 'm-1', email: 'm@example.com' },
    });
    mockVerifyBusinessAccess.mockResolvedValue({ ok: true });
    mockAuthorizeBusiness.mockResolvedValue({ ok: false, status: 404, error: 'Business not found' });
    // wallet_account_links lookup (only POST /nodes ends a query in .limit()).
    mockChain.limit = vi.fn().mockResolvedValue({ data: [], error: null });
  });

  // ────────────────────────────────────
  // POST /api/lightning/nodes
  // ────────────────────────────────────

  describe('POST /api/lightning/nodes', () => {
    it('should return 400 if wallet_id missing', async () => {
      const { POST } = await import('./nodes/route');
      const req = makeRequest('http://localhost:3000/api/lightning/nodes', {
        method: 'POST',
        body: JSON.stringify({ mnemonic: 'valid' }),
        headers: { 'content-type': 'application/json' },
      });
      const res = await POST(req);
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('no longer asks for the seed, and ignores one that is sent', async () => {
      // NEW-20: this route used to require a valid BIP-39 mnemonic and reject
      // the request without one — then never use it. Provisioning creates a
      // custodial LNbits wallet, so there is no signer and nothing to derive;
      // the only effect was to make every client transmit the master seed for
      // the whole wallet. It is accepted and discarded for older clients, so
      // an invalid one must no longer be a rejection.
      const { POST } = await import('./nodes/route');

      mockChain.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
      mockSingle.mockResolvedValueOnce({ data: { id: 'w-1', name: 'Test Wallet' }, error: null });
      mockCreateUserWallet.mockResolvedValue({
        id: 'lnbits-wallet-1',
        name: 'Test Wallet',
        adminkey: 'admin-key-123',
        inkey: 'invoice-key-456',
        balance: 0,
      });
      mockChain.update = vi.fn().mockReturnValue(mockChain);
      mockSingle.mockResolvedValueOnce({
        data: { id: 'node-1', status: 'active', wallet_id: 'w-1' },
        error: null,
      });

      const req = makeRequest('http://localhost:3000/api/lightning/nodes', {
        method: 'POST',
        body: JSON.stringify({ wallet_id: 'w-1', mnemonic: 'bad' }),
        headers: { 'content-type': 'application/json' },
      });
      const res = await POST(req);
      const body = await res.json();

      expect(res.status).toBe(201);
      expect(body.success).toBe(true);
    });

    it('should provision node via LNbits on valid input', async () => {
      const { POST } = await import('./nodes/route');

      // Mock: the wallet is linked to business b-1
      mockChain.limit = vi.fn().mockResolvedValue({ data: [{ merchant_id: 'm-1', business_id: 'b-1' }], error: null });
      // Mock: no existing node
      mockChain.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
      // Mock: wallet lookup
      mockSingle.mockResolvedValueOnce({ data: { id: 'w-1', name: 'Test Wallet' }, error: null });
      // Mock: createUserWallet returns LNbits wallet
      mockCreateUserWallet.mockResolvedValue({
        id: 'lnbits-wallet-1',
        name: 'Test Wallet',
        adminkey: 'admin-key-123',
        inkey: 'invoice-key-456',
        balance: 0,
      });
      // Mock: update wallet with LNbits keys
      mockChain.update = vi.fn().mockReturnValue(mockChain);
      // Mock: insert ln_node
      mockSingle.mockResolvedValueOnce({
        data: { id: 'node-1', status: 'active', wallet_id: 'w-1', node_pubkey: 'fake-pubkey-123' },
        error: null,
      });

      const req = makeRequest('http://localhost:3000/api/lightning/nodes', {
        method: 'POST',
        body: JSON.stringify({
          wallet_id: 'w-1',
          business_id: 'b-1',
          mnemonic: 'valid mnemonic phrase here twelve words okay test banana apple cherry dog elephant fox',
        }),
        headers: { 'content-type': 'application/json' },
      });
      const res = await POST(req);
      const body = await res.json();

      expect(res.status).toBe(201);
      expect(body.success).toBe(true);
      expect(body.data.node.status).toBe('active');
      expect(mockCreateUserWallet).toHaveBeenCalledWith('Test Wallet');
      expect(mockChain.insert).toHaveBeenCalledWith(expect.objectContaining({ business_id: 'b-1' }));
    });

    it("refuses to attach the node to a business the wallet is not linked to", async () => {
      const { POST } = await import('./nodes/route');
      mockChain.limit = vi.fn().mockResolvedValue({ data: [], error: null });
      mockChain.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });

      const req = makeRequest('http://localhost:3000/api/lightning/nodes', {
        method: 'POST',
        body: JSON.stringify({ wallet_id: 'w-1', business_id: 'victim-biz' }),
        headers: { 'content-type': 'application/json' },
      });
      const res = await POST(req);
      const body = await res.json();

      expect(res.status).toBe(403);
      expect(body.success).toBe(false);
      expect(mockCreateUserWallet).not.toHaveBeenCalled();
      expect(mockChain.insert).not.toHaveBeenCalled();
    });

    it("refuses an account-level link whose merchant cannot manage that business", async () => {
      const { POST } = await import('./nodes/route');
      mockChain.limit = vi.fn().mockResolvedValue({ data: [{ merchant_id: 'm-1', business_id: null }], error: null });
      mockAuthorizeBusiness.mockResolvedValue({ ok: false, status: 404, error: 'Business not found' });

      const req = makeRequest('http://localhost:3000/api/lightning/nodes', {
        method: 'POST',
        body: JSON.stringify({ wallet_id: 'w-1', business_id: 'victim-biz' }),
        headers: { 'content-type': 'application/json' },
      });
      const res = await POST(req);

      expect(res.status).toBe(403);
      expect(mockAuthorizeBusiness).toHaveBeenCalledWith(expect.anything(), 'm-1', 'victim-biz', 'wallet.manage');
      expect(mockCreateUserWallet).not.toHaveBeenCalled();
    });

    it("accepts an account-level link whose merchant can manage that business", async () => {
      const { POST } = await import('./nodes/route');
      mockChain.limit = vi.fn().mockResolvedValue({ data: [{ merchant_id: 'm-1', business_id: null }], error: null });
      mockAuthorizeBusiness.mockResolvedValue({ ok: true, role: 'owner' });
      mockChain.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
      mockSingle.mockResolvedValueOnce({ data: { id: 'w-1', name: 'Test Wallet' }, error: null });
      mockCreateUserWallet.mockResolvedValue({
        id: 'lnbits-wallet-1', name: 'Test Wallet', adminkey: 'a', inkey: 'i', balance: 0,
      });
      mockChain.update = vi.fn().mockReturnValue(mockChain);
      mockSingle.mockResolvedValueOnce({ data: { id: 'node-1', status: 'active', wallet_id: 'w-1' }, error: null });

      const req = makeRequest('http://localhost:3000/api/lightning/nodes', {
        method: 'POST',
        body: JSON.stringify({ wallet_id: 'w-1', business_id: 'own-biz' }),
        headers: { 'content-type': 'application/json' },
      });
      const res = await POST(req);

      expect(res.status).toBe(201);
      expect(mockChain.insert).toHaveBeenCalledWith(expect.objectContaining({ business_id: 'own-biz' }));
    });
  });

  // ────────────────────────────────────
  // GET /api/lightning/nodes/:id
  // ────────────────────────────────────

  describe('GET /api/lightning/nodes/:id', () => {
    it('should return node on success', async () => {
      const { GET } = await import('./nodes/[id]/route');
      const fakeNode = { id: 'node-1', wallet_id: 'w-1', status: 'active' };
      mockGetNode.mockResolvedValue(fakeNode);

      const req = makeRequest('http://localhost:3000/api/lightning/nodes/node-1?wallet_id=w-1');
      const res = await GET(req, { params: Promise.resolve({ id: 'node-1' }) });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.data.node).toEqual(fakeNode);
    });

    it('should return 404 if node not found', async () => {
      const { GET } = await import('./nodes/[id]/route');
      mockGetNode.mockResolvedValue(null);

      const req = makeRequest('http://localhost:3000/api/lightning/nodes/bad?wallet_id=w-1');
      const res = await GET(req, { params: Promise.resolve({ id: 'bad' }) });
      const body = await res.json();

      expect(res.status).toBe(404);
      expect(body.success).toBe(false);
    });

    it('should not return another wallet node', async () => {
      const { GET } = await import('./nodes/[id]/route');
      mockGetNode.mockResolvedValue({ id: 'node-2', wallet_id: 'w-2', status: 'active' });

      const req = makeRequest('http://localhost:3000/api/lightning/nodes/node-2?wallet_id=w-1');
      const res = await GET(req, { params: Promise.resolve({ id: 'node-2' }) });

      expect(res.status).toBe(404);
    });
  });

  // ────────────────────────────────────
  // POST /api/lightning/offers
  // ────────────────────────────────────

  describe('POST /api/lightning/offers', () => {
    it('should return NOT_SUPPORTED', async () => {
      const { POST } = await import('./offers/route');
      const req = makeRequest('http://localhost:3000/api/lightning/offers', {
        method: 'POST',
        body: JSON.stringify({ node_id: 'n1', wallet_id: 'w1', description: 'test' }),
        headers: { 'content-type': 'application/json' },
      });
      const res = await POST(req);
      const body = await res.json();
      expect(res.status).toBe(400);
      expect(body.error.code).toBe('NOT_SUPPORTED');
    });
  });


  describe('GET /api/lightning/offers/:id', () => {
    it('should return offer with qr_uri', async () => {
      const { GET } = await import('./offers/[id]/route');
      const fakeOffer = { id: 'o-1', bolt12_offer: 'lno1abc', status: 'active' };
      mockGetOffer.mockResolvedValue(fakeOffer);

      const req = makeRequest('http://localhost:3000/api/lightning/offers/o-1');
      const res = await GET(req, { params: Promise.resolve({ id: 'o-1' }) });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data.offer).toEqual(fakeOffer);
      expect(body.data.qr_uri).toBe('lightning:lno1abc');
    });

    it('should return 404 if offer not found', async () => {
      const { GET } = await import('./offers/[id]/route');
      mockGetOffer.mockResolvedValue(null);

      const req = makeRequest('http://localhost:3000/api/lightning/offers/bad');
      const res = await GET(req, { params: Promise.resolve({ id: 'bad' }) });

      expect(res.status).toBe(404);
    });
  });

  // ────────────────────────────────────
  // GET /api/lightning/offers
  // ────────────────────────────────────

  describe('GET /api/lightning/offers', () => {
    it('should return 400 when node_id is provided without wallet_id', async () => {
      const { GET } = await import('./offers/route');
      const req = makeRequest(
        'http://localhost:3000/api/lightning/offers?business_id=b1&node_id=n1',
        { headers: { authorization: 'Bearer test-jwt' } }
      );
      const res = await GET(req);
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('should list offers with pagination', async () => {
      const { GET } = await import('./offers/route');
      mockListOffers.mockResolvedValue({
        offers: [{ id: 'o-1' }, { id: 'o-2' }],
        total: 2,
      });

      const req = makeRequest(
        'http://localhost:3000/api/lightning/offers?business_id=b1&limit=10&offset=0',
        { headers: { authorization: 'Bearer test-jwt' } }
      );
      const res = await GET(req);
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data.offers).toHaveLength(2);
      expect(body.data.total).toBe(2);
    });

    it('refuses an anonymous caller', async () => {
      const { GET } = await import('./offers/route');
      mockAuthenticateRequest.mockResolvedValue({ success: false, error: 'Missing authorization header' });

      const req = makeRequest('http://localhost:3000/api/lightning/offers?business_id=b1');
      const res = await GET(req);

      expect(res.status).toBe(401);
      expect(mockListOffers).not.toHaveBeenCalled();
    });

    it('refuses to list every business at once', async () => {
      const { GET } = await import('./offers/route');

      const req = makeRequest('http://localhost:3000/api/lightning/offers', {
        headers: { authorization: 'Bearer test-jwt' },
      });
      const res = await GET(req);
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.error.message).toMatch(/business_id is required/i);
      expect(mockListOffers).not.toHaveBeenCalled();
    });

    it('refuses a business the caller cannot read', async () => {
      const { GET } = await import('./offers/route');
      mockVerifyBusinessAccess.mockResolvedValue({ ok: false, error: 'Not your business', status: 403 });

      const req = makeRequest('http://localhost:3000/api/lightning/offers?business_id=someone-else', {
        headers: { authorization: 'Bearer test-jwt' },
      });
      const res = await GET(req);

      expect(res.status).toBe(403);
      expect(mockListOffers).not.toHaveBeenCalled();
    });

    it('refuses a business API key pointed at another business', async () => {
      const { GET } = await import('./offers/route');
      mockAuthenticateRequest.mockResolvedValue({
        success: true,
        context: { type: 'business', businessId: 'b1', merchantId: 'm-1', businessName: 'Biz', scopes: ['*'] },
      });

      const req = makeRequest('http://localhost:3000/api/lightning/offers?business_id=b2', {
        headers: { authorization: 'Bearer cp_live_key' },
      });
      const res = await GET(req);

      expect(res.status).toBe(403);
      expect(mockListOffers).not.toHaveBeenCalled();
    });

    it('caps the page size', async () => {
      const { GET } = await import('./offers/route');
      mockListOffers.mockResolvedValue({ offers: [], total: 0 });

      const req = makeRequest('http://localhost:3000/api/lightning/offers?business_id=b1&limit=100000', {
        headers: { authorization: 'Bearer test-jwt' },
      });
      await GET(req);

      expect(mockListOffers).toHaveBeenCalledWith(expect.objectContaining({ limit: 100 }));
    });
  });

  // ────────────────────────────────────
  // GET /api/lightning/payments
  // ────────────────────────────────────

  describe('GET /api/lightning/payments', () => {
    it('should require wallet_id before listing payments', async () => {
      const { GET } = await import('./payments/route');

      const req = makeRequest('http://localhost:3000/api/lightning/payments?node_id=n1');
      const res = await GET(req);
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('should list payments', async () => {
      const { GET } = await import('./payments/route');
      mockListPayments.mockResolvedValue({
        payments: [{ id: 'p-1', status: 'settled' }],
        total: 1,
      });
      mockGetNode.mockResolvedValue({ id: 'n1', wallet_id: 'w-1' } as any);

      const req = makeRequest('http://localhost:3000/api/lightning/payments?node_id=n1&wallet_id=w-1');
      const res = await GET(req);
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data.payments).toHaveLength(1);
    });

    it('should return empty list when no payments', async () => {
      const { GET } = await import('./payments/route');
      mockListPayments.mockResolvedValue({ payments: [], total: 0 });

      const req = makeRequest('http://localhost:3000/api/lightning/payments?wallet_id=w-1');
      const res = await GET(req);
      const body = await res.json();

      expect(body.data.payments).toHaveLength(0);
    });
  });

  describe('GET /api/lightning/nodes', () => {
    it('should reject unauthenticated node lookups before querying node data', async () => {
      const { GET } = await import('./nodes/route');
      mockAuthenticateWalletRequest.mockResolvedValue({
        success: false,
        error: 'Missing authorization header',
      });

      const req = makeRequest('http://localhost:3000/api/lightning/nodes?wallet_id=w-1');
      const res = await GET(req);

      expect(res.status).toBe(401);
      expect(mockChain.select).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/lightning/payments', () => {
    it.each([123, {}, [], true, '   '])(
      'should reject invalid bolt12 value %j before loading wallet keys',
      async (bolt12) => {
        const { POST } = await import('./payments/route');
        const req = makeRequest('http://localhost:3000/api/lightning/payments', {
          method: 'POST',
          body: JSON.stringify({ wallet_id: 'w-1', bolt12 }),
          headers: { 'content-type': 'application/json' },
        });

        const res = await POST(req);
        const body = await res.json();

        expect(res.status).toBe(400);
        expect(body.error.code).toBe('VALIDATION_ERROR');
        expect(mockAuthenticateWalletRequest).not.toHaveBeenCalled();
        expect(mockChain.select).not.toHaveBeenCalled();
        expect(mockPayInvoice).not.toHaveBeenCalled();
      }
    );

    it('should reject unauthenticated payment requests before loading wallet keys', async () => {
      const { POST } = await import('./payments/route');
      mockAuthenticateWalletRequest.mockResolvedValue({
        success: false,
        error: 'Missing authorization header',
      });

      const req = makeRequest('http://localhost:3000/api/lightning/payments', {
        method: 'POST',
        body: JSON.stringify({ wallet_id: 'w-1', bolt12: 'lnbc1invoice' }),
        headers: { 'content-type': 'application/json' },
      });
      const res = await POST(req);

      expect(res.status).toBe(401);
      expect(mockChain.select).not.toHaveBeenCalled();
      expect(mockPayInvoice).not.toHaveBeenCalled();
    });
  });

  // ────────────────────────────────────
  // GET /api/lightning/payments/:hash
  // ────────────────────────────────────

  describe('GET /api/lightning/payments/:hash', () => {
    it('should return payment by hash', async () => {
      const { GET } = await import('./payments/[hash]/route');
      const fakePayment = { id: 'p-1', node_id: 'node-1', payment_hash: 'abc123', status: 'settled' };
      mockGetPaymentStatus.mockResolvedValue(fakePayment);
      mockGetNode.mockResolvedValue({ id: 'node-1', wallet_id: 'w-1' });

      const req = makeRequest('http://localhost:3000/api/lightning/payments/abc123?wallet_id=w-1');
      const res = await GET(req, { params: Promise.resolve({ hash: 'abc123' }) });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data.payment).toEqual(fakePayment);
    });

    it('should return 404 if payment not found', async () => {
      const { GET } = await import('./payments/[hash]/route');
      mockGetPaymentStatus.mockResolvedValue(null);

      const req = makeRequest('http://localhost:3000/api/lightning/payments/bad?wallet_id=w-1');
      const res = await GET(req, { params: Promise.resolve({ hash: 'bad' }) });

      expect(res.status).toBe(404);
    });

    it('should not return another wallet payment', async () => {
      const { GET } = await import('./payments/[hash]/route');
      mockGetPaymentStatus.mockResolvedValue({
        id: 'p-2',
        node_id: 'node-2',
        payment_hash: 'other',
        status: 'settled',
      });
      mockGetNode.mockResolvedValue({ id: 'node-2', wallet_id: 'w-2' });

      const req = makeRequest('http://localhost:3000/api/lightning/payments/other?wallet_id=w-1');
      const res = await GET(req, { params: Promise.resolve({ hash: 'other' }) });

      expect(res.status).toBe(404);
    });
  });
});
