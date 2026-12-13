export interface OfxCandidate {
  id: string;
  date: string;
  amount: string;
  payee: string;
  reason: string;
}

export interface OfxReviewRow {
  number: number;
  date: string;
  amount: string;
  payee: string;
  state: 'new' | 'repeated' | 'uncertain';
  reason: string;
  candidates: OfxCandidate[];
  skipOnly: boolean;
}

export interface OfxReviewAccount {
  key: string;
  accountId: string | null;
  matched: boolean;
  label: string;
  currency: string;
  start: string | null;
  end: string | null;
  balance: string | null;
  balanceDate: string | null;
  balanceNote: string | null;
  moneyIn: string;
  moneyOut: string;
  newCount: number;
  repeatedCount: number;
  uncertainCount: number;
  rows: OfxReviewRow[];
}

export interface OfxPreview {
  id: string;
  reviewToken: string;
  accounts: OfxReviewAccount[];
  warnings: string[];
}

export interface OfxReceipt {
  id: string;
  added: number;
  corrected: number;
  skipped: number;
}

export interface OfxBatch extends OfxReceipt {
  committedAt: string;
  undoneAt: string | null;
}

export type OfxDecisions = Record<number, 'import' | 'skip'>;
