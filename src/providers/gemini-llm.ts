import type { MemoryProvider } from "../types.js";
import { getEnvVar, getProviderKey } from "../config.js";
import { OpenRouterProvider } from "./openrouter.js";

const GEMINI_OPENAI_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";

/**
 * Build the Gemini LLM model chain: primary first, then fallbacks.
 *
 * GEMINI_MODEL           - primary model (default gemini-3.8-flash)
 * GEMINI_MODEL_FALLBACKS - comma-separated fallbacks
 *                          (default gemini-3.7-flash,gemini-3.6-flash)
 */
export function geminiModelChain(primary?: string): string[] {
  const first =
    (primary && primary.trim()) ||
    getEnvVar("GEMINI_MODEL")?.trim() ||
    "gemini-3.8-flash";
  const extra = (
    getEnvVar("GEMINI_MODEL_FALLBACKS") ||
    "gemini-3.7-flash,gemini-3.6-flash"
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([first, ...extra])];
}

/**
 * Build the Gemini API key chain: primary + numbered fallbacks + optional
 * comma-separated GEMINI_API_KEYS.
 */
export function geminiApiKeyChain(primary?: string): string[] {
  const fromList = (getProviderKey("GEMINI_API_KEYS") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const singles = [
    primary,
    getProviderKey("GEMINI_API_KEY"),
    getProviderKey("GEMINI_API_KEY_2"),
    getProviderKey("GEMINI_API_KEY_3"),
    getProviderKey("GEMINI_API_KEY_4"),
  ]
    .map((s) => s?.trim())
    .filter((s): s is string => Boolean(s));
  return [...new Set([...singles, ...fromList])];
}

/**
 * Gemini LLM provider with model + API key fallback.
 *
 * Ordering is model-major: for each model, all API keys are tried before
 * moving to the next model. This keeps the preferred model while rotating
 * around per-key quota limits.
 */
export class GeminiProvider implements MemoryProvider {
  readonly name = "gemini";
  private chain: Array<{ model: string; keyIndex: number; provider: OpenRouterProvider }>;

  constructor(apiKeys: string[], models: string[], maxTokens: number) {
    const keys = [...new Set(apiKeys.filter(Boolean))];
    this.chain = [];
    for (const model of models) {
      keys.forEach((key, keyIndex) => {
        this.chain.push({
          model,
          keyIndex,
          provider: new OpenRouterProvider(key, model, maxTokens, GEMINI_OPENAI_ENDPOINT),
        });
      });
    }
  }

  get models(): string[] {
    return [...new Set(this.chain.map((entry) => entry.model))];
  }

  async compress(systemPrompt: string, userPrompt: string): Promise<string> {
    return this.runWithFallback("compress", systemPrompt, userPrompt);
  }

  async summarize(systemPrompt: string, userPrompt: string): Promise<string> {
    return this.runWithFallback("summarize", systemPrompt, userPrompt);
  }

  private async runWithFallback(
    kind: "compress" | "summarize",
    systemPrompt: string,
    userPrompt: string,
  ): Promise<string> {
    let lastError: unknown;
    for (let i = 0; i < this.chain.length; i++) {
      const entry = this.chain[i]!;
      try {
        return kind === "compress"
          ? await entry.provider.compress(systemPrompt, userPrompt)
          : await entry.provider.summarize(systemPrompt, userPrompt);
      } catch (err) {
        lastError = err;
        const next = this.chain[i + 1];
        if (next) {
          process.stderr.write(
            `[agentmemory] warn: gemini ${kind} failed on ${entry.model} key#${entry.keyIndex + 1}; falling back to ${
              next.model
            } key#${next.keyIndex + 1}: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
}
