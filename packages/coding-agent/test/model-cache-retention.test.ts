/**
 * WP7a: bounded cold cache — lastUsed tracking on actual model use and
 * startup eviction of catalogs for providers neither recently used nor configured.
 */

import type { Model } from "@earendil-works/pi-ai";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime, PROVIDER_CACHE_RETENTION_MS } from "../src/core/model-runtime.ts";
import { InMemoryCodingAgentModelsStore } from "../src/core/models-store.ts";

function model(provider: string, id: string): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

const DAY = 24 * 60 * 60 * 1000;

describe("provider cache retention", () => {
	it("evicts stale unconfigured catalogs, keeps recent, recently used, and configured ones", async () => {
		const store = new InMemoryCodingAgentModelsStore();
		const now = Date.now();
		const old = now - PROVIDER_CACHE_RETENTION_MS - DAY;
		await store.write("stale-unconfigured", { models: [model("stale-unconfigured", "m")], checkedAt: old });
		await store.write("deepseek", { models: [model("deepseek", "m")], checkedAt: old });
		await store.write("recent", { models: [model("recent", "m")], checkedAt: now - DAY });
		await store.write("old-check-recent-use", {
			models: [model("old-check-recent-use", "m")],
			checkedAt: old,
			lastUsed: now - DAY,
		});
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("deepseek", async () => ({ type: "api_key", key: "k" }));

		await ModelRuntime.create({ credentials, modelsPath: null, modelsStore: store, refreshOnCreate: false });

		const remaining = (await store.list!()).sort();
		expect(remaining).toEqual(["deepseek", "old-check-recent-use", "recent"]);
	});

	it("marks lastUsed on actual model use, throttled to one write per hour", async () => {
		const store = new InMemoryCodingAgentModelsStore();
		await store.write("usage-provider", { models: [model("usage-provider", "m")], checkedAt: Date.now() });
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			modelsStore: store,
			refreshOnCreate: false,
		});
		runtime.registerProvider("usage-provider", {
			baseUrl: "https://example.test/v1",
			apiKey: "k",
			api: "openai-completions",
			streamSimple: () => {
				throw new Error("captured");
			},
			models: [
				{
					id: "m",
					name: "m",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 1000,
					maxTokens: 100,
				},
			],
		});
		const m = runtime.getModel("usage-provider", "m");
		expect(m).toBeDefined();

		const first = await runtime.completeSimple(m!, { messages: [] });
		expect(first.stopReason).toBe("error");
		// Poll until the fire-and-forget mark lands.
		let marked: number | undefined;
		const deadline = Date.now() + 2000;
		while (marked === undefined && Date.now() < deadline) {
			marked = (await store.read("usage-provider"))?.lastUsed;
			if (marked === undefined) await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(marked).toBeGreaterThan(0);

		const second = await runtime.completeSimple(m!, { messages: [] });
		expect(second.stopReason).toBe("error");
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect((await store.read("usage-provider"))?.lastUsed).toBe(marked); // throttled
	});

	it("reports catalog status with counts and timestamps", async () => {
		const store = new InMemoryCodingAgentModelsStore();
		const checkedAt = Date.now() - 60_000;
		await store.write("deepseek", { models: [model("deepseek", "m")], checkedAt, lastUsed: checkedAt });
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			modelsStore: store,
			refreshOnCreate: false,
		});
		const status = await runtime.catalogStatus();
		const deepseek = status.find((entry) => entry.providerId === "deepseek");
		expect(deepseek).toBeDefined();
		expect(deepseek?.checkedAt).toBe(checkedAt);
		expect(deepseek?.lastUsed).toBe(checkedAt);
		expect(deepseek?.modelCount).toBeGreaterThan(0);
	});
});
