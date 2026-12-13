import { createHash, createHmac } from 'node:crypto';
import { SaxesParser } from 'saxes';
import { categorizeTransaction, type AccountKind } from './classify';
import { fromUnits, parseExactAmount, toUnits } from './decimal';
import { isCardPayoff } from './spend-rules';

export const OFX_MAX_BYTES = 2 * 1024 * 1024;
export const OFX_MAX_ROWS = 5000;

export class OfxInputError extends Error {}

interface Element {
  name: string;
  value: string;
  children: Element[];
}

export interface OfxRow {
  number: number;
  id: string;
  content: string;
  missingId: boolean;
  date: string;
  amount: string;
  type: string;
  payee: string;
  memo: string;
  category: string | null;
  correction: { id: string; action: 'REPLACE' | 'DELETE' } | null;
  reversal: string | null;
}

export interface OfxAccount {
  key: string;
  label: string;
  currency: string;
  kind: AccountKind;
  start: string | null;
  end: string | null;
  balance: string | null;
  balanceDate: string | null;
  moneyIn: string;
  moneyOut: string;
  rows: OfxRow[];
}

export interface OfxStatement {
  accounts: OfxAccount[];
  warnings: string[];
}

function invalid(message: string): never {
  throw new OfxInputError(message);
}

function decode(bytes: Uint8Array): string {
  if (bytes.length === 0 || bytes.length > OFX_MAX_BYTES) invalid('Choose a statement under 2 MiB.');
  const prefix = Buffer.from(bytes.subarray(0, 1024)).toString('latin1');
  let encoding = 'utf-8';
  if (prefix.startsWith('\xff\xfe') || prefix.startsWith('<\0')) encoding = 'utf-16le';
  else if (prefix.startsWith('\xfe\xff') || prefix.startsWith('\0<')) encoding = 'utf-16be';
  else if (!prefix.startsWith('\xef\xbb\xbf')) {
    const xml = /^\s*<\?xml\s[^?]*\bencoding\s*=\s*['"]([^'"]+)['"]/i.exec(prefix)?.[1];
    const sgml = /^CHARSET\s*:\s*([^\s<]+)/im.exec(prefix.split('<')[0])?.[1];
    const declaration = xml ?? sgml;
    if (declaration) {
      const normalized = declaration.toLowerCase();
      if (['1252', 'windows-1252', 'iso-8859-1', '8859-1', 'latin1'].includes(normalized)) encoding = 'windows-1252';
      else if (!['none', 'us-ascii', 'ascii', 'utf-8', 'utf8', '65001'].includes(normalized)) {
        invalid('This statement uses an unsupported text encoding.');
      }
    }
    if (declaration?.toUpperCase() === 'NONE' && /^ENCODING\s*:\s*(USASCII|ASCII)/im.test(prefix)) {
      encoding = 'windows-1252';
    }
  }
  try {
    const file = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(file)) invalid('The statement contains invalid text.');
    return file;
  } catch {
    return invalid('The statement could not be decoded as text.');
  }
}

