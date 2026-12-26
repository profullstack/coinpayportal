-- Akash (AKT) as a payment chain across the payment, wallet-config and escrow tables that enumerates chains.
-- Each CHECK below is the latest definition (20261224180000_nano_chain.sql)
-- with 'AKT' added. Widening a CHECK is safe: every stored value already
-- satisfies the narrower list. varchar(10) columns with no CHECK already fit.
--
alter table public.payments
  drop constraint if exists payments_blockchain_check;
alter table public.payments
  add constraint payments_blockchain_check check (
    blockchain = any (array[
      'BTC', 'BCH', 'ETH', 'POL', 'SOL',
      'DOGE', 'XRP', 'ADA', 'BNB', 'NANO', 'AKT',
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
      'DOGE', 'XRP', 'ADA', 'BNB', 'NANO', 'AKT',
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
      'DOGE', 'XRP', 'ADA', 'BNB', 'NANO', 'AKT',
      'USDT', 'USDT_ETH', 'USDT_POL', 'USDT_SOL', 'USDT_TRON',
      'USDC', 'USDC_ETH', 'USDC_POL', 'USDC_SOL', 'USDC_BASE'
    ])
  );

-- Web-wallet tables. Prior: 20260416000000_add_usdc_base_chain.sql
-- Prior: 20260416000000_add_usdc_base_chain.sql
-- Prior: 20260819190000_collection_blockchain_check_token_variants.sql
alter table public.business_collection_payments
  drop constraint if exists business_collection_payments_blockchain_check;
alter table public.business_collection_payments
  add constraint business_collection_payments_blockchain_check check (
    blockchain = any (array[
      'BTC', 'BCH', 'ETH', 'POL', 'SOL',
      'DOGE', 'XRP', 'ADA', 'BNB', 'NANO', 'AKT',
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
      'DOGE', 'XRP', 'ADA', 'BNB', 'NANO', 'AKT',
      'USDT', 'USDC',
      'USDC_ETH', 'USDC_POL', 'USDC_SOL',
      'BASE', 'ARB', 'OP', 'AVAX',
      'LTC'
    )
  );
