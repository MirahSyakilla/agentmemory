/**
 * Gemini provider smoke test (run with tsx).
 *
 * Verifies:
 *  1. Embeddings via primary model (gemini-embedding-2) at 3072 dims.
 *  2. Embedding fallback to gemini-embedding-001 when the primary fails.
 *  3. LLM (summarization/compression) via gemini-3.8-flash.
 *  4. LLM fallback chain (3.8 -> 3.7 -> 3.6) when the primary fails.
 *
 * Usage:
 *   GEMINI_API_KEY=... npx tsx scripts/gemini-smoke.ts
 *   (or put the key in ~/.agentmemory/.env)
 */
import { GeminiEmbeddingProvider } from "../src/providers/embedding/gemini.js";
import { GeminiProvider, geminiApiKeyChain } from "../src/providers/gemini-llm.js";

const key = process.env.GEMINI_API_KEY?.trim();
if (!key) {
  console.error("FAIL: GEMINI_API_KEY is not set");
  process.exit(1);
}
const keys = geminiApiKeyChain(key);

let failures = 0;
function report(name: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`PASS  ${name}${detail ? " — " + detail : ""}`);
  } else {
    failures++;
    console.log(`FAIL  ${name}${detail ? " — " + detail : ""}`);
  }
}

// 1. Primary embedding model
try {
  process.env.GEMINI_EMBEDDING_MODEL = "models/gemini-embedding-2";
  process.env.GEMINI_EMBEDDING_FALLBACK = "models/gemini-embedding-001";
  process.env.GEMINI_EMBEDDING_DIMENSIONS = "3072";
  const provider = new GeminiEmbeddingProvider(key);
  const [vec] = await provider.embedBatch(["hello world"]);
  report(
    "embedding primary (gemini-embedding-2)",
    vec instanceof Float32Array && vec.length === 3072,
    `dims=${vec?.length ?? "n/a"}`,
  );
} catch (err) {
  report("embedding primary (gemini-embedding-2)", false, String(err).slice(0, 200));
}

// 2. Embedding fallback: force primary failure with a bogus model id
try {
  process.env.GEMINI_EMBEDDING_MODEL = "models/definitely-not-a-real-model";
  const provider = new GeminiEmbeddingProvider(key);
  const [vec] = await provider.embedBatch(["fallback embedding test"]);
  report(
    "embedding fallback (bogus primary -> gemini-embedding-001)",
    vec instanceof Float32Array && vec.length === 3072,
    `dims=${vec?.length ?? "n/a"}`,
  );
} catch (err) {
  report(
    "embedding fallback (bogus primary -> gemini-embedding-001)",
    false,
    String(err).slice(0, 200),
  );
}

// 3. LLM model + key rotation chain (model-major, key-minor)
try {
  process.env.GEMINI_MODEL = "gemini-3.8-flash";
  process.env.GEMINI_MODEL_FALLBACKS = "gemini-3.7-flash,gemini-3.6-flash";
  const llm = new GeminiProvider(
    keys,
    ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash"],
    256,
  );
  const out = await llm.compress("You are a smoke test.", "Reply with exactly: OK");
  report(
    "llm chain (3.8 -> 3.7 -> 3.6 with key rotation)",
    typeof out === "string" && out.length > 0,
    out.trim().slice(0, 40),
  );
} catch (err) {
  report("llm chain (3.8 -> 3.7 -> 3.6 with key rotation)", false, String(err).slice(0, 200));
}

// 4. LLM fallback: bogus primary model -> next in chain
try {
  const llm = new GeminiProvider(keys, ["definitely-not-a-real-model", "gemini-3.6-flash"], 256);
  const out = await llm.summarize("You are a smoke test.", "Reply with exactly: OK");
  report(
    "llm fallback (bogus primary -> gemini-3.6-flash)",
    typeof out === "string" && out.length > 0,
    out.trim().slice(0, 40),
  );
} catch (err) {
  report("llm fallback (bogus primary -> gemini-3.6-flash)", false, String(err).slice(0, 200));
}

// 5. Embedding API key fallback: invalid primary key -> second key
try {
  process.env.GEMINI_EMBEDDING_MODEL = "models/gemini-embedding-2";
  process.env.GEMINI_API_KEY = "invalid-key-for-fallback-test";
  process.env.GEMINI_API_KEY_2 = key;
  const provider = new GeminiEmbeddingProvider();
  const [vec] = await provider.embedBatch(["key fallback embedding test"]);
  report(
    "embedding key fallback (invalid key#1 -> key#2)",
    vec instanceof Float32Array && vec.length === 3072,
    `dims=${vec?.length ?? "n/a"}`,
  );
} catch (err) {
  report("embedding key fallback (invalid key#1 -> key#2)", false, String(err).slice(0, 200));
}

// 6. LLM API key fallback: invalid first key -> second key
try {
  const llm = new GeminiProvider(["invalid-key-for-fallback-test", ...keys], ["gemini-3.6-flash"], 256);
  const out = await llm.compress("You are a smoke test.", "Reply with exactly: OK");
  report(
    "llm key fallback (invalid key#1 -> key#2)",
    typeof out === "string" && out.length > 0,
    out.trim().slice(0, 40),
  );
} catch (err) {
  report("llm key fallback (invalid key#1 -> key#2)", false, String(err).slice(0, 200));
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