function elements(bytes: Uint8Array): Element {
  const file = decode(bytes);
  if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(file)) invalid('Statements with XML document types or entities are not supported.');
  const root: Element = { name: '', value: '', children: [] };
  const stack = [root];
  let count = 0;
  const open = (name: string) => {
    if (++count > 100_000 || stack.length > 48) invalid('The statement exceeds the supported structure limits.');
    const element = { name, value: '', children: [] };
    stack.at(-1)!.children.push(element);
    stack.push(element);
  };
  const addText = (value: string) => {
    const current = stack.at(-1)!;
    current.value += value;
    if (current.value.length > 8192) invalid('A field in the statement is too long.');
  };
  const xml = /^\s*<\?(xml|ofx)(?:\s|\?)/i.test(file) || /^OFXHEADER\s*:\s*2\d\d/im.test(file)
    || (!/^\s*OFXHEADER\s*:/i.test(file) && /<\/CURDEF>/i.test(file));
  if (xml) {
    const parser = new SaxesParser();
    parser.on('error', () => invalid('The OFX XML structure is invalid.'));
    parser.on('doctype', () => invalid('Statements with XML document types are not supported.'));
    parser.on('opentag', (tag) => open(tag.name.toUpperCase()));
    parser.on('closetag', () => { stack.pop(); });
    parser.on('text', addText);
    parser.on('cdata', addText);
    parser.write(file.replace(/^OFXHEADER\s*:[^<]+/i, '')).close();
  } else {
    const begin = file.search(/<OFX\s*>/i);
    if (begin < 0 || (begin > 0 && !/^\s*OFXHEADER\s*:\s*1\d\d\b/i.test(file.slice(0, begin)))) {
      invalid('This file does not contain an OFX statement.');
    }
    const body = file.slice(begin);
    const tags = /<\/?[a-z][a-z0-9_.-]*\s*>|<!--[\s\S]*?-->/gi;
    let position = 0;
    for (const match of body.matchAll(tags)) {
      const token = match[0];
      const content = body.slice(position, match.index);
      position = match.index + token.length;
      if (content.includes('<')) invalid('The OFX SGML structure is invalid.');
      if (content.trim()) {
        addText(content.replace(/&(?:amp|lt|gt|quot|apos|#\d{1,7}|#x[0-9a-f]{1,6});/gi, (entity) => {
          const escapes: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
          const key = entity.slice(1, -1).toLowerCase();
          if (escapes[key]) return escapes[key];
          const point = key.startsWith('#x') ? parseInt(key.slice(2), 16) : Number(key.slice(1));
          if (point < 32 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) {
            return invalid('The statement contains an invalid character reference.');
          }
          return String.fromCodePoint(point);
        }));
      }
      if (token.startsWith('<!--')) continue;
      const closing = token.startsWith('</');
      const name = token.slice(closing ? 2 : 1, -1).trim().toUpperCase();
      const current = stack.at(-1)!;
      if (current.value.trim() && current.name !== (closing ? name : '')) {
        if (current.children.length) invalid('The OFX SGML structure is invalid.');
        stack.pop();
      }
      if (closing) {
        if (stack.length === 1 || stack.pop()!.name !== name) invalid('The OFX SGML structure is invalid.');
      } else {
        open(name);
      }
    }
    if (stack.length !== 1 || body.slice(position).trim()) invalid('The OFX SGML statement is incomplete.');
  }
  if (root.children.length !== 1 || root.children[0].name !== 'OFX') invalid('Expected one OFX document.');
  return root.children[0];
}

function child(node: Element, name: string): Element | undefined {
  const found = node.children.filter((entry) => entry.name === name);
  if (found.length > 1) invalid('A required statement field appears more than once.');
  return found[0];
}

function field(node: Element, name: string): string {
  const entry = child(node, name);
  if (entry?.children.length) invalid('A statement field contains an unexpected group.');
  return entry?.value.trim() ?? '';
}

export function validOfxDate(date: string): boolean {
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const value = new Date(date);
  return Number.isFinite(value.getTime()) && value.toISOString().slice(0, 10) === date;
}

function ofxDate(input: string): string {
  const date = /^(\d{4})(\d{2})(\d{2})(?:([01]\d|2[0-3])([0-5]\d)([0-5]\d|60)(?:\.\d{1,9})?)?(?:\[([+-]?\d{1,2}(?:\.\d{1,4})?)(?::[^\]\r\n]{1,24})?\])?$/.exec(input);
  if (!date || (date[7] && Math.abs(Number(date[7])) > 14)) invalid('A statement date or time zone is invalid.');
  const day = date.slice(1, 4).join('-');
  if (!validOfxDate(day)) invalid('A statement calendar date is invalid.');
  return day;
}

function exact(input: string): string {
  const value = parseExactAmount(input);
  if (value === null || input.includes(',')) invalid('A statement amount is invalid or has more than four decimal places.');
  return value;
}

const digest = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

