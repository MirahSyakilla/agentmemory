import type { EmbeddingProvider } from "../../types.js";
import { getEnvVar, getProviderKey } from "../../config.js";
import { fetchWithTimeout } from "../_fetch.js";

const BATCH_LIMIT = 100;
const DEFAULT_PRIMARY_MODEL = "models/gemini-embedding-2";
const DEFAULT_FALLBACK_MODEL = "models/gemini-embedding-001";
const DEFAULT_DIMENSIONS = 3072;

function modelChain(): string[] {
  const primary = getEnvVar("GEMINI_EMBEDDING_MODEL")?.trim() || DEFAULT_PRIMARY_MODEL;
  const fallback = getEnvVar("GEMINI_EMBEDDING_FALLBACK")?.trim() || DEFAULT_FALLBACK_MODEL;
  return [...new Set([primary, fallback].filter(Boolean))];
}

/**
 * Gemini API key chain: primary + numbered fallbacks + optional comma list.
 * Keys are tried in order; a 429/quota error on one key moves to the next.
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

function parseDimensions(): number {
  const raw = parseInt(getEnvVar("GEMINI_EMBEDDING_DIMENSIONS") || "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_DIMENSIONS;
}

export class GeminiEmbeddingProvider implements EmbeddingProvider {
  readonly name = "gemini";
  readonly dimensions = parseDimensions();
  private apiKeys: string[];

  constructor(apiKey?: string) {
    this.apiKeys = geminiApiKeyChain(apiKey);
    if (this.apiKeys.length === 0) throw new Error("GEMINI_API_KEY is required");
  }

  async embed(text: string): Promise<Float32Array> {
    const [result] = await this.embedBatch([text]);
    return result;
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    const results: Float32Array[] = [];
    const models = modelChain();

    for (let i = 0; i < texts.length; i += BATCH_LIMIT) {
      const chunk = texts.slice(i, i + BATCH_LIMIT);
      const data = await this.embedChunkWithFallback(chunk, models);
      for (const emb of data.embeddings) {
        results.push(l2Normalize(new Float32Array(emb.values)));
      }
    }

    return results;
  }

  private async embedChunkWithFallback(
    chunk: string[],
    models: string[],
  ): Promise<{ embeddings: Array<{ values: number[] }> }> {
    let lastError: unknown;

    for (const model of models) {
      for (let k = 0; k < this.apiKeys.length; k++) {
        const apiKey = this.apiKeys[k]!;
        try {
          const response = await fetchWithTimeout(
            `https://generativelanguage.googleapis.com/v1beta/${model}:batchEmbedContents?key=${apiKey}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                requests: chunk.map((t) => ({
                  model,
                  content: { parts: [{ text: t }] },
                  outputDimensionality: this.dimensions,
                })),
              }),
            },
          );

          if (!response.ok) {
            const err = await response.text();
            const quota = response.status === 429 || /quota/i.test(err);
            if (quota) {
              process.stderr.write(
                `[agentmemory] warn: gemini embedding quota hit on ${model} key#${k + 1}; trying next key/model\n`,
              );
              lastError = new Error(
                `Gemini embedding quota (${response.status}) on ${model} key#${k + 1}`,
              );
              continue;
            }
            throw new Error(
              `Gemini embedding failed (${response.status}) on ${model}: ${err}`,
            );
          }

          const data = (await response.json()) as {
            embeddings: Array<{ values: number[] }>;
          };
          if (k > 0) {
            process.stderr.write(
              `[agentmemory] info: gemini embedding succeeded on ${model} key#${k + 1}\n`,
            );
          }
          return data;
        } catch (err) {
          lastError = err;
          process.stderr.write(
            `[agentmemory] warn: gemini embedding failed on ${model} key#${k + 1}: ${
              err instanceof Error ? err.message : String(err)
            }\n`,
          );
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(String(lastError || "gemini embedding failed"));
  }
}

let zeroNormWarned = false;

function l2Normalize(vec: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i]! * vec[i]!;
  const norm = Math.sqrt(sum);
  if (norm === 0) {
    if (!zeroNormWarned) {
      zeroNormWarned = true;
      process.stderr.write(
        `[agentmemory] warn: gemini embedding returned a zero-norm ` +
          `embedding (length=${vec.length}); leaving it un-normalized. ` +
          `Subsequent zero-norm vectors will not be reported.\n`,
      );
    }
    return vec;
  }
  for (let i = 0; i < vec.length; i++) vec[i] = vec[i]! / norm;
  return vec;
}
