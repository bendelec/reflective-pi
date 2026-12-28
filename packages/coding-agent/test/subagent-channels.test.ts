/**
 * WP5c: automatic parent<->subagent channels. A real PeerChannelService acts
 * as the parent; children are the fake executable fixture in "chan:" mode,
 * which speaks the wire protocol on a real socket. Covers arming after
 * admission (not while queued), the shared total budget across both
 * directions, cleanup on completion/cancel, budget-0 disable, and the
 * non-fatal readiness timeout.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { type PeerChannelMessage, PeerChannelService, type PeerIdentity } from "../src/core/peer-channels.ts";
import type { PromptTemplate } from "../src/core/prompt-templates.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import { SubagentService, type SubagentServiceDeps, type SubagentSettings } from "../src/core/subagents.ts";

const FAKE_CHILD = join(import.meta.dirname, "fixtures", "fake-subagent.cjs");

const dirs: string[] = [];
const services: SubagentService[] = [];
const peers: PeerChannelService[] = [];

afterEach(() => {
	for (const service of services.splice(0)) service.dispose();
	for (const peer of peers.splice(0)) peer.dispose();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	delete process.env.PI_SUBAGENT_TEST_LOG;
	delete process.env.PI_SUBAGENT_TEST_IPC_DIR;
});

function template(): PromptTemplate {
	return {
		name: "test",
		description: "test",
		content: "Work: $@",
		filePath: "/fake/test.md",
		sourceInfo: createSyntheticSourceInfo("/fake/test.md", { source: "prompt" }),
		frontmatter: { model: "mock/test" },
	};
}

function setup(options: { settings?: SubagentSettings; armTimeoutMs?: number } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "rxpi-subagent-channels-"));
	dirs.push(dir);
	const log = join(dir, "children.log");
	writeFileSync(log, "");
	process.env.PI_SUBAGENT_TEST_LOG = log;
	const delivered: PeerChannelMessage[] = [];
	const parent = new PeerChannelService({
		sessionId: "parent-session",
		cwd: dir,
		agentDir: dir,
		getSessionName: () => "Parent",
		deliverMessage: async (message) => {
			delivered.push(message);
		},
	});
	peers.push(parent);
	const deps: SubagentServiceDeps = {
		cwd: dir,
		getSettings: () => options.settings,
		getTemplates: () => [template()],
		getParentModel: () => "mock/parent",
		getThinkingLevel: () => "low",
		resolveTier: () => ({ provider: "mock", id: "test" }),
		tierForModel: () => "mid",
		findModel: () => ({ api: "openai-completions" }),
		getProviderExtensionPath: () => undefined,
		sendCustomMessage: async () => {},
		getPeerChannels: () => parent,
		channelArmTimeoutMs: options.armTimeoutMs ?? 3000,
		executable: FAKE_CHILD,
	};
	const service = new SubagentService(deps, 0);
	services.push(service);
	return { service, parent, delivered, log, dir };
}

async function until(predicate: () => boolean, timeout = 5000) {
	const deadline = Date.now() + timeout;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for channel state");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function rawRequest(socketPath: string, payload: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const sock = net.connect(socketPath);
		let buf = "";
		sock.setTimeout(3000, () => {
			sock.destroy();
			reject(new Error("raw request timed out"));
		});
		sock.on("connect", () => sock.write(payload));
		sock.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			if (buf.includes("\n")) {
				sock.destroy();
				resolve(buf.slice(0, buf.indexOf("\n")));
			}
		});
		sock.on("error", reject);
	});
}

const childIdentity = (id: string): PeerIdentity => ({ id, name: "FakeChild", cwd: "/fake" });

test("running job arms a shared channel; queued job does not; cancel closes it", async () => {
	const { service, parent, log, dir } = setup({ settings: { maxParallel: 1, channelBudget: 5 } });
	await parent.start();
	process.env.PI_SUBAGENT_TEST_IPC_DIR = join(dir, "ipc");

	const first = service.spawn("test", "chan:hold");
	const second = service.spawn("test", "chan:hold2");
	expect(first.ok && second.ok).toBe(true);
	if (!first.ok || !second.ok) return;
	expect(second.job.state).toBe("queued");
	expect(second.job.channelPeerId).toBeUndefined();

	await until(() => first.job.channelPeerId === "fake-child-hold");
	const channel = parent.list().find((c) => c.peerId === "fake-child-hold");
	expect(channel).toMatchObject({ sharedBudget: true, peerOpen: true, budgetTotal: 5, budgetRemaining: 5 });
	expect(parent.list()).toHaveLength(1); // queued job has no channel

	// Child received the parent identity, budget, and the hint in its task text.
	const logText = readFileSync(log, "utf8");
	expect(logText).toContain("chanenv chan:hold parent=parent-session budget=5");
	const taskLine = logText.split("\n").find((l) => l.startsWith('tasktext "chan:hold'));
	expect(taskLine).toContain("send_to_session");
	expect(taskLine).toContain("parent-session");
	expect(taskLine).toContain("5 messages total");

	// Cancel terminates the child and closes the parent-side channel.
	service.cancel(first.job.id);
	await until(() => first.job.state === "cancelled");
	await until(() => parent.list().every((c) => c.peerId !== "fake-child-hold"));
	// The queued job is admitted and arms its own channel.
	await until(() => second.job.channelPeerId === "fake-child-hold2");
	service.cancel(second.job.id);
	await until(() => second.job.state === "cancelled");
});

test("total budget is shared across both directions and enforced parent-side", async () => {
	const { service, parent, delivered, dir } = setup({ settings: { channelBudget: 2 } });
	await parent.start();
	process.env.PI_SUBAGENT_TEST_IPC_DIR = join(dir, "ipc");
	const spawned = service.spawn("test", "chan:hold");
	expect(spawned.ok).toBe(true);
	if (!spawned.ok) return;
	await until(() => spawned.job.channelPeerId === "fake-child-hold");
	const childId = "fake-child-hold";

	// Direction 1: parent -> child consumes the shared counter.
	const out = await parent.send(childId, "question 1");
	expect(out).toMatchObject({ ok: true, budgetRemaining: 1 });

	// Direction 2: child -> parent (raw wire frame) consumes the SAME counter.
	const ingress = JSON.parse(
		await rawRequest(
			join(dir, "ipc", "parent-session.sock"),
			`${JSON.stringify({ type: "send", from: childIdentity(childId), text: "answer 1" })}\n`,
		),
	);
	expect(ingress).toMatchObject({ ok: true, budgetRemaining: 0 });
	expect(delivered).toHaveLength(1);
	expect(delivered[0].content).toContain("answer 1");

	// Both directions now reject with the shared-budget explanation.
	const out2 = await parent.send(childId, "question 2");
	expect(out2.ok).toBe(false);
	if (!out2.ok) expect(out2.error).toContain("budget exhausted");
	const ingress2 = JSON.parse(
		await rawRequest(
			join(dir, "ipc", "parent-session.sock"),
			`${JSON.stringify({ type: "send", from: childIdentity(childId), text: "answer 2" })}\n`,
		),
	);
	expect(ingress2.ok).toBe(false);
	expect(ingress2.error).toContain("budget exhausted");
	expect(delivered).toHaveLength(1);

	service.cancel(spawned.job.id);
	await until(() => spawned.job.state === "cancelled");
});

test("channel closes when the job completes normally", async () => {
	const { service, parent, dir } = setup();
	await parent.start();
	process.env.PI_SUBAGENT_TEST_IPC_DIR = join(dir, "ipc");
	const spawned = service.spawn("test", "chan:ok");
	expect(spawned.ok).toBe(true);
	if (!spawned.ok) return;
	await until(() => spawned.job.channelPeerId === "fake-child-ok");
	await until(() => spawned.job.state === "completed");
	expect(spawned.job.channelPeerId).toBeUndefined();
	expect(parent.list()).toHaveLength(0);
});

test("channelBudget 0 disables the channel entirely", async () => {
	const { service, parent, log, dir } = setup({ settings: { channelBudget: 0 } });
	await parent.start();
	process.env.PI_SUBAGENT_TEST_IPC_DIR = join(dir, "ipc");
	const spawned = service.spawn("test", "chan:ok");
	expect(spawned.ok).toBe(true);
	if (!spawned.ok) return;
	await until(() => spawned.job.state === "completed");
	expect(spawned.job.channelPeerId).toBeUndefined();
	expect(parent.list()).toHaveLength(0);
	expect(readFileSync(log, "utf8")).toContain("chanenv chan:ok parent=(none) budget=(none)");
});

test("readiness timeout is non-fatal: job runs without a channel", async () => {
	const { service, parent, dir } = setup({ armTimeoutMs: 300 });
	await parent.start();
	process.env.PI_SUBAGENT_TEST_IPC_DIR = join(dir, "ipc");
	// Alive but socketless: the arm loop hits its deadline while the job runs.
	const spawned = service.spawn("test", "chan:holdnosocket");
	expect(spawned.ok).toBe(true);
	if (!spawned.ok) return;
	await until(() =>
		spawned.job.activity.items.some((item) => item.kind === "diagnostic" && item.text.includes("without it")),
	);
	expect(spawned.job.state).toBe("running");
	expect(spawned.job.channelPeerId).toBeUndefined();
	expect(parent.list()).toHaveLength(0);
	service.cancel(spawned.job.id);
	await until(() => spawned.job.state === "cancelled");
});
