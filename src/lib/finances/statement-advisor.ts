import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

const fields = {
  opening_balance: ['beginning balance', 'opening balance', 'previous balance'],
  closing_balance: ['ending balance', 'closing balance', 'new balance'],
  deposits: ['deposits and other credits', 'deposits and additions', 'total deposits'],
  withdrawals: ['withdrawals and other debits', 'total withdrawals'],
  fees: ['total fees charged', 'total fees'],
  interest: ['total interest charged', 'interest charged'],
  minimum_payment: ['minimum payment due'],
} as const;

// Only recognized labels followed by one printed decimal on their own line.
// No arbitrary PDF text, account identifiers, addresses, payees or document metadata are emitted.
export function statementFacts(text: string) {
  const facts: { field: string; amount: string; page: number }[] = [];
  const pages = text.split('\f').slice(0, 4);
  for (const [index, page] of pages.entries())
    for (const line of page.split(/\r?\n/)) {
      for (const [field, labels] of Object.entries(fields)) {
        const re = new RegExp(
          '^\\s*(?:' +
            labels.join('|') +
            ')\\s*:?\\s+(\\(?-?\\$?\\s*(?:\\d{1,3}(?:,\\d{3})+|\\d{1,12})\\.\\d{2}\\)?)\\s*$',
          'i'
        );
        const hit = line.match(re);
        if (!hit) continue;
        const n = hit[1].replace(/[$,\s]/g, '');
        if (!/^(?:-?\d+\.\d{2}|\(\d+\.\d{2}\))$/.test(n)) continue;
        const amount = n.startsWith('(') ? '-' + n.slice(1, -1) : n;
        if (!facts.some((f) => f.field === field && f.amount === amount && f.page === index + 1))
          facts.push({ field, amount, page: index + 1 });
        if (facts.length >= 60) return facts;
      }
    }
  return facts;
}

export function extractSummaryPages(bytes: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'prlimit',
      ['--as=536870912', '--cpu=6', '--', 'pdftotext', '-f', '1', '-l', '4', '-layout', '-', '-'],
      { encoding: 'utf8', maxBuffer: 256 * 1024, timeout: 8000, killSignal: 'SIGKILL' },
      (e, out) => (e ? reject(Error('PDF text could not be extracted')) : resolve(out))
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(bytes);
  });
}
export type Packet = {
  statement: number;
  account: number;
  period: string;
  currency: string;
  facts: ReturnType<typeof statementFacts>;
}[];
export const packetHash = (packet: Packet) =>
  createHash('sha256').update(JSON.stringify(packet)).digest('hex');
export async function analyzePacket(packet: Packet, token: string) {
  const r = await fetch('https://c0mpute.com/v1/chat/completions', {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(120000),
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      'x-c0mpute-lane': 'house',
    },
    body: JSON.stringify({
      model: 'auto',
      stream: false,
      max_tokens: 900,
      c0mpute: { lane: 'house' },
      messages: [
        {
          role: 'user',
          content:
            '/analyze Review these selected statement summary figures. Cite statement and page. Group by account and currency. Discuss observed balances, fees, interest and minimum payments only when present. Identify missing evidence and conflicts. Do not infer income, spending, financial advice or reconcile totals from an incomplete summary.\n' +
            JSON.stringify(packet),
        },
      ],
    }),
  });
  if (!r.ok)
    return {
      status: r.status === 401 ? 401 : r.status === 402 ? 402 : r.status === 429 ? 429 : 503,
      error:
        r.status === 402
          ? 'Add funds to your c0mpute balance.'
          : r.status === 401
            ? 'Check your c0mpute key.'
            : 'Private analysis is unavailable. No other node was tried.',
    } as const;
  if (r.headers.get('x-c0mpute-lane') !== 'house')
    return { status: 502, error: 'Private-lane receipt missing.' } as const;
  const b = await r.json();
  const content = b.choices?.[0]?.message?.content;
  if (b.x_c0mpute?.lane !== 'house' || typeof content !== 'string' || !content.trim())
    return { status: 502, error: 'Invalid private-lane response.' } as const;
  return { status: 200, analysis: content, chargedUsd: b.x_c0mpute?.charged_usd ?? null } as const;
}
