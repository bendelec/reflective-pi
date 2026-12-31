import type { RefreshModelsContext } from "../models.ts";
import type { Api, Model } from "../types.ts";
import {
	booleanValue,
	credentialToken,
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_MAX_TOKENS,
	discoverySignal,
	parseModelList,
	positiveNumber,
	type RecordValue,
	recordObject,
} from "./discovery-utils.ts";

export interface QwenMetadataSources {
	contextWindow: string;
	maxTokens: string;
	input: string;
	reasoning: string;
}

const vendorPrefixes: ReadonlyArray<readonly [string, string]> = [
	["qwen", "qwen/"],
	["deepseek", "deepseek/"],
	["glm", "z-ai/"],
	["kimi", "moonshotai/"],
	["minimax", "minimax/"],
];

function openRouterMatch(id: string, records: readonly unknown[]): RecordValue | undefined {
	const lower = id.toLocaleLowerCase("en-US");
	const vendor = vendorPrefixes.find(([start]) => lower.startsWith(start));
	if (!vendor || lower.endsWith(":free") || lower.endsWith(":batch")) return undefined;
	const expected = `${vendor[1]}${id}`.toLocaleLowerCase("en-US");
	return records
		.map(recordObject)
		.find((record) => typeof record?.id === "string" && record.id.toLocaleLowerCase("en-US") === expected);
}

function isNonTextGeneration(record: RecordValue, id: string): boolean {
	const type = [record.type, record.model_type, record.task].find((value) => typeof value === "string");
	if (typeof type === "string" && /image|audio|embedding|video/i.test(type)) return true;
	return /^(qwen-image|qwen-audio|wan|happyhorse)(?:[-_/]|$)/i.test(id);
}

function modalities(value: unknown): boolean | undefined {
	if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) return undefined;
	return value.some((entry) => /^(image|text\+image)$/i.test(entry));
}

function supportedReasoning(value: unknown): boolean | undefined {
	if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) return undefined;
	return value.some((entry) => entry === "reasoning" || entry === "reasoning_effort");
}

/**
 * Resolve Alibaba model-list records into full models. Per-field precedence:
 * provider API metadata, known baseline, exact vendor-qualified OpenRouter
 * match, conservative defaults. OpenRouter is public metadata only; its
 * commercial fields are never imported.
 */
export function resolveQwenModels(
	records: readonly unknown[],
	baseline: readonly Model<Api>[],
	openRouterRecords: readonly unknown[],
	providerId: string,
	baseUrl: string,
): { models: Model<"openai-completions">[]; sources: Map<string, QwenMetadataSources> } {
	const baselineById = new Map(
		baseline
			.filter((model) => model.provider === providerId)
			.map((model) => [model.id.toLocaleLowerCase("en-US"), model]),
	);
	const models: Model<"openai-completions">[] = [];
	const sources = new Map<string, QwenMetadataSources>();
	const seen = new Set<string>();

	for (const value of records) {
		const record = recordObject(value);
		if (!record || typeof record.id !== "string" || !record.id.trim()) continue;
		const id = record.id;
		if (seen.has(id) || isNonTextGeneration(record, id)) continue;
		seen.add(id);
		const base = baselineById.get(id.toLocaleLowerCase("en-US"));
		const modelSpec = recordObject(record.model_spec);
		const capabilities = recordObject(modelSpec?.capabilities);
		const context = positiveNumber(record.context_length, record.contextWindow, modelSpec?.availableContextTokens);
		const output = positiveNumber(
			record.maxTokens,
			record.max_completion_tokens,
			record.max_output_tokens,
			modelSpec?.maxCompletionTokens,
		);
		const baselineContext = base && positiveNumber(base.contextWindow);
		const baselineOutput = base && positiveNumber(base.maxTokens);
		const openRouter = openRouterMatch(id, openRouterRecords);
		const topProvider = recordObject(openRouter?.top_provider);
		const openRouterContext = positiveNumber(openRouter?.context_length);
		const openRouterOutput = positiveNumber(topProvider?.max_completion_tokens, openRouter?.max_completion_tokens);

		const contextWindow = context ?? baselineContext ?? openRouterContext ?? DEFAULT_CONTEXT_WINDOW;
		const maxTokens = Math.min(output ?? baselineOutput ?? openRouterOutput ?? DEFAULT_MAX_TOKENS, contextWindow);
		const providerInput = booleanValue(capabilities?.supportsVision);
		const baselineInput = base ? base.input.includes("image") : undefined;
		const openRouterInput = modalities(recordObject(openRouter?.architecture)?.input_modalities);
		const hasImage = providerInput ?? baselineInput ?? openRouterInput ?? false;
		const providerReasoning = booleanValue(capabilities?.supportsReasoning);
		const baselineReasoning = base?.reasoning;
		const openRouterReasoning = supportedReasoning(openRouter?.supported_parameters);
		const reasoning = providerReasoning ?? baselineReasoning ?? openRouterReasoning ?? true;

		const candidate: Model<"openai-completions"> = {
			id,
			name: typeof record.name === "string" && record.name.trim() ? record.name : (base?.name ?? id),
			api: "openai-completions",
			provider: providerId,
			baseUrl,
			reasoning,
			input: hasImage ? ["text", "image"] : ["text"],
			cost: base?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow,
			maxTokens,
			compat: base?.compat ?? {
				supportsDeveloperRole: false,
				supportsStore: false,
				supportsStrictMode: true,
				thinkingFormat: "qwen",
				supportsReasoningEffort: false,
			},
		};
		if (base?.thinkingLevelMap) candidate.thinkingLevelMap = base.thinkingLevelMap;
		if (base?.inputLimits) candidate.inputLimits = base.inputLimits;
		if (base?.promptCache) candidate.promptCache = base.promptCache;
		models.push(candidate);
		sources.set(id, {
			contextWindow:
				context !== undefined
					? "provider API"
					: baselineContext !== undefined
						? "baseline"
						: openRouterContext !== undefined && contextWindow === openRouterContext
							? "OpenRouter"
							: "default",
			maxTokens:
				output !== undefined
					? "provider API"
					: baselineOutput !== undefined
						? "baseline"
						: openRouterOutput !== undefined && maxTokens === Math.min(openRouterOutput, contextWindow)
							? "OpenRouter"
							: "default",
			input:
				providerInput !== undefined
					? "provider API"
					: baselineInput !== undefined
						? "baseline"
						: openRouterInput !== undefined
							? "OpenRouter"
							: "default",
			reasoning:
				providerReasoning !== undefined
					? "provider API"
					: baselineReasoning !== undefined
						? "baseline"
						: openRouterReasoning !== undefined
							? "OpenRouter"
							: "default",
		});
	}
	return { models, sources };
}

