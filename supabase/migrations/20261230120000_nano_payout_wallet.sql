-- A Nano (XNO) payout wallet family: 'nano'.
--
-- business_payout_wallets.family only allowed 'evm' (20261028100000). NANO
-- payouts send from their own keyed wallet, because Nano keys are Ed25519 over
-- blake2b and cannot share the EVM key. Widening the CHECK is safe against
-- existing rows; unique (business_id, family) still allows one wallet per
-- family per business.

alter table public.business_payout_wallets
  drop constraint if exists business_payout_wallets_family_check;
alter table public.business_payout_wallets
  add constraint business_payout_wallets_family_check check (family in ('evm', 'nano'));
