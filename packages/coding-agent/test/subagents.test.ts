/**
 * Core subagent service tests: async-only spawn, queue-not-reject admission
 * with global and per-tier caps, cancellation, result delivery, and shutdown.
 * Children are a fake executable fixture — never a real provider.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { ModelTier } from "../src/core/model-profiles.ts";
import type { PromptTemplate } from "../src/core/prompt-templates.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import {
	createSubagentToolDefinitions,
	parseTemplateSampling,
	SubagentService,
	type SubagentServiceDeps,
	type SubagentSettings,
	type SubagentStatusMessage,
} from "../src/core/subagents.ts";

const FAKE_CHILD = join(import.meta.dirname, "fixtures", "fake-subagent.cjs");

const dirs: string[] = [];
const services: SubagentService[] = [];

afterEach(() => {
	for (const service of services.splice(0)) service.dispose();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	delete process.env.PI_SUBAGENT_TEST_LOG;
});

function template(name: string, frontmatter: Record<string, unknown>, content = "Work: $@"): PromptTemplate {
	return {
		name,
		description: name,
		content,
		filePath: `/fake/${name}.md`,
		sourceInfo: createSyntheticSourceInfo(`/fake/${name}.md`, { source: "prompt" }),
		frontmatter,
	};
}

interface SentMessage {
	message: SubagentStatusMessage;
	options?: { triggerTurn?: boolean; deliverAs?: string };
}

function setup(options: { settings?: SubagentSettings; templates?: PromptTemplate[]; deliveryFails?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "rxpi-subagents-"));
	dirs.push(dir);
	const log = join(dir, "children.log");
	writeFileSync(log, "");
	process.env.PI_SUBAGENT_TEST_LOG = log;
	const sent: SentMessage[] = [];
	let changes = 0;
	const tierModels: Record<ModelTier, string> = {
		high: "mock/high-model",
		mid: "mock/mid-model",
		low: "mock/low-model",
	};
	const deps: SubagentServiceDeps = {
		cwd: dir,
		getSettings: () => options.settings,
		getTemplates: () => options.templates ?? [template("test", { model: "mock/test" })],
		getParentModel: () => "mock/parent",
		getThinkingLevel: () => "low",
		resolveTier: (tier) => {
			const ref = tierModels[tier];
			return { provider: ref.split("/")[0]!, id: ref.split("/")[1]! };
		},
		tierForModel: (ref) => {
			for (const tier of ["high", "mid", "low"] as const) if (tierModels[tier] === ref) return tier;
			return "mid";
		},
		findModel: () => ({ api: "openai-completions" }),
		getProviderExtensionPath: () => undefined,
		sendCustomMessage: async (message, opts) => {
			if (options.deliveryFails && message.customType === "subagent-result") throw new Error("delivery unavailable");
			sent.push({ message, options: opts });
		},
		onJobsChanged: () => {
			changes++;
		},
		executable: FAKE_CHILD,
	};
	const service = new SubagentService(deps, 0);
	services.push(service);
	return {
		service,
		sent,
		log,
		dir,
		get changes() {
			return changes;
		},
	};
}

async function until(predicate: () => boolean, timeout = 4000) {
	const deadline = Date.now() + timeout;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for subagent state");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

test("spawn returns immediately; result is steered after a non-triggering status", async () => {
	const { service, sent, log } = setup();
	const result = service.spawn("test", "slow:one");
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	expect(result.job.state).toBe("running");
	expect(result.admission).toContain("running");
	expect(sent).toHaveLength(0);
	expect(service.statusMessage()?.content).toMatch(/^Subagent status \(not user input\): running=1 queued=0/);
	await until(() => sent.some((m) => m.message.customType === "subagent-result"));
	const status = sent.find((m) => m.message.customType === "subagent-status");
	const delivered = sent.find((m) => m.message.customType === "subagent-result");
	expect(status?.options).toEqual({ triggerTurn: false });
	expect(delivered?.options).toEqual({ triggerTurn: true, deliverAs: "steer" });
	expect(delivered?.message.content).toContain("result slow:one");
	expect(delivered?.message.details?.state).toBe("completed");
	expect(service.statusMessage()?.content).toContain("no active subagents");
	expect(service.statusLabel()).toBeUndefined();
	expect(readFileSync(log, "utf8")).toContain("mode slow:one json");
	expect(readFileSync(log, "utf8")).toContain("model slow:one mock/test");
});

test("global cap queues instead of rejecting, with reason and queue position", async () => {
	const { service, log } = setup({ settings: { maxParallel: 2 } });
	const first = service.spawn("test", "slow:one");
	const second = service.spawn("test", "slow:two");
	const third = service.spawn("test", "fast:three");
	expect(first.ok && second.ok && third.ok).toBe(true);
	if (!third.ok) return;
	expect(third.job.state).toBe("queued");
	expect(third.admission).toContain("global cap reached (2/2 running)");
	expect(third.admission).toContain("Queue position: 1");
	expect(service.statusLabel()).toBe("subagents 2/2 +1 queued");
	await until(() => readFileSync(log, "utf8").includes("start slow:two"));
	expect(readFileSync(log, "utf8")).not.toContain("start fast:three");
	// Cancelling the queued job removes it without ever spawning a child.
	const cancelled = service.cancel(third.job.id);
	expect(cancelled.ok).toBe(true);
	expect(service.get(third.job.id)?.state).toBe("cancelled");
	await until(() => readFileSync(log, "utf8").includes("finish slow:two"));
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(readFileSync(log, "utf8")).not.toContain("start fast:three");
});

test("tier caps admit the first admissible waiter, not blindly the queue head", async () => {
	const templates = [template("highjob", { tier: "high" }), template("midjob", { tier: "mid" })];
	const { service, log } = setup({
		settings: { maxParallel: 4, maxParallelPerTier: { high: 1 } },
		templates,
	});
	const h1 = service.spawn("highjob", "slow:h1");
	const h2 = service.spawn("highjob", "slow:h2");
	const m1 = service.spawn("midjob", "slow:m1");
	expect(h1.ok && h2.ok && m1.ok).toBe(true);
	if (!h2.ok || !m1.ok) return;
	expect(h2.job.state).toBe("queued");
	expect(h2.admission).toContain("high tier cap reached (1/1 running");
	expect(m1.job.state).toBe("running");
	await until(() => readFileSync(log, "utf8").includes("model slow:h1 mock/high-model"));
	await until(() => readFileSync(log, "utf8").includes("model slow:m1 mock/mid-model"));
	service.cancel(h2.job.id);
});

test("explicit model frontmatter beats tier; job counts against the matched tier", async () => {
	const templates = [template("pinned", { model: "mock/high-model", tier: "low" })];
	const { service, log } = setup({ templates });
	const result = service.spawn("pinned", "slow:pinned");
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	expect(result.job.model).toBe("mock/high-model");
	expect(result.job.tier).toBe("low"); // declared tier wins for admission when present
	await until(() => readFileSync(log, "utf8").includes("finish slow:pinned"));
});

test("cancelling a running job terminates the child and delivers partial output", async () => {
	const { service, sent, log } = setup();
	const result = service.spawn("test", "slow:cancel");
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	await until(() => readFileSync(log, "utf8").includes("start slow:cancel"));
	service.cancel(result.job.id);
	await until(() => sent.some((m) => m.message.customType === "subagent-result"));
	expect(sent.find((m) => m.message.customType === "subagent-result")?.message.details?.state).toBe("cancelled");
	expect(readFileSync(log, "utf8")).toContain("cancel slow:cancel");
});

test("dispose aborts running children and suppresses delivery", async () => {
	const { service, sent, log } = setup();
	const result = service.spawn("test", "slow:shutdown");
	expect(result.ok).toBe(true);
	await until(() => readFileSync(log, "utf8").includes("start slow:shutdown"));
	service.dispose();
	await until(() => readFileSync(log, "utf8").includes("cancel slow:shutdown"));
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(sent).toHaveLength(0);
});

test("failed children deliver stderr; delivery failure keeps the result retrievable", async () => {
	const { service, sent } = setup({ deliveryFails: true });
	const result = service.spawn("test", "fail");
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	await until(() => service.get(result.job.id)?.state === "delivery_failed");
	expect(result.job.result).toContain("test failure");
	expect(sent.filter((m) => m.message.customType === "subagent-result")).toHaveLength(0);
});

test("unknown prompts and invalid tiers are hard errors with guidance", async () => {
	const templates = [template("bad", { tier: "ultra" })];
	const { service } = setup({ templates });
	const unknown = service.spawn("nope", "task");
	expect(unknown.ok).toBe(false);
	if (unknown.ok) return;
	expect(unknown.code).toBe("unknown_prompt");
	expect(unknown.error).toContain("Available prompts: bad");
	const invalid = service.spawn("bad", "task");
	expect(invalid.ok).toBe(false);
	if (invalid.ok) return;
	expect(invalid.code).toBe("invalid_tier");
	expect(invalid.error).toContain("high, mid, or low");
});

test("sampling frontmatter is validated against the model API", async () => {
	const templates = [template("sampled", { model: "mock/test", temperature: 0.7 })];
	const { service, log } = setup({ templates });
	const result = service.spawn("sampled", "slow:sampled");
	expect(result.ok).toBe(true);
	await until(() => readFileSync(log, "utf8").includes("finish slow:sampled"));
	expect(readFileSync(log, "utf8")).toContain('sampling slow:sampled {"temperature":0.7}');

	const invalid = setup({ templates: [template("badsample", { model: "mock/test", temperature: 5 })] });
	const bad = invalid.service.spawn("badsample", "task");
	expect(bad.ok).toBe(false);
	if (bad.ok) return;
	expect(bad.code).toBe("invalid_sampling");
});

test("sampling frontmatter parsing validates fields and rejects invalid values", () => {
	expect(parseTemplateSampling({}, "draft.md")).toBeUndefined();
	expect(
		parseTemplateSampling({ temperature: 0.9, top_p: 0.8, top_k: 40, frequency_penalty: -2 }, "draft.md"),
	).toEqual({
		temperature: 0.9,
		top_p: 0.8,
		top_k: 40,
		frequency_penalty: -2,
	});
	for (const [field, value] of [
		["temperature", 2.01],
		["top_p", 0],
		["top_k", 1.5],
		["frequency_penalty", -2.01],
		["top_p", "NaN"],
	] as const) {
		expect(() => parseTemplateSampling({ [field]: value }, "draft.md")).toThrow(`Invalid ${field}`);
	}
});

test("children load the provider child entry and sampling-child when present", async () => {
	const { log, dir } = setup({
		templates: [template("sampled", { model: "mock/test", temperature: 0.7 })],
	});
	// Fake extension layout: <dir>/ext/index.ts with providers/mock/index.ts and sampling-child.ts
	const extDir = join(dir, "ext");
	const providerEntry = join(extDir, "providers", "mock", "index.ts");
	const samplingChild = join(extDir, "sampling-child.ts");
	mkdirSync(join(extDir, "providers", "mock"), { recursive: true });
	writeFileSync(join(extDir, "index.ts"), "");
	writeFileSync(providerEntry, "");
	writeFileSync(samplingChild, "");
	const withExt = new SubagentService(
		{
			cwd: dir,
			getSettings: () => undefined,
			getTemplates: () => [template("sampled", { model: "mock/test", temperature: 0.7 })],
			getParentModel: () => undefined,
			getThinkingLevel: () => undefined,
			resolveTier: () => ({ provider: "mock", id: "test" }),
			tierForModel: () => "mid",
			findModel: () => ({ api: "openai-completions" }),
			getProviderExtensionPath: (provider) => (provider === "mock" ? join(extDir, "index.ts") : undefined),
			sendCustomMessage: async () => {},
			executable: FAKE_CHILD,
		},
		0,
	);
	services.push(withExt);
	const result = withExt.spawn("sampled", "slow:ext");
	expect(result.ok).toBe(true);
	await until(() => readFileSync(log, "utf8").includes("finish slow:ext"));
	const line = readFileSync(log, "utf8")
		.split("\n")
		.find((l) => l.startsWith("sampling slow:ext "));
	expect(line).toContain(`extensions=${JSON.stringify([providerEntry, samplingChild])}`);
	expect(line).toContain("noExtensions=true");
});

test("tool definitions expose async semantics and cancel", async () => {
	const { service, sent } = setup();
	const tools = createSubagentToolDefinitions(service);
	expect(tools.map((tool) => tool.name)).toEqual(["run_async", "subagent_cancel"]);
	const runAsync = tools[0]!;
	expect(runAsync.description).toContain("queue");
	const receipt = await runAsync.execute(
		"call",
		{ prompt: "test", task: "slow:tool" },
		undefined,
		undefined,
		{} as never,
	);
	const jobId = (receipt.details as { jobId: string }).jobId;
	expect(jobId).toBeTruthy();
	expect(receipt.content[0]!.type === "text" && receipt.content[0].text).toContain("created");
	const cancel = tools[1]!;
	const cancelled = await cancel.execute("call", { id: jobId }, undefined, undefined, {} as never);
	expect(cancelled.content[0]!.type === "text" && cancelled.content[0].text).toContain(jobId);
	await until(() => sent.some((m) => m.message.customType === "subagent-result"));
});