/** Paginated Alibaba model list; the endpoint is authoritative for availability. */
export async function fetchQwenModelRecords(
	context: RefreshModelsContext,
	baseUrl: string,
	label: string,
	fetcher: typeof globalThis.fetch = globalThis.fetch,
): Promise<unknown[]> {
	const key = credentialToken(context.credential);
	if (!key) throw new Error(`${label} discovery needs an API key`);
	const records: unknown[] = [];
	const seenCursors = new Set<string>();
	let cursor: string | undefined;
	for (let page = 0; ; page++) {
		if (page >= 100) throw new Error(`${label} model discovery exceeded 100 pages`);
		const url = new URL(`${baseUrl}/models`);
		if (cursor) url.searchParams.set("after", cursor);
		const response = await fetcher(url, {
			headers: { Authorization: `Bearer ${key}` },
			signal: discoverySignal(context.signal),
		});
		if (!response.ok) throw new Error(`${label} model discovery: HTTP ${response.status}`);
		const body: unknown = await response.json();
		records.push(...parseModelList(body, `${label} model discovery`));
		if (!("has_more" in (body as object)) || (body as RecordValue).has_more !== true) break;
		const last = (body as RecordValue).last_id;
		if (typeof last !== "string" || !last || seenCursors.has(last)) {
			throw new Error(`${label} model discovery returned an invalid/repeated pagination cursor`);
		}
		seenCursors.add(last);
		cursor = last;
	}
	return records;
}

/** Public OpenRouter catalog for metadata enrichment. Never forwards provider credentials. */
async function fetchOpenRouterRecords(
	signal: AbortSignal,
	fetcher: typeof globalThis.fetch,
): Promise<readonly unknown[]> {
	const response = await fetcher("https://openrouter.ai/api/v1/models", { signal: discoverySignal(signal) });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return parseModelList(await response.json(), "OpenRouter enrichment");
}

export interface QwenDiscoveryOptions {
	providerId: string;
	baseUrl: string;
	label: string;
	baseline: readonly Model<Api>[];
	fetch?: typeof globalThis.fetch;
}

/**
 * fetchModels implementation for the Qwen Token Plan family. Enrichment
 * failure never removes discovered IDs; previously known intrinsic fields
 * are carried forward from the restored cache when enrichment is down.
 */
export function qwenFetchModels(options: QwenDiscoveryOptions) {
	const fetcher = options.fetch ?? globalThis.fetch;
	return async (context: RefreshModelsContext): Promise<readonly Model<"openai-completions">[]> => {
		const records = await fetchQwenModelRecords(context, options.baseUrl, options.label, fetcher);
		let routerRecords: readonly unknown[] = [];
		let enrichmentFailed = false;
		try {
			routerRecords = await fetchOpenRouterRecords(context.signal, fetcher);
		} catch (error) {
			if (context.signal.aborted) throw error;
			enrichmentFailed = true;
		}
		const resolved = resolveQwenModels(records, options.baseline, routerRecords, options.providerId, options.baseUrl);
		if (enrichmentFailed) {
			const previous = context.stored?.models ?? [];
			for (const model of resolved.models) {
				const prior = previous.find((entry) => entry.id === model.id && entry.provider === options.providerId);
				const fields = resolved.sources.get(model.id);
				if (!prior || !fields) continue;
				if (fields.contextWindow === "default") {
					model.contextWindow = prior.contextWindow;
					fields.contextWindow = "cache";
				}
				if (fields.maxTokens === "default") {
					model.maxTokens = Math.min(prior.maxTokens, model.contextWindow);
					fields.maxTokens = "cache";
				}
				if (fields.input === "default") {
					model.input = prior.input;
					fields.input = "cache";
				}
				if (fields.reasoning === "default") {
					model.reasoning = prior.reasoning;
					fields.reasoning = "cache";
				}
			}
		}
		return resolved.models;
	};
}
