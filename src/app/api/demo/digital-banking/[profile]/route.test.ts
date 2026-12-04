import { expect, it } from 'vitest';
import { GET } from './route';
import { readSnapshot } from '@/lib/digital-banking/snapshot';

it.each(['credit-union', 'crypto'])('returns only a labeled public fixture for %s', async profile => {
  const response = await GET(new Request('http://localhost'), { params: Promise.resolve({ profile }) });
  expect(response.status).toBe(200);
  const data = await response.json();
  expect(data.mode).toBe('synthetic-demo');
  expect(readSnapshot(data.snapshot)).toEqual(data.snapshot);
});
it.each(['other', 'constructor', '__proto__'])('returns 404 for unlisted profile %s', async profile => {
  const response = await GET(new Request('http://localhost'), { params: Promise.resolve({ profile }) });
  expect(response.status).toBe(404);
});
