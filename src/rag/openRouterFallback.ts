export const OPENROUTER_CHAT_COMPLETIONS_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const OPENROUTER_FALLBACK_MODEL = 'meta/muse-ember-1.1';

export interface OpenRouterFallbackRequest {
  apiKey?: string;
  systemInstruction: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface OpenRouterFallbackResult {
  answer: string;
  model: string;
}

interface OpenRouterResponseShape {
  id?: string;
  choices?: Array<{
    message?: {
      role?: string;
      content?: string | null;
    };
  }>;
  error?: {
    code?: number;
    message?: string;
  };
}

/**
 * Fallback LLM router calling OpenRouter Chat Completions API with `meta/muse-ember-1.1`
 * whenever primary Gemini generation models fail or are unavailable.
 */
export async function callOpenRouterFallback(
  req: OpenRouterFallbackRequest
): Promise<OpenRouterFallbackResult> {
  const apiKey = req.apiKey?.trim();
  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY is not configured on the server.');
  }

  const fetchFn = req.fetchImpl ?? fetch;
  const timeoutMs = req.timeoutMs ?? 20000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const body: Record<string, unknown> = {
      model: OPENROUTER_FALLBACK_MODEL,
      messages: [
        { role: 'system', content: req.systemInstruction },
        { role: 'user', content: req.userPrompt },
      ],
      temperature: req.temperature ?? 0.2,
    };

    if (typeof req.maxTokens === 'number' && req.maxTokens > 0) {
      body.max_tokens = req.maxTokens;
    }

    const response = await fetchFn(OPENROUTER_CHAT_COMPLETIONS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let parsed: OpenRouterResponseShape | null = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText) as OpenRouterResponseShape;
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const apiErrMsg = parsed?.error?.message?.trim();
      const apiErrCode = parsed?.error?.code ?? response.status;
      throw new Error(
        apiErrMsg
          ? `OpenRouter (${OPENROUTER_FALLBACK_MODEL}) HTTP ${apiErrCode}: ${apiErrMsg}`
          : `OpenRouter (${OPENROUTER_FALLBACK_MODEL}) returned HTTP ${response.status}`
      );
    }

    const content = parsed?.choices?.[0]?.message?.content?.trim();
    if (!content) {
      throw new Error(
        `OpenRouter (${OPENROUTER_FALLBACK_MODEL}) returned an empty completion.`
      );
    }

    return {
      answer: content,
      model: OPENROUTER_FALLBACK_MODEL,
    };
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') {
      throw new Error(
        `OpenRouter (${OPENROUTER_FALLBACK_MODEL}) timed out after ${timeoutMs}ms.`
      );
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}
