/**
 * Core peer-channel service tests: wire protocol, accept gate, budgets,
 * expiry, stale-socket handling, discovery, and the send tool. Two services
 * in one process talk over real Unix sockets in a temp agent dir.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import {
	createPeerChannelToolDefinitions,
	PEER_MAX_MESSAGE_BYTES,
	type PeerChannelMessage,
	PeerChannelService,
	type PeerChannelServiceDeps,
	type PeerIdentity,
} from "../src/core/peer-channels.ts";
import { SUBAGENT_PARENT_ENV } from "../src/core/subagents.ts";

const dirs: string[] = [];
const services: PeerChannelService[] = [];
const extraServers: net.Server[] = [];

afterEach(() => {
	for (const service of services.splice(0)) service.dispose();
	for (const server of extraServers.splice(0)) server.close();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function tempAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "rxpi-peer-test-"));
	dirs.push(dir);
	return dir;
}

interface Harness {
	service: PeerChannelService;
	delivered: PeerChannelMessage[];
	notices: { text: string; level: string }[];
	accept: (from: PeerIdentity, propose: { ttlMinutes: number; budget: number }) => Promise<boolean>;
}

function makeService(
	agentDir: string,
	sessionId: string,
	options?: { name?: string; cwd?: string; accept?: boolean | ((from: PeerIdentity) => Promise<boolean>) },
): Harness {
	const delivered: PeerChannelMessage[] = [];
	const notices: { text: string; level: string }[] = [];
	const harness: Harness = {
		service: undefined as unknown as PeerChannelService,
		delivered,
		notices,
		accept: async () => true,
	};
	const deps: PeerChannelServiceDeps = {
		sessionId,
		cwd: options?.cwd ?? `/projects/${sessionId}`,
		agentDir,
		getSessionName: () => options?.name,
		deliverMessage: async (message) => {
			delivered.push(message);
		},
		requestAccept: (from, propose) => harness.accept(from, propose),
		notify: (text, level) => notices.push({ text, level }),
	};
	harness.service = new PeerChannelService(deps);
	services.push(harness.service);
	return harness;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("waitFor timed out");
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

const identity = (id: string): PeerIdentity => ({ id, name: id, cwd: `/projects/${id}` });

test("open with accept arms both directions", async () => {
	const dir = tempAgentDir();
	const a = makeService(dir, "session-a", { name: "Alpha" });
	const b = makeService(dir, "session-b", { name: "Beta" });
	expect((await a.service.start()).ok).toBe(true);
	expect((await b.service.start()).ok).toBe(true);

	const result = await a.service.open("session-b", 30, 20);
	expect(result).toMatchObject({ ok: true, name: "Beta", peerOpen: false, rearmed: false });
	// B accepts asynchronously and says hello back.
	await waitFor(() => a.service.list()[0]?.peerOpen === true);
	expect(b.service.list()).toHaveLength(1);
	expect(b.service.list()[0]).toMatchObject({ peerId: "session-a", peerName: "Alpha", budgetRemaining: 20 });
	expect(a.service.statusLabel()).toContain("⇄ Beta");
	expect(b.service.statusLabel()).toContain("⇄ Alpha");
});

test("declined accept leaves the opener waiting", async () => {
	const dir = tempAgentDir();
	const a = makeService(dir, "session-a");
	const b = makeService(dir, "session-b");
	b.accept = async () => false;
	await a.service.start();
	await b.service.start();

	await a.service.open("session-b", 30, 20);
	await waitFor(() => b.notices.some((n) => n.text.includes("declined")));
	expect(b.service.list()).toHaveLength(0);
	expect(a.service.list()[0]?.peerOpen).toBeFalsy();
	expect(a.service.statusLabel()).toContain("→");
});

test("send delivers with follow-up semantics and decrements the receiver budget", async () => {
	const dir = tempAgentDir();
	const a = makeService(dir, "session-a", { name: "Alpha" });
	const b = makeService(dir, "session-b", { name: "Beta" });
	await a.service.start();
	await b.service.start();
	await a.service.open("session-b", 30, 20);
	await waitFor(() => b.service.list().length === 1);

	const result = await a.service.send("session-b", "hello peer");
	expect(result).toEqual({ ok: true, peerName: "Beta", budgetRemaining: 19 });
	expect(b.delivered).toHaveLength(1);
	expect(b.delivered[0].customType).toBe("peer-channel");
	expect(b.delivered[0].content).toContain("[peer-channel from Alpha");
	expect(b.delivered[0].content).toContain("session id session-a");
	expect(b.delivered[0].content.endsWith("hello peer")).toBe(true);
	expect(b.delivered[0].details).toMatchObject({ fromId: "session-a", fromName: "Alpha" });
	expect(b.service.list()[0].budgetRemaining).toBe(19);
});

test("budget exhaustion rejects further sends until re-arm", async () => {
	const dir = tempAgentDir();
	const a = makeService(dir, "session-a");
	const b = makeService(dir, "session-b");
	await a.service.start();
	await b.service.start();
	await a.service.open("session-b", 30, 1);
	await waitFor(() => b.service.list().length === 1);

	expect((await a.service.send("session-b", "one")).ok).toBe(true);
	const second = await a.service.send("session-b", "two");
	expect(second.ok).toBe(false);
	if (!second.ok) expect(second.error).toContain("budget exhausted");
	expect(b.notices.some((n) => n.level === "warning" && n.text.includes("exhausted"))).toBe(true);

	// Receiver re-arms with a fresh budget.
	await b.service.open("session-a", 30, 5);
	expect(b.service.list()[0].budgetRemaining).toBe(5);
	expect((await a.service.send("session-b", "three")).ok).toBe(true);
});

test("expired channels are pruned and sends fail", async () => {
	const dir = tempAgentDir();
	const a = makeService(dir, "session-a");
	const b = makeService(dir, "session-b");
	await a.service.start();
	await b.service.start();
	// 0.001 min = 60 ms TTL.
	await a.service.open("session-b", 0.001, 20);
	await waitFor(() => b.service.list().length === 1);
	await new Promise((resolve) => setTimeout(resolve, 100));

	const result = await a.service.send("session-b", "late");
	expect(result.ok).toBe(false);
	expect(a.service.list()).toHaveLength(0);
	expect(a.service.statusLabel()).toBeUndefined();
});

test("send validation: no channel, self, name-instead-of-id, oversize", async () => {
	const dir = tempAgentDir();
	const a = makeService(dir, "session-a", { name: "Alpha" });
	const b = makeService(dir, "session-b", { name: "Beta" });
	await a.service.start();
	await b.service.start();

	expect((await a.service.send("session-b", "x")).ok).toBe(false);
	expect((await a.service.send("session-a", "x")).ok).toBe(false);
	expect((await a.service.send("not a uuid!", "x")).ok).toBe(false);
	const oversize = await a.service.send("session-b", "x".repeat(PEER_MAX_MESSAGE_BYTES + 1));
	expect(oversize.ok).toBe(false);

	await a.service.open("session-b", 30, 20);
	await waitFor(() => b.service.list().length === 1);
	const byName = await a.service.send("Beta", "x");
	expect(byName.ok).toBe(false);
	if (!byName.ok) expect(byName.error).toContain('Use peer: "session-b"');
});

test("wire protocol: malformed JSON, malformed request, oversize frame, empty send", async () => {
	const dir = tempAgentDir();
	const a = makeService(dir, "session-a");
	await a.service.start();
	const sockPath = join(dir, "ipc", "session-a.sock");

	expect(JSON.parse(await rawRequest(sockPath, "not json\n"))).toMatchObject({ ok: false, error: "invalid JSON" });
	expect(JSON.parse(await rawRequest(sockPath, "{}\n"))).toMatchObject({ ok: false, error: "malformed request" });
	expect(
		JSON.parse(await rawRequest(sockPath, `${JSON.stringify({ type: "send", from: identity("x"), text: "  " })}\n`)),
	).toMatchObject({ ok: false, error: "malformed send request" });
	const big = JSON.stringify({ type: "info", from: identity("x"), pad: "y".repeat(130 * 1024) });
	expect(JSON.parse(await rawRequest(sockPath, `${big}\n`))).toMatchObject({ ok: false, error: "frame too large" });
});

test("start replaces a stale socket but never a responsive one", async () => {
	const dir = tempAgentDir();
	mkdirSync(join(dir, "ipc"), { recursive: true });
	const sockPath = join(dir, "ipc", "session-a.sock");

	// Stale: a socket file nobody listens on (connect refused).
	const dead = net.createServer();
	await new Promise<void>((resolve) => dead.listen(sockPath, resolve));
	await new Promise<void>((resolve) => dead.close(() => resolve()));
	// close() unlinks on some platforms; recreate a stale file if needed.
	writeFileSync(sockPath, "");
	const a = makeService(dir, "session-a");
	expect((await a.service.start()).ok).toBe(true);

	// Responsive owner: a second service with the same id must refuse, not unlink.
	const b = makeService(dir, "session-a");
	const result = await b.service.start();
	expect(result.ok).toBe(false);
	expect((await a.service.listLiveSessions()).length).toBe(0); // self excluded; a still owns it
	const info = JSON.parse(
		await rawRequest(sockPath, `${JSON.stringify({ type: "info", from: identity("probe") })}\n`),
	);
	expect(info).toMatchObject({ ok: true, kind: "info" });
});

test("start replaces a nonresponsive socket owner", async () => {
	const dir = tempAgentDir();
	mkdirSync(join(dir, "ipc"), { recursive: true });
	const sockPath = join(dir, "ipc", "session-a.sock");
	// Accepts connections but never answers: connect succeeds, probe must fail.
	const zombie = net.createServer(() => {});
	extraServers.push(zombie);
	await new Promise<void>((resolve) => zombie.listen(sockPath, resolve));

	const a = makeService(dir, "session-a");
	expect((await a.service.start()).ok).toBe(true);
	zombie.close();
});

test("listLiveSessions probes identity and skips dead sockets", async () => {
	const dir = tempAgentDir();
	const a = makeService(dir, "session-a", { name: "Alpha", cwd: "/projects/alpha" });
	const b = makeService(dir, "session-b", { name: "Beta", cwd: "/projects/beta" });
	await a.service.start();
	await b.service.start();
	// A dead socket file: connect refused, skipped.
	writeFileSync(join(dir, "ipc", "session-dead.sock"), "");

	const sessions = await a.service.listLiveSessions();
	expect(sessions).toEqual([{ id: "session-b", name: "Beta", cwd: "/projects/beta" }]);
});

test("listLiveSessions excludes subagent children", async () => {
	const dir = tempAgentDir();
	const a = makeService(dir, "session-a", { name: "Alpha", cwd: "/projects/alpha" });
	const b = makeService(dir, "session-b", { name: "Beta", cwd: "/projects/beta" });
	await a.service.start();
	await b.service.start();
	// Both services share this process; the env var makes every info responder
	// report as a subagent child, which is exactly what a spawned child does.
	const previous = process.env[SUBAGENT_PARENT_ENV];
	process.env[SUBAGENT_PARENT_ENV] = "session-parent";
	try {
		expect(await a.service.listLiveSessions()).toEqual([]);
	} finally {
		if (previous === undefined) delete process.env[SUBAGENT_PARENT_ENV];
		else process.env[SUBAGENT_PARENT_ENV] = previous;
	}
	expect((await a.service.listLiveSessions()).map((s) => s.id)).toEqual(["session-b"]);
});

test("close removes one or all channels", async () => {
	const dir = tempAgentDir();
	const a = makeService(dir, "session-a");
	const b = makeService(dir, "session-b");
	await a.service.start();
	await b.service.start();
	await a.service.open("session-b", 30, 20);
	expect(a.service.close("session-b")).toBe(true);
	expect(a.service.close("session-b")).toBe(false);
	expect(a.service.list()).toHaveLength(0);
	await a.service.open("session-b", 30, 20);
	a.service.close();
	expect(a.service.list()).toHaveLength(0);
	expect(a.service.statusText()).toContain("No open channels");
});

test("dispose removes the owned socket", async () => {
	const dir = tempAgentDir();
	const a = makeService(dir, "session-a");
	await a.service.start();
	const sockPath = join(dir, "ipc", "session-a.sock");
	a.service.dispose();
	expect(existsSync(sockPath)).toBe(false);
});

test("shared budget: egress decrements the local counter and reports it", async () => {
	const dir = tempAgentDir();
	const a = makeService(dir, "session-a", { name: "Alpha" });
	const b = makeService(dir, "session-b", { name: "Beta" });
	await a.service.start();
	await b.service.start();
	// B arms back first (the subagent child's implicit arm), then A opens shared.
	b.service.arm("session-a", 30, 20);
	const opened = await a.service.open("session-b", 30, 2, { sharedBudget: true });
	expect(opened).toMatchObject({ ok: true, peerOpen: true });

	const first = await a.service.send("session-b", "one");
	expect(first).toMatchObject({ ok: true, budgetRemaining: 1 });
	expect(a.service.list()[0].budgetRemaining).toBe(1);
	const second = await a.service.send("session-b", "two");
	expect(second).toMatchObject({ ok: true, budgetRemaining: 0 });
	const third = await a.service.send("session-b", "three");
	expect(third.ok).toBe(false);
	if (!third.ok) expect(third.error).toContain("both directions");
});

test("shared budget: failed delivery refunds the egress decrement", async () => {
	const dir = tempAgentDir();
	const a = makeService(dir, "session-a");
	await a.service.start();
	// Armed toward a peer with no socket: the wire write fails.
	a.service.arm("session-gone", 30, 2, undefined, undefined, { sharedBudget: true });
	const result = await a.service.send("session-gone", "lost");
	expect(result.ok).toBe(false);
	expect(a.service.list()[0].budgetRemaining).toBe(2);
});

test("send tool reports delivery and failure", async () => {
	const dir = tempAgentDir();
	const a = makeService(dir, "session-a", { name: "Alpha" });
	const b = makeService(dir, "session-b", { name: "Beta" });
	await a.service.start();
	await b.service.start();
	const [tool] = createPeerChannelToolDefinitions(a.service);
	expect(tool.name).toBe("send_to_session");

	const fail = await tool.execute("t1", { peer: "session-b", message: "x" }, undefined, undefined, undefined as never);
	expect(fail.content[0]).toMatchObject({ type: "text" });
	expect((fail.content[0] as { text: string }).text).toContain("Not delivered");

	await a.service.open("session-b", 30, 20);
	await waitFor(() => b.service.list().length === 1);
	const ok = await tool.execute("t2", { peer: "session-b", message: "hi" }, undefined, undefined, undefined as never);
	expect((ok.content[0] as { text: string }).text).toContain("Delivered to Beta");
	expect(ok.details).toMatchObject({ ok: true, budgetRemaining: 19 });
});
