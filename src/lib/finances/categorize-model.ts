import 'server-only';
import { c0mputeChat, hasC0mpute } from '@/lib/ai/c0mpute';
import { TAX_CATEGORIES, isTaxCategory, type TaxCategory } from './tax';

/**
 * Language-model categorisation for the books.
 *
 * Runs on the c0mpute network, only where `C0MPUTE_API_KEY` is configured, and
 * only over rows the rules and heuristics could not settle. It suggests; it
 * never confirms: the confidence is capped below the books' auto-accept bar.
 * Everything it returns lands in the `suggested_*` columns with the model's
 * own confidence, and the review queue is where a person accepts it. The
 * model sees payee, description, memo, the sign and magnitude of the
 * amount, and the account's kind and scope — never balances, never other
 * merchants' data.
 */

const SPEND_CATEGORIES = [
  'income', 'transfer', 'payment', 'fees', 'groceries', 'dining', 'transport', 'fuel', 'travel',
  'shopping', 'utilities', 'software', 'advertising', 'health', 'entertainment', 'insurance', 'taxes', 'cash', 'other',
] as const;

export interface ModelInputRow {
  id: string;
  payee: string | null;
  description: string | null;
  memo: string | null;
  /** Signed decimal string; positive is money in. */
  amount: string;
  currency: string;
  accountName: string;
  accountKind: string;
  accountScope: string;
}

export interface ModelSuggestion {
  id: string;
  category: (typeof SPEND_CATEGORIES)[number];
  taxCategory: TaxCategory;
  scope: 'business' | 'personal';
  confidence: number;
  reason: string;
}

export function isModelCategorizationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return hasC0mpute(env) && env.FINANCES_MODEL_CATEGORIZATION !== 'false';
}

/** Rows per request: the network's models are small and lose track of long lists. */
const BATCH = 10;
/** Below AUTO_ACCEPT_CONFIDENCE in ./books.ts: a small model's own certainty never books a row unseen. */
export const MAX_MODEL_CONFIDENCE = 0.85;

const SYSTEM = `You are a bookkeeper's assistant categorising bank and card transactions for a small US business owner who also has personal accounts.

For every transaction you are given, return the spend category, the tax category (a Schedule C style bucket used for bookkeeping only, not tax advice), whether it belongs to the business or personal books, a confidence from 0 to 1, and a reason of at most twelve words.

Rules:
- A transfer between the owner's own accounts, a credit-card payment, or a loan payment is category "transfer"/"payment" and tax category "transfer".
- Estimated tax payments to the IRS or a state are "income_tax_payment".
- Money into a business account from customers or platforms is "income_gross_receipts". Refunds and interest are "income_other".
- Meals are "meals"; software, SaaS, domains, hosting and cloud are "software_subscriptions"; ads on Google, Meta, Reddit, X, LinkedIn are "advertising"; bank, Stripe, PayPal, Coinbase fees are "bank_fees".
- Anything that is clearly a personal purchase is "personal" regardless of which account paid for it.
- When you cannot tell, use "uncategorized" with a low confidence rather than guessing.
- Confidence above 0.9 only when the merchant name alone makes the answer certain.

Category is one of: ${SPEND_CATEGORIES.join(', ')}.
Tax category is one of: ${TAX_CATEGORIES.join(', ')}.
Scope is "business" or "personal".

Answer with only a JSON array, one object per transaction, using the "n" you were given:
[{"n":1,"category":"software","tax_category":"software_subscriptions","scope":"business","confidence":0.8,"reason":"hosting provider"}]`;

/**
 * No c0mpute model answered. The caller finishes with rules and heuristics and
 * records why.
 */
export class ModelUnavailableError extends Error {
  code = 'model_unavailable' as const;
  status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

/** Read the model's array, keeping only items with a known row number and allowed values. */
export function parseSuggestions(text: string, batch: Array<{ id: string }>): ModelSuggestion[] {
  const json = text.match(/\[[\s\S]*\]/)?.[0];
  if (!json) throw new Error('no JSON array in the answer');
  const out: ModelSuggestion[] = [];
  for (const raw of JSON.parse(json) as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const row = batch[Number(item.n) - 1];
    const category = SPEND_CATEGORIES.find((c) => c === item.category);
    if (!row || !category || !isTaxCategory(item.tax_category)) continue;
    if (item.scope !== 'business' && item.scope !== 'personal') continue;
    const confidence = typeof item.confidence === 'number' ? Math.min(MAX_MODEL_CONFIDENCE, Math.max(0, item.confidence)) : 0;
    out.push({
      id: row.id,
      category,
      taxCategory: item.tax_category,
      scope: item.scope,
      confidence,
      reason: String(item.reason ?? '').slice(0, 200),
    });
  }
  if (out.length === 0) throw new Error('no usable suggestion in the answer');
  return out;
}

/** Categorise up to `BATCH` rows per request; returns suggestions keyed by id. */
export async function categorizeWithModel(rows: ModelInputRow[]): Promise<Map<string, ModelSuggestion>> {
  const out = new Map<string, ModelSuggestion>();
  if (!isModelCategorizationEnabled() || rows.length === 0) return out;

  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    const lines = batch.map((r, k) =>
      JSON.stringify({
        n: k + 1,
        payee: r.payee,
        description: r.description,
        memo: r.memo,
        amount: r.amount,
        currency: r.currency,
        account: r.accountName,
        account_kind: r.accountKind,
        account_scope: r.accountScope,
      }),
    );
    try {
      const { value } = await c0mputeChat(
        [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: `Categorise these transactions.\n\n${lines.join('\n')}` },
        ],
        { accept: (text) => parseSuggestions(text, batch), maxTokens: 120 * batch.length + 200, temperature: 0, timeoutMs: 90_000 },
      );
      for (const s of value) out.set(s.id, s);
    } catch (err) {
      // Keep what earlier batches gave; the next chunk finds out for itself
      // whether the network is back.
      if (out.size > 0) return out;
      throw new ModelUnavailableError(err instanceof Error ? err.message : String(err));
    }
  }
  return out;
}
