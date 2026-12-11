import { afterEach, describe, expect, it } from 'vitest';
import { isRetiredAddress, RETIRED_PAYOUT_ADDRESSES } from './retired-addresses';
import { validateWalletAddress } from './validate-address';

describe('retired payout addresses', () => {
  afterEach(() => { delete process.env.RETIRED_PAYOUT_ADDRESSES; });

  it('matches every listed address', () => {
    for (const a of RETIRED_PAYOUT_ADDRESSES) expect(isRetiredAddress(a)).toBe(true);
  });

  it('ignores EVM case and the bitcoincash: prefix', () => {
    expect(isRetiredAddress('0x3B5366CC2C35EE227AA8AC409D9A56638CA53FA8')).toBe(true);
    expect(isRetiredAddress('qqcyts7us3jsqtqnrdl3c2gdy88h5n80m5entgyxnm')).toBe(true);
    expect(isRetiredAddress(' bitcoincash:qqcyts7us3jsqtqnrdl3c2gdy88h5n80m5entgyxnm ')).toBe(true);
  });

  it('does not match current wallets or empty input', () => {
    expect(isRetiredAddress('0xEBcEB7b0E8BbC411E7c0AFF3bebc4e5EF54b9702')).toBe(false);
    expect(isRetiredAddress('bitcoincash:qqamn47g9y8027uaf24zz3pmarpydjv8xuf04g9uf3')).toBe(false);
    expect(isRetiredAddress('')).toBe(false);
    expect(isRetiredAddress(null)).toBe(false);
  });

  it('takes extra addresses from RETIRED_PAYOUT_ADDRESSES', () => {
    const extra = '0x1111111111111111111111111111111111111111';
    expect(isRetiredAddress(extra)).toBe(false);
    process.env.RETIRED_PAYOUT_ADDRESSES = `foo, ${extra.toUpperCase().replace('0X', '0x')}`;
    expect(isRetiredAddress(extra)).toBe(true);
  });

  it('refuses a retired address as a saved payout wallet', () => {
    const r = validateWalletAddress('0x3b5366CC2C35eE227Aa8ac409D9A56638CA53FA8', 'ETH');
    expect(r.ok).toBe(false);
  });
});
