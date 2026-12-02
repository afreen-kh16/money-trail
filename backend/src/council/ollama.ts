// Minimal Ollama client: /api/tags and /api/chat with structured outputs (`format` = JSON schema).
import { config } from "../config.ts";

export interface ChatMessage { role: "system" | "user" | "assistant"; content: string }

export async function ollamaTags(timeoutMs = 3000): Promise<{ ok: boolean; models: string[]; error?: string }> {
  try {
    const r = await fetch(`${config.ollama.url}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { ok: false, models: [], error: `HTTP ${r.status}` };
    const j = (await r.json()) as { models?: Array<{ name: string }> };
    return { ok: true, models: (j.models ?? []).map((m) => m.name) };
  } catch (e: any) {
    return { ok: false, models: [], error: e?.cause?.code ?? e?.message ?? "unreachable" };
  }
}

/** Context window for one call: the prompt (≈ 3 characters per token for JSON-heavy text) plus the answer budget,
 *  rounded up to 1024 and capped. Too small and Ollama cuts the prompt's start or the answer's end (invalid JSON). */
export function contextFor(messages: ChatMessage[], maxTokens: number) {
  const chars = messages.reduce((s, m) => s + m.content.length, 0);
  const need = Math.ceil(chars / 3) + maxTokens + 512;
  return Math.min(config.ollama.numCtxMax, Math.max(4096, Math.ceil(need / 1024) * 1024));
}

export async function ollamaChat(model: string, messages: ChatMessage[], schema: object, opts: { temperature?: number; maxTokens?: number; timeoutS?: number } = {}) {
  const t0 = Date.now();
  const maxTokens = opts.maxTokens ?? config.ollama.maxTokens;
  const r = await fetch(`${config.ollama.url}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout((opts.timeoutS ?? config.ollama.timeoutS) * 1000),
    body: JSON.stringify({
      model, messages, stream: false, format: schema,
      options: { temperature: opts.temperature ?? config.ollama.temperature, num_predict: maxTokens, num_ctx: contextFor(messages, maxTokens), seed: 7 },
    }),
  });
  if (!r.ok) throw new Error(`Ollama ${r.status}: ${(await r.text().catch(() => "")).slice(0, 300)}`);
  const j = (await r.json()) as { message?: { content?: string } };
  return { content: j.message?.content ?? "", ms: Date.now() - t0 };
}

/** Which configured role models are present locally. */
export async function councilAvailability() {
  const tags = await ollamaTags();
  const roles = Object.entries(config.ollama.models).map(([role, model]) => ({
    role, model, available: tags.ok && tags.models.some((m) => m === model || m === `${model}:latest` || m.split(":")[0] === model),
  }));
  return { ollama: tags.ok, url: config.ollama.url, error: tags.error ?? null, installed: tags.models, roles, ready: tags.ok && roles.every((r) => r.available) };
}
