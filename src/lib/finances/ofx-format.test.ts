import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OfxInputError, parseOfx, renderOfx } from './ofx-format';

const sample = readFileSync('public/finance-sample.ofx', 'utf8');
const parse = (input: string | Uint8Array, owner = 'synthetic-owner') =>
  parseOfx(typeof input === 'string' ? Buffer.from(input) : input, owner, 'synthetic-key');

const transaction = '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261001235959[-7:PDT]<TRNAMT>-12.0101<NAME>Cafe</STMTTRN>';
const sampleWith = (rows: string) => sample.replace(/<STMTTRN>[\s\S]*<\/STMTTRN>/, rows);

describe('OFX statements', () => {
  it('reads SGML with bank-local dates and exact totals', () => {
    const { accounts } = parse(sample);
    expect(accounts[0]).toMatchObject({
      label: 'Checking ••••0142', start: '2026-10-01', end: '2026-10-31',
      moneyIn: '4200', moneyOut: '2500', balance: '2700',
    });
    expect(accounts[0].rows[0]).toMatchObject({ date: '2026-10-02', amount: '4200' });
    expect(JSON.stringify(accounts)).not.toContain('fictional-0142');
    expect(parse(sample, 'another-owner').accounts[0].rows[0].id).not.toBe(accounts[0].rows[0].id);
  });

  it('reads legacy Windows-1252 characters and preserves identical purchases without IDs', () => {
    const file = sampleWith(transaction.repeat(2)).replaceAll('Cafe', 'Café');
    const parsed = parse(Buffer.from(file, 'latin1')).accounts[0];
    expect(parsed.moneyOut).toBe('24.0202');
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toMatchObject({ date: '2026-10-01', amount: '-12.0101', missingId: true, payee: 'Café' });
    expect(parsed.rows[0].id).not.toBe(parsed.rows[1].id);
    expect(parse(Buffer.from(file, 'latin1')).accounts[0].rows).toEqual(parsed.rows);
  });

  it('groups currencies by account and blocks an account with conflicting settlement currency', () => {
    const bank = sample.match(/<STMTTRNRS>[\s\S]*<\/STMTTRNRS>/)?.[0] ?? '';
    const mixed = sample.replace('</BANKMSGSRSV1>',
      bank.replaceAll('USD', 'EUR').replace('fictional-0142', 'fictional-8095') + '</BANKMSGSRSV1>');
    expect(parse(mixed).accounts.map((a) => a.currency)).toEqual(['USD', 'EUR']);
    expect(() => parse(sample.replace('</BANKMSGSRSV1>', bank.replaceAll('USD', 'EUR') + '</BANKMSGSRSV1>')))
      .toThrow('conflicting currencies');
  });

  it('flags unsupported investment or out-of-context data', () => {
    expect(parse(sample.replace('</OFX>', '<INVSTMTMSGSRSV1></INVSTMTMSGSRSV1></OFX>')).warnings).toHaveLength(1);
    expect(parse(sample.replace('</OFX>', transaction + '</OFX>')).warnings[0]).toContain('outside');
  });

  it('blocks malformed structures, malformed dates, subprecision, and entity declarations', () => {
    for (const invalid of [
      sample.replace('</BANKTRANLIST>', ''),
      sampleWith(transaction.replace('20261001', '20260230')),
      sampleWith(transaction.replace('-12.0101', '-12.01001')),
      '<!DOCTYPE OFX [<!ENTITY e SYSTEM "file:///etc/passwd">]><OFX>&e;</OFX>',
      '<?xml version="1.0"?><OFX><BANKMSGSRSV1></OFX>',
    ]) expect(() => parse(invalid)).toThrow(OfxInputError);
  });

  it('keeps explicit corrections and reversals separate from amounts', () => {
    const file = sampleWith(transaction.replace('<TRNAMT>', '<FITID>x<CORRECTFITID>original<CORRECTACTION>DELETE<TRNAMT>')
      + transaction.replace('<TRNAMT>', '<FITID>bounce<REVERSALFITID>original<TRNAMT>'));
    const [first, second] = parse(file).accounts[0].rows;
    expect(first.correction?.action).toBe('DELETE');
    expect(first.correction?.id).toBe(second.reversal);
    expect(parse(file).accounts[0].moneyOut).toBe('12.0101');
  });

  it('round-trips exact decimals, stable IDs, XML escaping, card payments and UTF-16', () => {
    const data = {
      id: 'test-card-001', kind: 'credit' as const, currency: 'EUR', start: '2026-10-01',
      end: '2026-10-31', balance: '-43.1111', balanceDate: '2026-10-31',
      rows: [
        { id: 'long-1', date: '2026-10-02', amount: '-9007199254740993.1123', payee: 'Hôtel & <Art>', memo: 'a > b', type: 'DEBIT' },
        { id: 'long-2', date: '2026-10-03', amount: '20.0100', payee: 'Card payment', memo: '', type: 'PAYMENT' },
      ],
    };
    const xml = renderOfx(data);
    expect(xml).toContain('<FITID>long-1</FITID>');
    expect(xml).toContain('Hôtel &amp; &lt;Art&gt;');
    const decoded = parse(Buffer.from('\ufeff' + xml.replace('UTF-8', 'UTF-16'), 'utf16le'));
    expect(decoded.accounts[0]).toMatchObject({ kind: 'credit', currency: 'EUR', balance: '-43.1111' });
    expect(decoded.accounts[0].rows[0]).toMatchObject({ amount: '-9007199254740993.1123', payee: 'Hôtel & <Art>', memo: 'a > b' });
    expect(decoded.accounts[0].rows[1]).toMatchObject({ amount: '20.01', category: 'transfer' });
    expect(renderOfx(data)).toBe(xml);
  });
});
