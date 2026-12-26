import 'server-only';

/**
 * Text answers from the c0mpute network: the only AI this app calls. There is
 * no paid provider behind it, so a failure here is reported, not rerouted.
 *
 * Jobs run on peer nodes (`p2p_only`). C0MPUTE_MIN_TRUST_TIER=verified|trusted
 * keeps them off public nodes, at the price of no answer when none of that
 * tier is online.
 */
const DEFAULT_MODELS = 'eriktonon/qwen3.8-uncensored:9b,devstral:24b';

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export function hasC0mpute(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.C0MPUTE_API_KEY?.trim()) && !/^(1|true|yes|on)$/i.test(env.C0MPUTE_DISABLED ?? '');
}

/** Ask each model in turn; `accept` turns the text into a value, and throwing in it moves on to the next model. */
export async function c0mputeChat<T>(
  messages: ChatMessage[],
  opts: { accept: (text: string) => T; maxTokens?: number; temperature?: number; timeoutMs?: number },
): Promise<{ value: T; model: string }> {
  if (!hasC0mpute()) throw new Error('C0MPUTE_API_KEY is not set');
  const base = (process.env.C0MPUTE_URL || 'https://infernetprotocol.com').replace(/\/+$/, '');
  const models = (process.env.C0MPUTE_MODELS || DEFAULT_MODELS).split(',').map((m) => m.trim()).filter(Boolean);
  const tier = process.env.C0MPUTE_MIN_TRUST_TIER;
  const failures: string[] = [];
  for (const model of models) {
    try {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.C0MPUTE_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages,
          max_tokens: opts.maxTokens ?? 1200,
          temperature: opts.temperature ?? 0.2,
          p2p_only: true,
          ...(tier ? { min_trust_tier: tier } : {}),
        }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 55_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 150)}`);
      const body = (await res.json()) as { choices?: Array<{ message?: { content?: string | null } }> };
      const text = (body.choices?.[0]?.message?.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      if (!text) throw new Error('empty answer');
      return { value: opts.accept(text), model };
    } catch (err) {
      failures.push(`${model}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`c0mpute could not answer. ${failures.join(' | ')}`.slice(0, 2000));
}
