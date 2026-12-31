/**
 * WP7a: authoritative dynamic catalogs, TTL refresh, and the Qwen/Codex/Venice
 * discovery resolvers ported from the workspace extensions.
 */
import { describe, expect, it, vi } from "vitest";
import type { ApiKeyAuth } from "../src/auth/types.ts";
import { createModels, createProvider, type Provider } from "../src/models.ts";
import { InMemoryModelsStore } from "../src/models-store.ts";
import { codexFetchModels, resolveCodexModels } from "../src/providers/openai-codex.discovery.ts";
import {
	fetchQwenModelRecords,
	qwenFetchModels,
	resolveQwenModels,
} from "../src/providers/qwen-token-plan.discovery.ts";
import { resolveVeniceModels, veniceFetchModels } from "../src/providers/venice.discovery.ts";
import { veniceProvider } from "../src/providers/venice.ts";
import type { Api, Model } from "../src/types.ts";

function testModel(provider: string, id: string, overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 10000,
		maxTokens: 1000,
		...overrides,
	};
}

const ambientAuth: ApiKeyAuth = { name: "Ambient", resolve: async () => ({ auth: {} }) };

function jsonResponse(body: unknown, ok = true, status = 200) {
	return { ok, status, json: async () => body };
}

describe("createProvider authoritative mode and TTL", () => {
	function setup(options: { fetchModels: () => Promise<Model<Api>[]>; modelRefreshMs?: number }) {
		const store = new InMemoryModelsStore();
		const models = createModels({ modelsStore: store });
		const provider = createProvider({
			id: "dyn",
			auth: { apiKey: ambientAuth },
			models: [testModel("dyn", "stale-baseline")],
			authoritativeModels: true,
			modelRefreshMs: options.modelRefreshMs,
			fetchModels: options.fetchModels,
			api: {
				stream: () => {
					throw new Error("not used");
				},
				streamSimple: () => {
					throw new Error("not used");
				},
			},
		});
		models.setProvider(provider);
		return { models, store, provider };
	}

	it("shows the baseline before any refresh, then live results replace it completely", async () => {
		const fetchModels = vi.fn(async () => [testModel("dyn", "live-only")]);
		const { models, provider } = setup({ fetchModels });
		expect(provider.getModels().map((m) => m.id)).toEqual(["stale-baseline"]);
		await models.refresh();
		expect(fetchModels).toHaveBeenCalledTimes(1);
		expect(provider.getModels().map((m) => m.id)).toEqual(["live-only"]);
	});

	it("restores the cached catalog as the authoritative baseline (stale baseline IDs disappear)", async () => {
		const store = new InMemoryModelsStore();
		await store.write("dyn", { models: [testModel("dyn", "cached")], checkedAt: Date.now() });
		const models = createModels({ modelsStore: store });
		const fetchModels = vi.fn(async () => [testModel("dyn", "cached")]);
		models.setProvider(
			createProvider({
				id: "dyn",
				auth: { apiKey: ambientAuth },
				models: [testModel("dyn", "stale-baseline")],
				authoritativeModels: true,
				modelRefreshMs: 15 * 60 * 1000,
				fetchModels,
				api: {
					stream: () => {
						throw new Error("not used");
					},
					streamSimple: () => {
						throw new Error("not used");
					},
				},
			}),
		);
		await models.refresh();
		expect(fetchModels).not.toHaveBeenCalled(); // fresh cache: TTL skip
		expect(models.getModels("dyn").map((m) => m.id)).toEqual(["cached"]);
	});

	it("skips the fetch while the cache is fresh, fetches when stale, and force bypasses", async () => {
		const fetchModels = vi.fn(async () => [testModel("dyn", "live")]);
		const { models, store } = setup({ fetchModels, modelRefreshMs: 15 * 60 * 1000 });
		await store.write("dyn", { models: [testModel("dyn", "cached")], checkedAt: Date.now() - 60_000 });
		await models.refresh();
		expect(fetchModels).not.toHaveBeenCalled();
		await models.refresh({ force: true });
		expect(fetchModels).toHaveBeenCalledTimes(1);
		await store.write("dyn", { models: [testModel("dyn", "cached")], checkedAt: Date.now() - 20 * 60 * 1000 });
		await models.refresh();
		expect(fetchModels).toHaveBeenCalledTimes(2);
	});

	it("retains the previous catalog when the fetch fails", async () => {
		const fetchModels = vi.fn(async () => {
			throw new Error("endpoint down");
		});
		const { models, store, provider } = setup({ fetchModels });
		await store.write("dyn", { models: [testModel("dyn", "cached")], checkedAt: Date.now() - 60 * 60 * 1000 });
		const result = await models.refresh();
		expect(result.errors.get("dyn")?.message).toContain("endpoint down");
		expect(provider.getModels().map((m) => m.id)).toEqual(["cached"]);
	});

	it("overlay mode (default) keeps baseline-only rows", async () => {
		const models = createModels();
		const provider = createProvider({
			id: "dyn",
			auth: { apiKey: ambientAuth },
			models: [testModel("dyn", "baseline")],
			fetchModels: async () => [testModel("dyn", "live")],
			api: {
				stream: () => {
					throw new Error("not used");
				},
				streamSimple: () => {
					throw new Error("not used");
				},
			},
		});
		models.setProvider(provider);
		await models.refresh();
		expect(
			provider
				.getModels()
				.map((m) => m.id)
				.sort(),
		).toEqual(["baseline", "live"]);
	});
});

