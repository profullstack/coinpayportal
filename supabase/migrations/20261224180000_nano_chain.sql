-- Nano (XNO) as a payment chain: 'NANO'.
--
-- Every CHECK constraint that enumerates the chains a row may name is widened
-- with 'NANO'. Each list below is the latest definition of that constraint
-- (see the migration named beside it) plus 'NANO'; nothing is removed.
-- Widening a CHECK is safe against existing rows (every stored value already
-- satisfies the narrower list). payment_addresses.cryptocurrency and
-- system_wallet_indexes.cryptocurrency have no CHECK; both are varchar(10),
-- which 'NANO' fits.

-- Prior: 20261017160000_usdt_tron_chain.sql
alter table public.payments
  drop constraint if exists payments_blockchain_check;
alter table public.payments
  add constraint payments_blockchain_check check (
    blockchain = any (array[
      'BTC', 'BCH', 'ETH', 'POL', 'SOL',
      'DOGE', 'XRP', 'ADA', 'BNB', 'NANO',
      'USDT', 'USDT_ETH', 'USDT_POL', 'USDT_SOL', 'USDT_TRON',
      'USDC', 'USDC_ETH', 'USDC_POL', 'USDC_SOL', 'USDC_BASE',
      -- legacy, pre-POL-rename
      'MATIC', 'USDC_MATIC'
    ])
  );

-- Prior: 20261017160000_usdt_tron_chain.sql
alter table public.business_wallets
  drop constraint if exists business_wallets_cryptocurrency_check;
alter table public.business_wallets
  add constraint business_wallets_cryptocurrency_check check (
    cryptocurrency = any (array[
      'BTC', 'BCH', 'ETH', 'POL', 'SOL',
      'DOGE', 'XRP', 'ADA', 'BNB', 'NANO',
      'USDT', 'USDT_ETH', 'USDT_POL', 'USDT_SOL', 'USDT_TRON',
      'USDC', 'USDC_ETH', 'USDC_POL', 'USDC_SOL', 'USDC_BASE'
    ])
  );

-- Prior: 20261017160000_usdt_tron_chain.sql
alter table public.merchant_wallets
  drop constraint if exists merchant_wallets_cryptocurrency_check;
alter table public.merchant_wallets
  add constraint merchant_wallets_cryptocurrency_check check (
    cryptocurrency = any (array[
      'BTC', 'BCH', 'ETH', 'POL', 'SOL',
      'DOGE', 'XRP', 'ADA', 'BNB', 'NANO',
      'USDT', 'USDT_ETH', 'USDT_POL', 'USDT_SOL', 'USDT_TRON',
      'USDC', 'USDC_ETH', 'USDC_POL', 'USDC_SOL', 'USDC_BASE'
    ])
  );

-- Web-wallet tables. Prior: 20260416000000_add_usdc_base_chain.sql
alter table public.wallet_addresses
  drop constraint if exists wallet_addresses_chain_check;
alter table public.wallet_addresses
  add constraint wallet_addresses_chain_check check (
    chain in (
      'BTC', 'BCH', 'ETH', 'POL', 'SOL',
      'DOGE', 'XRP', 'ADA', 'BNB', 'LN', 'NANO',
      'USDC_ETH', 'USDC_POL', 'USDC_SOL', 'USDC_BASE',
      'USDT_ETH', 'USDT_POL', 'USDT_SOL'
    )
  );

-- Prior: 20260416000000_add_usdc_base_chain.sql
alter table public.wallet_transactions
  drop constraint if exists wallet_transactions_chain_check;
alter table public.wallet_transactions
  add constraint wallet_transactions_chain_check check (
    chain in (
      'BTC', 'BCH', 'ETH', 'POL', 'SOL',
      'DOGE', 'XRP', 'ADA', 'BNB', 'LN', 'NANO',
      'USDC_ETH', 'USDC_POL', 'USDC_SOL', 'USDC_BASE',
      'USDT_ETH', 'USDT_POL', 'USDT_SOL'
    )
  );

-- Prior: 20260819190000_collection_blockchain_check_token_variants.sql
alter table public.business_collection_payments
  drop constraint if exists business_collection_payments_blockchain_check;
alter table public.business_collection_payments
  add constraint business_collection_payments_blockchain_check check (
    blockchain = any (array[
      'BTC', 'BCH', 'ETH', 'POL', 'SOL',
      'DOGE', 'XRP', 'ADA', 'BNB', 'NANO',
      'USDT', 'USDT_ETH', 'USDT_POL', 'USDT_SOL',
      'USDC', 'USDC_ETH', 'USDC_POL', 'USDC_SOL', 'USDC_BASE'
    ]::text[])
  );

-- Prior: 20260301000000_multisig_escrow.sql
alter table public.escrows
  drop constraint if exists escrows_chain_check;
alter table public.escrows
  add constraint escrows_chain_check check (
    chain in (
      'BTC', 'BCH', 'ETH', 'POL', 'SOL',
      'DOGE', 'XRP', 'ADA', 'BNB', 'NANO',
      'USDT', 'USDC',
      'USDC_ETH', 'USDC_POL', 'USDC_SOL',
      'BASE', 'ARB', 'OP', 'AVAX',
      'LTC'
    )
  );
