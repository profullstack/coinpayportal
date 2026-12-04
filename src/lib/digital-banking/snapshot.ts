// The portable read model is shared by the local server and the public examples.
// Decimal strings preserve the source's precision. Do not add a combined fiat/crypto total.
export type Position = {
  id: string;
  label: string;
  kind: 'deposit' | 'wallet';
  asset: string;
  network: string | null;
  balance: string;
};

export type MemberSnapshot = {
  version: 1;
  institution: string;
  asOf: string;
  positions: Position[];
  activity: { positionId: string; description: string; date: string; change: string }[];
};

function fail(): never { throw new Error('Invalid member snapshot. Check the documented v1 format.'); }
function obj(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const actual = Object.keys(value);
  if (actual.length !== keys.length || !keys.every(k => Object.hasOwn(value, k))) return fail();
  return value as Record<string, unknown>;
}
function label(value: unknown, limit = 100): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\p{Cc}]/u.test(value)) return fail();
  return value;
}
function amount(v: unknown): string {
  if (typeof v !== 'string' || !/^-?(?:0|[1-9]\d{0,39})(?:\.\d{1,30})?$/.test(v)) return fail();
  return v;
}
function timestamp(v: unknown): string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\dZ$/.test(v)) return fail();
  const n = Date.parse(v);
  if (!Number.isFinite(n) || new Date(n).toISOString() !== v.replace('Z', '.000Z')) return fail();
  return v;
}

export function readSnapshot(input: unknown): MemberSnapshot {
  const s = obj(input, ['version', 'institution', 'asOf', 'positions', 'activity']);
  if (s.version !== 1 || !Array.isArray(s.positions) || s.positions.length > 200 ||
      !Array.isArray(s.activity) || s.activity.length > 2000) return fail();
  const ids = new Set<string>();
  const positions = s.positions.map((item): Position => {
    const p = obj(item, ['id', 'label', 'kind', 'asset', 'network', 'balance']);
    const id = label(p.id, 64);
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || ids.has(id)) return fail();
    ids.add(id);
    if (p.kind !== 'deposit' && p.kind !== 'wallet') return fail();
    if (p.kind === 'deposit' && p.network !== null) return fail();
    const network = p.kind === 'wallet' ? label(p.network, 40) : null;
    const asset = label(p.asset, 16);
    if (!/^[A-Z0-9]+$/.test(asset)) return fail();
    return { id, label: label(p.label), kind: p.kind, asset, network, balance: amount(p.balance) };
  });
  const asOf = timestamp(s.asOf);
  const activity = s.activity.map(item => {
    const a = obj(item, ['positionId', 'description', 'date', 'change']);
    const positionId = label(a.positionId, 64);
    const date = timestamp(a.date);
    if (!ids.has(positionId) || date > asOf) return fail();
    return { positionId, description: label(a.description), date, change: amount(a.change) };
  });
  return { version: 1, institution: label(s.institution), asOf, positions, activity };
}