describe("qwen discovery", () => {
	const baseline = [
		testModel("qwen-token-plan", "qwen4-max", {
			contextWindow: 1000000,
			maxTokens: 131072,
			input: ["text", "image"],
		}),
	];

	it("applies per-field precedence: provider API > baseline > OpenRouter > defaults", () => {
		const records = [
			{ id: "qwen4-max", model_spec: { availableContextTokens: 500000 } },
			{ id: "qwen-new", context_length: 200000, max_completion_tokens: 20000 },
			{ id: "deepseek-v4", model_spec: {} },
		];
		const router = [
			{
				id: "deepseek/deepseek-v4",
				context_length: 300000,
				top_provider: { max_completion_tokens: 30000 },
				architecture: { input_modalities: ["text", "image"] },
				supported_parameters: ["reasoning"],
			},
		];
		const { models, sources } = resolveQwenModels(records, baseline, router, "qwen-token-plan", "https://x/v1");
		const max = models.find((m) => m.id === "qwen4-max");
		expect(max?.contextWindow).toBe(500000); // provider API beats baseline
		expect(max?.maxTokens).toBe(131072); // baseline where API silent
		expect(max?.input).toEqual(["text", "image"]);
		const fresh = models.find((m) => m.id === "qwen-new");
		expect(fresh?.contextWindow).toBe(200000);
		expect(fresh?.maxTokens).toBe(20000);
		const deepseek = models.find((m) => m.id === "deepseek-v4");
		expect(deepseek?.contextWindow).toBe(300000); // OpenRouter match
		expect(deepseek?.reasoning).toBe(true);
		expect(deepseek?.input).toEqual(["text", "image"]);
		expect(sources.get("deepseek-v4")?.contextWindow).toBe("OpenRouter");
		expect(sources.get("qwen-new")?.contextWindow).toBe("provider API");
	});

	it("uses conservative defaults for unknown ids and filters non-chat/duplicate records", () => {
		const records = [
			{ id: "brand-new-model" },
			{ id: "brand-new-model" },
			{ id: "qwen-image-plus" },
			{ id: "some-embedding", type: "embedding" },
			{ id: "" },
		];
		const { models } = resolveQwenModels(records, [], [], "qwen-token-plan", "https://x/v1");
		expect(models.map((m) => m.id)).toEqual(["brand-new-model"]);
		expect(models[0].contextWindow).toBe(262144);
		expect(models[0].maxTokens).toBe(32768);
		expect(models[0].compat?.thinkingFormat).toBe("qwen");
	});

	it("paginates with cursor guards", async () => {
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(jsonResponse({ data: [{ id: "a" }], has_more: true, last_id: "c1" }))
			.mockResolvedValueOnce(jsonResponse({ data: [{ id: "b" }], has_more: false }));
		const context = {
			credential: { type: "api_key" as const, key: "k" },
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => true,
		};
		const records = await fetchQwenModelRecords(context, "https://x/v1", "Qwen", fetcher as unknown as typeof fetch);
		expect(records).toHaveLength(2);
		expect(String(fetcher.mock.calls[1][0])).toContain("after=c1");
	});

	it("rejects repeated pagination cursors", async () => {
		const fetcher = vi.fn().mockResolvedValue(jsonResponse({ data: [{ id: "a" }], has_more: true, last_id: "same" }));
		const context = {
			credential: { type: "api_key" as const, key: "k" },
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => true,
		};
		await expect(
			fetchQwenModelRecords(context, "https://x/v1", "Qwen", fetcher as unknown as typeof fetch),
		).rejects.toThrow(/repeated pagination cursor/);
	});

	it("carries forward cached intrinsic fields when enrichment fails", async () => {
		const fetcher = vi.fn(async (url: unknown) => {
			if (String(url).includes("openrouter")) throw new Error("enrichment down");
			return jsonResponse({ data: [{ id: "known-model" }] });
		});
		const fetchModels = qwenFetchModels({
			providerId: "qwen-token-plan",
			baseUrl: "https://x/v1",
			label: "Qwen",
			baseline: [],
			fetch: fetcher as unknown as typeof fetch,
		});
		const stored = {
			models: [
				testModel("qwen-token-plan", "known-model", { contextWindow: 500000, maxTokens: 50000, reasoning: true }),
			],
			checkedAt: Date.now(),
		};
		const models = await fetchModels({
			credential: { type: "api_key", key: "k" },
			stored,
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => true,
		});
		expect(models[0].contextWindow).toBe(500000);
		expect(models[0].maxTokens).toBe(50000);
	});
});

