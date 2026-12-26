import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('server-only', () => ({}));

import { answerQuestion, compactSnapshot, isAskEnabled, ModelUnavailableError } from './answer';

const reply = (content: string) => Response.json({ choices: [{ message: { content } }] });

describe('answerQuestion on c0mpute', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('C0MPUTE_API_KEY', 'k');
    vi.stubEnv('C0MPUTE_MODELS', 'a,b');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('answers from the first model, on peer nodes only', async () => {
    fetchMock.mockResolvedValueOnce(reply('42 USD'));
    expect(await answerQuestion('q', { a: 1 })).toEqual({ answer: '42 USD', model: 'a', refused: false });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://infernetprotocol.com/v1/chat/completions');
    const body = JSON.parse(init.body);
    expect(body.p2p_only).toBe(true);
    expect(body.messages[0].content).toContain('<snapshot>\n{"a":1}');
  });

  it('tries the next model after a failure or an empty answer', async () => {
    fetchMock.mockResolvedValueOnce(reply('')).mockResolvedValueOnce(reply('ok'));
    expect((await answerQuestion('q', {})).model).toBe('b');
  });

  it('throws ModelUnavailableError when no model answers, and calls no one else', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant');
    vi.stubEnv('OPENAI_API_KEY', 'sk-oai');
    fetchMock.mockImplementation(async () => new Response('down', { status: 503 }));
    await expect(answerQuestion('q', {})).rejects.toBeInstanceOf(ModelUnavailableError);
    expect(fetchMock.mock.calls.every((c) => String(c[0]).startsWith('https://infernetprotocol.com/'))).toBe(true);
  });

  it('is enabled by the c0mpute key alone', () => {
    expect(isAskEnabled({ C0MPUTE_API_KEY: 'k' } as unknown as NodeJS.ProcessEnv)).toBe(true);
    expect(isAskEnabled({ ANTHROPIC_API_KEY: 'k' } as unknown as NodeJS.ProcessEnv)).toBe(false);
  });

  it('shortens long lists and marks them', () => {
    const json = compactSnapshot({ total: '9.00', tx: Array.from({ length: 300 }, (_, i) => ({ i, payee: 'x'.repeat(80) })) });
    expect(json.length).toBeLessThanOrEqual(14_000);
    expect(JSON.parse(json).tx.at(-1)).toMatch(/more not shown/);
    expect(JSON.parse(json).total).toBe('9.00');
  });
});
