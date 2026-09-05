import type { Message, Ollama } from 'ollama';

export interface ChatRetryOptions {
  label?: string;
  logPrefix?: string;
  maxAttempts?: number;
}

/**
 * Calls `ollama.chat`, parses the response with `parse`, and retries (feeding
 * the model back its own bad response plus the exact validation error) when
 * `parse` throws. Falls back to `fallback` once `maxAttempts` is exhausted,
 * or once immediately if `ollama.chat` itself keeps failing.
 */
export async function chatWithRetry<T>(
  ollama: Ollama,
  model: string,
  system: string,
  user: string,
  parse: (responseText: string) => T,
  fallback: (reason: 'api_error' | 'parse_error') => T,
  options: ChatRetryOptions = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 3;
  const logPrefix = options.logPrefix ?? '[ollama]';
  const suffix = options.label ? ` para ${options.label}` : '';

  const messages: Message[] = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let responseText: string;
    try {
      const res = await ollama.chat({ model, messages });
      responseText = res.message.content;
    } catch (err) {
      console.warn(
        `${logPrefix} Error llamando a Ollama${suffix} (intento ${attempt}/${maxAttempts}): ${(err as Error).message}`,
      );
      if (attempt === maxAttempts) return fallback('api_error');
      continue;
    }

    try {
      return parse(responseText);
    } catch (err) {
      const problem = (err as Error).message;
      console.warn(
        `${logPrefix} Respuesta inválida${suffix} (intento ${attempt}/${maxAttempts}): ${problem}`,
      );
      console.warn(`${logPrefix} Respuesta raw:`, responseText);

      if (attempt === maxAttempts) return fallback('parse_error');

      messages.push({ role: 'assistant', content: responseText });
      messages.push({
        role: 'user',
        content: `Tu respuesta anterior no es válida: ${problem}\nCorregí y respondé de nuevo ÚNICAMENTE con el formato solicitado, sin texto adicional.`,
      });
    }
  }

  return fallback('parse_error');
}
