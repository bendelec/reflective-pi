import { afterEach, describe, expect, it, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

const handleModelsCommand = Reflect.get(InteractiveMode.prototype, "handleModelsCommand") as (
	this: object,
	args: string,
) => Promise<void>;

type CatalogEntry = {
	providerId: string;
	name: string;
	modelCount: number;
	source: "dynamic" | "custom" | "discovery" | "extension" | "static";
	customCount: number;
	checkedAt?: number;
};

function entry(providerId: string, overrides: Partial<CatalogEntry> = {}): CatalogEntry {
	return { providerId, name: providerId, modelCount: 3, source: "static", customCount: 0, ...overrides };
}

function createContext(options: {
	status: CatalogEntry[];
	providers?: Record<string, { refreshModels?: () => Promise<void> }>;
	errors?: Map<string, Error>;
}) {
	const runtime = {
		catalogStatus: vi.fn().mockResolvedValue(options.status),
		getProvider: vi.fn((id: string) => options.providers?.[id]),
		refresh: vi.fn().mockResolvedValue({ aborted: false, errors: options.errors ?? new Map() }),
	};
	return {
		session: { modelRuntime: runtime },
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		runtime,
	};
}

describe("/models status and refresh feedback", () => {
	afterEach(() => vi.restoreAllMocks());

	it("distinguishes dynamic, custom, discovery-pending, extension, and static sources", async () => {
		const context = createContext({
			status: [
				entry("venice", { source: "dynamic", modelCount: 150, checkedAt: Date.UTC(2026, 11, 28), customCount: 2 }),
				entry("my-local", { source: "custom", customCount: 3 }),
				entry("qwen-token-plan", { source: "discovery" }),
				entry("ext-provider", { source: "extension" }),
				entry("anthropic", { source: "static" }),
			],
		});

		await handleModelsCommand.call(context, "");

		const output = context.showStatus.mock.calls[0]?.[0] as string;
		expect(output).toContain("venice: 150 models, checked 2026-12-28T00:00:00.000Z (+2 from models.json)");
		expect(output).toContain("my-local: 3 models, custom (models.json)");
		expect(output).toContain("qwen-token-plan: 3 models, discovery pending");
		expect(output).toContain("ext-provider: 3 models, extension-provided");
		expect(output).toContain("anthropic: 3 models, static catalog");
	});

	it("confirms a successful single-provider refresh with count and timestamp", async () => {
		const context = createContext({
			status: [entry("venice", { source: "dynamic", modelCount: 150, checkedAt: Date.UTC(2026, 11, 28) })],
			providers: { venice: { refreshModels: async () => {} } },
		});

		await handleModelsCommand.call(context, "refresh venice");

		expect(context.runtime.refresh).toHaveBeenCalledWith({ providers: ["venice"], force: true });
		expect(context.showStatus).toHaveBeenCalledWith("Refreshed venice: 150 models, checked 2026-12-28T00:00:00.000Z");
		expect(context.showWarning).not.toHaveBeenCalled();
	});

	it("warns on a failed refresh and reports retained models", async () => {
		const context = createContext({
			status: [entry("venice", { source: "dynamic", checkedAt: 1 })],
			providers: { venice: { refreshModels: async () => {} } },
			errors: new Map([["venice", new Error("network down")]]),
		});

		await handleModelsCommand.call(context, "refresh venice");

		expect(context.showWarning).toHaveBeenCalledWith("venice: refresh failed, retaining known models (network down)");
		expect(context.showStatus).not.toHaveBeenCalled();
	});

	it("rejects unknown providers", async () => {
		const context = createContext({ status: [] });

		await handleModelsCommand.call(context, "refresh bogus");

		expect(context.showWarning).toHaveBeenCalledWith("Unknown provider: bogus");
		expect(context.runtime.refresh).not.toHaveBeenCalled();
	});

	it("explains when a provider has no dynamic discovery", async () => {
		const context = createContext({ status: [], providers: { anthropic: {} } });

		await handleModelsCommand.call(context, "refresh anthropic");

		expect(context.showStatus).toHaveBeenCalledWith(
			"anthropic has no dynamic discovery; its models come from models.json or the static catalog.",
		);
		expect(context.runtime.refresh).not.toHaveBeenCalled();
	});

	it("summarizes a full refresh including failures", async () => {
		const context = createContext({
			status: [
				entry("venice", { source: "dynamic", checkedAt: 1 }),
				entry("qwen-token-plan", { source: "dynamic", checkedAt: 1 }),
			],
			errors: new Map([["openai-codex", new Error("auth expired")]]),
		});

		await handleModelsCommand.call(context, "refresh");

		expect(context.runtime.refresh).toHaveBeenCalledWith({ providers: undefined, force: true });
		const output = context.showWarning.mock.calls[0]?.[0] as string;
		expect(output).toContain("Refreshed 2 provider(s), 1 failed (known models retained)");
		expect(output).toContain("venice: 3 models, checked");
	});
});
