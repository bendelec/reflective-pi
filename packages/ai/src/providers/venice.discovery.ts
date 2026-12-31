import type { RefreshModelsContext } from "../models.ts";
import type { Model } from "../types.ts";
import {
	credentialToken,
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_MAX_TOKENS,
	discoverySignal,
	parseModelList,
	positiveNumber,
	recordObject,
} from "./discovery-utils.ts";

export const VENICE_BASE_URL = "https://api.venice.ai/api/v1";

function usd(value: unknown): number {
	const amount = recordObject(value)?.usd;
	return typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? amount : 0;
}

/**
 * Venice's /models endpoint is authoritative for availability and carries
 * full metadata (model_spec), so no external enrichment is needed.
 * models.json overrides still apply on top of these definitions.
 */
export function resolveVeniceModels(records: readonly unknown[]): Model<"openai-completions">[] {
	const models: Model<"openai-completions">[] = [];
	const seen = new Set<string>();
	for (const value of records) {
		const record = recordObject(value);
		if (!record || typeof record.id !== "string" || !record.id.trim()) continue;
		const id = record.id;
		if (seen.has(id)) continue;
		seen.add(id);
		if (record.type !== undefined && record.type !== "text") continue;
		const spec = recordObject(record.model_spec);
		if (spec?.offline === true) continue;
		const capabilities = recordObject(spec?.capabilities);
		const pricing = recordObject(spec?.pricing);
		const contextWindow =
			positiveNumber(spec?.availableContextTokens, record.context_length) ?? DEFAULT_CONTEXT_WINDOW;
		const maxTokens = Math.min(positiveNumber(spec?.maxCompletionTokens) ?? DEFAULT_MAX_TOKENS, contextWindow);
		const hasImage = capabilities?.supportsVision === true;
		const reasoning = capabilities?.supportsReasoning === true;
		const name = typeof spec?.name === "string" && spec.name.trim() ? spec.name : id;
		const model: Model<"openai-completions"> = {
			id,
			name,
			api: "openai-completions",
			provider: "venice",
			baseUrl: VENICE_BASE_URL,
			reasoning,
			input: hasImage ? ["text", "image"] : ["text"],
			cost: {
				input: usd(pricing?.input),
				output: usd(pricing?.output),
				cacheRead: usd(pricing?.cache_input),
				cacheWrite: 0,
			},
			contextWindow,
			maxTokens,
		};
		if (capabilities?.supportsReasoningEffort === true) {
			model.compat = { supportsReasoningEffort: true };
		}
		models.push(model);
	}
	return models;
}

/** fetchModels for Venice; empty/malformed results are errors so the cache is retained. */
export function veniceFetchModels(fetcher: typeof globalThis.fetch = globalThis.fetch) {
	return async (context: RefreshModelsContext): Promise<readonly Model<"openai-completions">[]> => {
		const key = credentialToken(context.credential);
		if (!key) throw new Error("Venice discovery: no API key configured");
		const response = await fetcher(`${VENICE_BASE_URL}/models`, {
			headers: { Authorization: `Bearer ${key}` },
			signal: discoverySignal(context.signal),
		});
		if (!response.ok) throw new Error(`Venice model discovery: HTTP ${response.status}`);
		const models = resolveVeniceModels(parseModelList(await response.json(), "Venice model discovery"));
		if (models.length === 0) throw new Error("Venice model discovery returned no usable models");
		return models;
	};
}
