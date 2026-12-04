import { expect, it } from 'vitest';
import { creationIdentity } from './creation';
const event = 'a'.repeat(64),
  source = {
    provider: 'c0mpute_git',
    repository: 'c0mpute-git:' + 'b'.repeat(64),
    event_id: event,
    payer_ref: 'c'.repeat(64),
  };
const key = 'c0mpute-git:' + event;
const base = { amount: 1, currency: 'USD', source_reference: source, source_rate_limit: 20 };
it('uses native source identity with the same database billing and rate protections', () => {
  const result = creationIdentity(key, base);
  expect(result.source).toEqual(source);
  expect(result.sourceRateLimit).toBe(20);
  expect(result.hash).not.toEqual(
    creationIdentity(key, { ...base, source_reference: { ...source, payer_ref: 'd'.repeat(64) } })
      .hash
  );
  expect(result.hash).toEqual(creationIdentity(key, { ...base }).hash);
  expect(result.hash).not.toEqual(creationIdentity(key, { ...base, amount: 2 }).hash);
});
it('rejects unkeyed requests, mismatched keys, fake GitHub repos, extra data, and excess caps', () => {
  for (const k of [null, 'other', 'c0mpute-git:' + 'c'.repeat(64)])
    expect(() => creationIdentity(k, base)).toThrow();
  for (const value of [
    { ...source, repository: 'owner/repo' },
    { ...source, actor_login: 'forged' },
    { ...source, event_id: 'x' },
  ])
    expect(() => creationIdentity(key, { ...base, source_reference: value })).toThrow();
  expect(() => creationIdentity(key, { ...base, source_rate_limit: 1001 })).toThrow();
});