export function parseOfx(bytes: Uint8Array, owner: string, key: string): OfxStatement {
  const node = elements(bytes);
  const warnings: string[] = [];
  const accounts = new Map<string, OfxAccount>();
  const unknown = (n: Element): boolean => n.name.startsWith('INVSTMT') || n.children.some(unknown);
  if (unknown(node)) warnings.push('This file includes investment data. Export bank and card statements separately to import them.');
  const expectedRows = (n: Element): number => Number(n.name === 'STMTTRN') + n.children.reduce((sum, next) => sum + expectedRows(next), 0);
  const total = expectedRows(node);
  if (total > OFX_MAX_ROWS) invalid('This statement has more than 5,000 transactions. Export a shorter period.');
  let number = 0;
  const occurrences = new Map<string, number>();
  const flows = new Map<string, { incoming: bigint; outgoing: bigint }>();
  const protectedId = (parts: unknown[]) => createHmac('sha256', key)
    .update(JSON.stringify([owner, ...parts])).digest('hex');
  for (const group of node.children) {
    const card = group.name === 'CREDITCARDMSGSRSV1';
    if (!card && group.name !== 'BANKMSGSRSV1') continue;
    for (const response of group.children) {
      if (response.name !== (card ? 'CCSTMTTRNRS' : 'STMTTRNRS')) continue;
      const statement = child(response, card ? 'CCSTMTRS' : 'STMTRS');
      const status = child(response, 'STATUS');
      if (!statement || (status && field(status, 'CODE') !== '0')) invalid('A bank or card statement response reports an error.');
      const identity = child(statement, card ? 'CCACCTFROM' : 'BANKACCTFROM');
      const accountNumber = identity && field(identity, 'ACCTID');
      const currency = field(statement, 'CURDEF').toUpperCase();
      if (!accountNumber || accountNumber.length > 128 || !/^[A-Z]{3}$/.test(currency)) {
        invalid('A bank or card statement is missing its account identifier or currency.');
      }
      const accountType = field(identity!, 'ACCTTYPE').toUpperCase();
      const institution = ['BANKID', 'BRANCHID', 'BROKERID'].map((name) => field(identity!, name));
      const accountKey = protectedId(['account', card, institution, accountNumber]);
      const kind = card ? 'credit' : ({ CHECKING: 'checking', SAVINGS: 'savings', MONEYMRKT: 'savings',
        CREDITLINE: 'loan', CD: 'savings' } as Record<string, AccountKind>)[accountType] ?? 'unknown';
      const suffix = accountNumber.length > 4 ? accountNumber.replace(/[^a-z0-9]/gi, '').slice(-4) : '';
      const label = `${card ? 'Credit card' : kind === 'unknown' ? 'Bank account' : kind[0].toUpperCase() + kind.slice(1)} ••••${suffix}`;
      const flow = flows.get(accountKey) ?? { incoming: 0n, outgoing: 0n };
      const account = accounts.get(accountKey) ?? {
        key: accountKey, label, currency, kind, start: null, end: null, balance: null,
        balanceDate: null, moneyIn: '0', moneyOut: '0', rows: [],
      };
      if (account.currency !== currency || account.kind !== kind) invalid('One account has conflicting currencies or account types.');
      const ledger = child(statement, 'LEDGERBAL');
      if (ledger) {
        const date = ofxDate(field(ledger, 'DTASOF'));
        const balance = exact(field(ledger, 'BALAMT'));
        if (account.balanceDate === date && account.balance !== balance) invalid('Two closing balances disagree for the same account and date.');
        if (!account.balanceDate || date >= account.balanceDate) {
          account.balance = balance;
          account.balanceDate = date;
        }
      }
      const list = child(statement, 'BANKTRANLIST');
      if (list) {
        const start = field(list, 'DTSTART');
        const end = field(list, 'DTEND');
        if (start && end && ofxDate(start) > ofxDate(end)) invalid('The statement date range is reversed.');
        const dates = (date: string) => {
          if (!account.start || date < account.start) account.start = date;
          if (!account.end || date > account.end) account.end = date;
        };
        if (start) dates(ofxDate(start));
        if (end) dates(ofxDate(end));
        for (const txn of list.children.filter((entry) => entry.name === 'STMTTRN')) {
          number++;
          const fitid = field(txn, 'FITID');
          const corrected = field(txn, 'CORRECTFITID');
          const action = field(txn, 'CORRECTACTION').toUpperCase();
          const reversed = field(txn, 'REVERSALFITID');
          if (action || corrected) {
            if (!fitid || !corrected || fitid === corrected || !['DELETE', 'REPLACE'].includes(action)) {
              invalid(`Transaction ${number} has an incomplete or invalid correction.`);
            }
          }
          const date = ofxDate(field(txn, 'DTPOSTED'));
          dates(date);
          const amount = exact(field(txn, 'TRNAMT'));
          const type = field(txn, 'TRNTYPE').toUpperCase();
          if (!/^[A-Z][A-Z0-9]{0,15}$/.test(type)) invalid(`Transaction ${number} has an invalid type.`);
          const payeeGroup = child(txn, 'PAYEE');
          const payee = field(txn, 'NAME') || (payeeGroup ? field(payeeGroup, 'NAME') : '');
          const memo = field(txn, 'MEMO');
          if (payee.length > 512 || memo.length > 2048 || [fitid, corrected, reversed].some((id) => id.length > 255)) {
            invalid(`Transaction ${number} contains a field that is too long.`);
          }
          const override = child(txn, 'CURRENCY') ?? child(txn, 'ORIGCURRENCY');
          const settlement = child(txn, 'CURRENCY');
          if (override && !/^[A-Z]{3}$/.test(field(override, 'CURSYM').toUpperCase())) {
            invalid(`Transaction ${number} has an invalid currency.`);
          }
          if (settlement && field(settlement, 'CURSYM').toUpperCase() !== currency) {
            invalid(`Transaction ${number} is in a different currency from its account.`);
          }
          const content = digest([date, amount, payee, memo, type, corrected, action, reversed]);
          const occurrenceKey = accountKey + content;
          const occurrence = (occurrences.get(occurrenceKey) ?? 0) + 1;
          occurrences.set(occurrenceKey, occurrence);
          const id = fitid ? protectedId(['fitid', accountKey, fitid]) : protectedId(['row', accountKey, content, occurrence]);
          const units = toUnits(amount);
          if (action !== 'DELETE' && units > 0n) flow.incoming += units;
          if (action !== 'DELETE' && units < 0n) flow.outgoing -= units;
          const transfer = type === 'XFER' || (card && type === 'PAYMENT')
            || isCardPayoff({ amount: Number(amount), payee, description: memo }, { is_liability: card });
          const inferred = categorizeTransaction({ payee, memo, amount: Number(amount) });
          account.rows.push({
            number, id, content, missingId: !fitid, date, amount, payee, memo, type,
            category: transfer ? 'transfer' : card && inferred === 'income' ? null : inferred,
            correction: corrected ? { id: protectedId(['fitid', accountKey, corrected]), action: action as 'DELETE' | 'REPLACE' } : null,
            reversal: reversed ? protectedId(['fitid', accountKey, reversed]) : null,
          });
        }
      }
      account.moneyIn = fromUnits(flow.incoming);
      account.moneyOut = fromUnits(flow.outgoing);
      flows.set(accountKey, flow);
      accounts.set(accountKey, account);
      if (accounts.size > 32) invalid('Import at most 32 accounts per file.');
    }
  }
  if (number !== total) warnings.push('Some transaction rows are outside a supported bank or card statement. No rows from this file can be saved.');
  if (!accounts.size && !warnings.length) invalid('No bank or credit card statement was found.');
  return { accounts: [...accounts.values()], warnings };
}