describe("codex discovery", () => {
	it("filters hidden records, maps efforts, tracks default output", () => {
		const records = [
			{
				slug: "gpt-6.2-sol",
				display_name: "Sol",
				context_window: 400000,
				max_output_tokens: 100000,
				supported_reasoning_levels: ["low", "medium", "high"],
			},
			{ slug: "hidden-one", visibility: "hide" },
			{ slug: "no-output-meta", input_modalities: ["text"] },
			{ slug: "image-only", input_modalities: ["image"] },
		];
		const { models, usedDefaultOutput } = resolveCodexModels(records, [], "openai-codex");
		expect(models.map((m) => m.id)).toEqual(["gpt-6.2-sol", "no-output-meta"]);
		expect(models[0].thinkingLevelMap?.high).toBe("high");
		expect(models[0].thinkingLevelMap?.xhigh).toBeNull();
		expect(models[0].reasoning).toBe(true);
		expect(usedDefaultOutput).toEqual(["no-output-meta"]);
		expect(models[1].maxTokens).toBe(32768);
	});

	function oauthCredential(accountId?: string) {
		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId ?? "acct-1" } }),
		).toString("base64url");
		return { type: "oauth" as const, access: `h.${payload}.s`, refresh: "r", expires: Date.now() + 60000 };
	}

	it("negotiates client version and sends account headers", async () => {
		const fetcher = vi.fn(async (url: unknown, _init?: unknown) => {
			if (String(url).includes("npmjs")) return jsonResponse({ version: "1.2.3" });
			return jsonResponse({ models: [{ slug: "gpt-6.2-sol", context_window: 400000, max_output_tokens: 100000 }] });
		});
		const fetchModels = codexFetchModels({ baseline: [], fetch: fetcher as unknown as typeof fetch });
		const models = await fetchModels({
			credential: oauthCredential(),
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => true,
		});
		expect(models).toHaveLength(1);
		const catalogCall = fetcher.mock.calls.find(([url]) => String(url).includes("codex/models"));
		expect(String(catalogCall?.[0])).toContain("client_version=1.2.3");
		expect((catalogCall?.[1] as unknown as { headers: Record<string, string> }).headers["chatgpt-account-id"]).toBe(
			"acct-1",
		);
	});

	it("falls back to the known client version when npm lookup fails", async () => {
		const fetcher = vi.fn(async (url: unknown, _init?: unknown) => {
			if (String(url).includes("npmjs")) throw new Error("npm down");
			return jsonResponse({ models: [{ slug: "m", context_window: 1000, max_output_tokens: 100 }] });
		});
		const fetchModels = codexFetchModels({ baseline: [], fetch: fetcher as unknown as typeof fetch });
		await fetchModels({
			credential: oauthCredential(),
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => true,
		});
		const catalogCall = fetcher.mock.calls.find(([url]) => String(url).includes("codex/models"));
		expect(String(catalogCall?.[0])).toContain("client_version=0.170.0");
	});

	it("rejects empty catalogs so the cache is retained", async () => {
		const fetcher = vi.fn(async (url: unknown) =>
			String(url).includes("npmjs") ? jsonResponse({ version: "1.2.3" }) : jsonResponse({ models: [] }),
		);
		const fetchModels = codexFetchModels({ baseline: [], fetch: fetcher as unknown as typeof fetch });
		await expect(
			fetchModels({
				credential: oauthCredential(),
				allowNetwork: true,
				signal: new AbortController().signal,
				publish: async () => true,
			}),
		).rejects.toThrow(/no usable models/);
	});
});

