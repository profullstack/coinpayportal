import { encryptLnKey, lnKeyEncryptionConfigured } from '@/lib/lightning/key-encryption';
import { NextRequest } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { walletSuccess, WalletErrors } from '@/lib/web-wallet/response';
import { createUserWallet, waitForExtensions } from '@/lib/lightning/lnbits';
import { authorizeWalletRequest } from '../wallet-auth';
import { authorizeBusiness } from '@/lib/auth/authz';
import type { SupabaseClient } from '@supabase/supabase-js';

function getSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Supabase not configured');
  return createClient(url, key);
}

/**
 * A wallet may attach its Lightning node only to a business it is linked to:
 * a link scoped to that business, or an account-level link whose merchant can
 * manage the business's wallets. The wallet signature proves who holds the
 * wallet, not which merchant's books the node belongs to.
 */
async function walletMayUseBusiness(
  supabase: SupabaseClient,
  walletId: string,
  businessId: string
): Promise<boolean> {
  const { data: links } = await supabase
    .from('wallet_account_links')
    .select('merchant_id, business_id')
    .eq('wallet_id', walletId)
    .limit(100);
  const rows = (links ?? []) as Array<{ merchant_id: string; business_id: string | null }>;
  if (rows.some((link) => link.business_id === businessId)) return true;
  for (const link of rows) {
    if (link.business_id) continue;
    const authz = await authorizeBusiness(supabase, link.merchant_id, businessId, 'wallet.manage');
    if (authz.ok) return true;
  }
  return false;
}

/**
 * GET /api/lightning/nodes?wallet_id=...
 * Get the LN node for a wallet.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const walletId = searchParams.get('wallet_id');

    if (!walletId) {
      return WalletErrors.badRequest('VALIDATION_ERROR', 'wallet_id is required');
    }

    const supabase = getSupabase();
    const authError = await authorizeWalletRequest(supabase, request, walletId);
    if (authError) return authError;

    const { data: node, error } = await supabase
      .from('ln_nodes')
      .select('id, wallet_id, lnbits_wallet_id, node_pubkey, status, created_at')
      .eq('wallet_id', walletId)
      .maybeSingle();

    if (error) {
      console.error('[Lightning] GET /nodes error:', error);
      return WalletErrors.serverError(error.message);
    }

    if (!node) {
      return walletSuccess({ node: null });
    }

    return walletSuccess({ node });
  } catch (error) {
    console.error('[Lightning] GET /nodes error:', error);
    return WalletErrors.serverError((error as Error).message);
  }
}

/**
 * POST /api/lightning/nodes
 * Provision a Lightning wallet for a wallet.
 * Provision a Lightning wallet via LNbits.
 */
export async function POST(request: NextRequest) {
  try {
    const rawBody = await request.text();
    const body = JSON.parse(rawBody);
    const { wallet_id, business_id } = body;

    if (!wallet_id) {
      return WalletErrors.badRequest('VALIDATION_ERROR', 'wallet_id is required');
    }

    // NEW-20: this route used to require a valid BIP-39 mnemonic, validate it,
    // and then never use it. Provisioning is a custodial LNbits wallet — there
    // is no signer here and nothing to derive — so the only effect was to make
    // every client transmit the master seed for the whole wallet, over the
    // wire, into request logs, to buy nothing. The seed reconstructs every key
    // on every chain; it is the one secret that must never leave the device.
    //
    // Callers are already authenticated by `authorizeWalletRequest`, which
    // verifies a signature over the request body — proof of possession without
    // disclosure, which is what was wanted in the first place.
    //
    // Older SDK builds still send the field. Rejecting them would break
    // provisioning for anyone who has not upgraded, so it is accepted and
    // discarded, with a warning naming the wallet so the stragglers are
    // visible.
    if (body.mnemonic !== undefined) {
      console.warn(
        `[Lightning] POST /nodes received a deprecated 'mnemonic' field for wallet ${wallet_id}; ` +
          'it is ignored. Upgrade the client — the seed must not be transmitted.'
      );
    }

    const supabase = getSupabase();
    const authError = await authorizeWalletRequest(supabase, request, wallet_id, rawBody);
    if (authError) return authError;

    // `business_id` was stored on the node as sent, so any wallet could file its
    // node (and the offers that default to the node's business) under another
    // merchant's business. It is optional; when given it must be one this
    // wallet is linked to.
    if (business_id !== undefined && business_id !== null && business_id !== '') {
      if (typeof business_id !== 'string') {
        return WalletErrors.badRequest('VALIDATION_ERROR', 'business_id must be a string');
      }
      if (!(await walletMayUseBusiness(supabase, wallet_id, business_id))) {
        return WalletErrors.forbidden('This wallet is not linked to that business');
      }
    }

    // Check if node already exists for this wallet (idempotent)
    const { data: existing } = await supabase
      .from('ln_nodes')
      .select('*')
      .eq('wallet_id', wallet_id)
      .maybeSingle();

    if (existing) {
      return walletSuccess({ node: existing }, 200);
    }


    // Fail closed before LNbits is called: the wallet's keys could not be
    // stored encrypted, and they are never stored in plaintext.
    if (!lnKeyEncryptionConfigured()) {
      return WalletErrors.serverError('Lightning is not configured on this server');
    }

    // Create an LNbits wallet on the droplet for this web wallet
    const { data: walletRow } = await supabase
      .from('wallets')
      .select('id, name')
      .eq('id', wallet_id)
      .single();

    const walletName = (walletRow as { name?: string } | null)?.name || wallet_id;
    const lnbitsWallet = await createUserWallet(walletName);

    console.log('[Lightning] Created LNbits wallet:', lnbitsWallet.id, 'for web wallet:', wallet_id);

    // Store LNbits keys on the wallet record
    await supabase
      .from('wallets')
      .update({
        ln_wallet_inkey: encryptLnKey(lnbitsWallet.inkey),
        ln_wallet_adminkey: encryptLnKey(lnbitsWallet.adminkey),
      })
      .eq('id', wallet_id);

    // Create ln_nodes record
    const { data: node, error } = await supabase
      .from('ln_nodes')
      .insert({
        wallet_id,
        business_id: business_id || null,
        lnbits_wallet_id: lnbitsWallet.id,
        node_pubkey: null,
        status: 'active',
      })
      .select()
      .single();

    if (error) {
      throw new Error('Failed to create node record: ' + error.message);
    }

    // Wait for lnurlp extension to be enabled by the droplet's auto-enable timer
    await waitForExtensions(lnbitsWallet.inkey);

    return walletSuccess({ node }, 201);
  } catch (error) {
    const msg = (error as Error).message || 'Unknown error';
    console.error('[Lightning] POST /nodes error:', msg);
    const safeMsg = msg.includes('not configured') ? msg
      : msg.includes('already exists') ? 'A Lightning node already exists for this wallet'
      : 'Lightning node provisioning failed: ' + msg;
    return WalletErrors.serverError(safeMsg);
  }
}