export interface OfxExportData {
  id: string;
  kind: AccountKind;
  currency: string;
  start: string;
  end: string;
  balance: string | null;
  balanceDate: string | null;
  rows: { id: string; date: string; amount: string; payee: string | null; memo: string | null; type: string | null }[];
}

export function renderOfx(data: OfxExportData): string {
  const escape = (value: string) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const date = (day: string) => day.replaceAll('-', '') + '120000';
  const card = data.kind === 'credit';
  const [messages, response, statement, account] = card
    ? ['CREDITCARDMSGSRSV1', 'CCSTMTTRNRS', 'CCSTMTRS', 'CCACCTFROM']
    : ['BANKMSGSRSV1', 'STMTTRNRS', 'STMTRS', 'BANKACCTFROM'];
  const field = (tag: string, value: string) => `<${tag}>${escape(value)}</${tag}>`;
  const status = '<STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS>';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<?OFX OFXHEADER="200" VERSION="203" SECURITY="NONE" OLDFILEUID="NONE" NEWFILEUID="NONE"?>',
    '<OFX><SIGNONMSGSRSV1><SONRS>' + status + field('DTSERVER', date(data.end)) + '<LANGUAGE>ENG</LANGUAGE></SONRS></SIGNONMSGSRSV1>',
    `<${messages}><${response}><TRNUID>0</TRNUID>${status}<${statement}>`,
    field('CURDEF', data.currency) + `<${account}>`,
    ...(card ? [] : [field('BANKID', 'CoinPay')]),
    field('ACCTID', data.id),
    ...(card ? [] : [field('ACCTTYPE', data.kind === 'savings' ? 'SAVINGS' : data.kind === 'loan' ? 'CREDITLINE' : 'CHECKING')]),
    `</${account}><BANKTRANLIST>`,
    field('DTSTART', date(data.start)) + field('DTEND', date(data.end)),
    ...data.rows.map((row) => '<STMTTRN>' + field('TRNTYPE', row.type ?? (row.amount.startsWith('-') ? 'DEBIT' : 'CREDIT'))
      + field('DTPOSTED', date(row.date)) + field('TRNAMT', row.amount) + field('FITID', row.id)
      + (row.payee ? field('NAME', row.payee.slice(0, 512)) : '')
      + (row.memo ? field('MEMO', row.memo.slice(0, 2048)) : '') + '</STMTTRN>'),
    '</BANKTRANLIST>',
    ...(data.balance !== null && data.balanceDate
      ? ['<LEDGERBAL>' + field('BALAMT', data.balance) + field('DTASOF', date(data.balanceDate)) + '</LEDGERBAL>']
      : []),
    `</${statement}></${response}></${messages}></OFX>`,
  ].join('\n') + '\n';
}
