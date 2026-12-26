import { describe, it, expect, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { AUTO_ACCEPT_CONFIDENCE } from './books';
import { MAX_MODEL_CONFIDENCE, parseSuggestions } from './categorize-model';

describe('parseSuggestions', () => {
  it('keeps valid items, drops made-up rows and values, and never reaches the auto-accept bar', () => {
    const ok = { n: 1, category: 'software', tax_category: 'software_subscriptions', scope: 'business', confidence: 1, reason: 'hosting' };
    const text = `Here you go:\n\`\`\`json\n${JSON.stringify([ok, { ...ok, n: 9 }, { ...ok, n: 2, tax_category: 'made_up' }])}\n\`\`\``;
    const out = parseSuggestions(text, [{ id: 'x' }, { id: 'y' }]);
    expect(out).toEqual([
      { id: 'x', category: 'software', taxCategory: 'software_subscriptions', scope: 'business', confidence: MAX_MODEL_CONFIDENCE, reason: 'hosting' },
    ]);
    expect(MAX_MODEL_CONFIDENCE).toBeLessThan(AUTO_ACCEPT_CONFIDENCE);
  });

  it('throws when there is nothing usable, so the next model is tried', () => {
    expect(() => parseSuggestions('no idea', [{ id: 'x' }])).toThrow();
    expect(() => parseSuggestions('[]', [{ id: 'x' }])).toThrow();
  });
});
