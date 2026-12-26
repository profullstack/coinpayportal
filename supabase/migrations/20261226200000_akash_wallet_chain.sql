-- Akash (AKT) in the web wallet: 'AKT' joins the chains a wallet row may name.
-- Each list is the latest definition (20261224180000_nano_chain.sql) plus 'AKT'.

alter table public.wallet_addresses
  drop constraint if exists wallet_addresses_chain_check;
alter table public.wallet_addresses
  add constraint wallet_addresses_chain_check check (
    chain in (
      'BTC', 'BCH', 'ETH', 'POL', 'SOL',
      'DOGE', 'XRP', 'ADA', 'BNB', 'LN', 'NANO', 'AKT',
      'USDC_ETH', 'USDC_POL', 'USDC_SOL', 'USDC_BASE',
      'USDT_ETH', 'USDT_POL', 'USDT_SOL'
    )
  );

alter table public.wallet_transactions
  drop constraint if exists wallet_transactions_chain_check;
alter table public.wallet_transactions
  add constraint wallet_transactions_chain_check check (
    chain in (
      'BTC', 'BCH', 'ETH', 'POL', 'SOL',
      'DOGE', 'XRP', 'ADA', 'BNB', 'LN', 'NANO', 'AKT',
      'USDC_ETH', 'USDC_POL', 'USDC_SOL', 'USDC_BASE',
      'USDT_ETH', 'USDT_POL', 'USDT_SOL'
    )
  );