describe("venice discovery", () => {
	it("maps model_spec metadata and filters offline/non-text/duplicate records", () => {
		const records = [
			{
				id: "venice-large",
				model_spec: {
					name: "Venice Large",
					availableContextTokens: 200000,
					maxCompletionTokens: 30000,
					capabilities: { supportsVision: true, supportsReasoning: true, supportsReasoningEffort: true },
					pricing: { input: { usd: 1 }, output: { usd: 2 }, cache_input: { usd: 0.5 } },
				},
			},
			{ id: "offline-one", model_spec: { offline: true } },
			{ id: "image-one", type: "image" },
			{ id: "venice-large" },
			{ id: "bare-model", context_length: 150000 },
		];
		const models = resolveVeniceModels(records);
		expect(models.map((m) => m.id)).toEqual(["venice-large", "bare-model"]);
		expect(models[0].contextWindow).toBe(200000);
		expect(models[0].maxTokens).toBe(30000);
		expect(models[0].input).toEqual(["text", "image"]);
		expect(models[0].cost.input).toBe(1);
		expect(models[0].compat?.supportsReasoningEffort).toBe(true);
		expect(models[1].contextWindow).toBe(150000);
		expect(models[1].maxTokens).toBe(32768);
		expect(models[1].provider).toBe("venice");
	});

	it("errors on empty results so the cache is retained", async () => {
		const fetcher = vi.fn(async () => jsonResponse({ data: [] }));
		const fetchModels = veniceFetchModels(fetcher as unknown as typeof fetch);
		await expect(
			fetchModels({
				credential: { type: "api_key", key: "k" },
				allowNetwork: true,
				signal: new AbortController().signal,
				publish: async () => true,
			}),
		).rejects.toThrow(/no usable models/);
	});
});

describe("builtin discovery providers", () => {
	it("registers venice as a purely dynamic builtin provider", () => {
		const provider: Provider = veniceProvider();
		expect(provider.id).toBe("venice");
		expect(provider.getModels()).toEqual([]);
		expect(provider.refreshModels).toBeDefined();
	});
});
