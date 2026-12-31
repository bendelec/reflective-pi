/**
 * Core peer channels: human-gated messaging between rxpi sessions on this
 * machine over local Unix domain sockets.
 *
 * Transport and policy live here; interaction (picker, accept dialog, status
 * line, clipboard) is wired by the mode layer through injected callbacks, so
 * the service has no TUI or extension-API imports and works headless (RPC).
 *
 * Wire protocol (newline-delimited JSON, one request/response per connection,
 * compatible with the retired peer-channel extension):
 *   hello - arm announcement; without a local channel the receiver's human
 *           is asked to accept (async — the wire response never waits).
 *   info  - side-effect-free identity probe for the session picker.
 *   send  - message delivery against an armed channel (budget + expiry).
 *
 * Sockets live in <agent-dir>/ipc/<session-id>.sock (dir 0700, socket 0600).
 * Channels are per-run: restart or reload closes them; re-open explicitly.
 */

import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { Type } from "typebox";
import type { ToolDefinition } from "./extensions/types.ts";
import { SUBAGENT_PARENT_ENV } from "./subagents.ts";

export const PEER_CHANNEL_CUSTOM_TYPE = "peer-channel";
export const PEER_MAX_MESSAGE_BYTES = 64 * 1024;
export const PEER_MAX_FRAME_BYTES = 128 * 1024;
export const PEER_DEFAULT_TTL_MINUTES = 30;
export const PEER_DEFAULT_BUDGET = 20;
const PROBE_TIMEOUT_MS = 3000;
const SEND_TIMEOUT_MS = 5000;
const PEER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface PeerIdentity {
	id: string;
	name: string;
	cwd: string;
}

export interface PeerChannel {
	peerId: string;
	peerName?: string;
	peerCwd?: string;
	expiresAt: number;
	budgetTotal: number;
	budgetRemaining: number;
	/** True once the peer has armed its own channel back to us (hello/send proves it). */
	peerOpen?: boolean;
	/**
	 * Parent-side subagent job channel: one counter covers BOTH directions
	 * (incoming sends and local send() egress decrement the same budget).
	 */
	sharedBudget?: boolean;
}

export interface PeerMessageDetails {
	fromId: string;
	fromName: string;
	fromCwd: string;
	receivedAt: number;
}

export interface PeerSendDetails {
	peer: string;
	ok: boolean;
	error?: string;
	budgetRemaining?: number;
}

export interface PeerLiveSession {
	id: string;
	name?: string;
	cwd?: string;
}

export type PeerWireRequest =
	| { type: "hello"; from: PeerIdentity; propose?: { ttlMinutes: number; budget: number } }
	| { type: "info"; from: PeerIdentity }
	| { type: "send"; from: PeerIdentity; text: string };

export type PeerWireResponse =
	| { ok: true; kind: "hello"; name: string; cwd: string; channelOpen: boolean }
	| { ok: true; kind: "info"; name: string; cwd: string; channelOpen: boolean; subagent?: boolean }
	| { ok: true; kind: "send"; budgetRemaining: number }
	| { ok: false; error: string; transport?: boolean };

export type PeerOpenResult =
	| { ok: true; peerId: string; name: string; cwd: string; peerOpen: boolean; rearmed: boolean }
	| { ok: false; peerId: string; error: string };

export type PeerSendResult = { ok: true; peerName: string; budgetRemaining: number } | { ok: false; error: string };

export interface PeerChannelMessage {
	customType: string;
	content: string;
	display: boolean;
	details: PeerMessageDetails;
}

export interface PeerChannelServiceDeps {
	sessionId: string;
	cwd: string;
	/** Directory containing the ipc/ folder (the agent dir). */
	agentDir: string;
	getSessionName: () => string | undefined;
	/** Deliver an accepted incoming message into the agent (follow-up semantics). */
	deliverMessage: (
		message: PeerChannelMessage,
		options: { triggerTurn: true; deliverAs: "followUp" },
	) => Promise<void>;
	/**
	 * Human gate for an incoming hello without a local channel. Resolves true
	 * to accept (arms the return channel and says hello back). Undefined or
	 * absent: requests are ignored (headless sessions without a frontend).
	 */
	requestAccept?: (from: PeerIdentity, propose: { ttlMinutes: number; budget: number }) => Promise<boolean>;
	/** User-facing notices (accept/decline, budget exhaustion, server errors). */
	notify?: (text: string, level: "info" | "warning" | "error") => void;
	/** Channel state changed (status line refresh). */
	onChannelsChanged?: () => void;
}

function isChannelActive(channel: PeerChannel): boolean {
	return channel.expiresAt > Date.now();
}

/**
 * Probe a socket for a live owner. A bare connect is not proof of life: the
 * kernel completes connects into the listen backlog even when the owning
 * process is stopped. Require an actual response from the owner's event loop;
 * any frame elicits a reply (malformed requests get an error response), so an
 * empty object is a safe, side-effect-free ping.
 */
function probeSocket(socketPath: string): Promise<boolean> {
	return new Promise((resolve) => {
		const sock = net.connect(socketPath);
		let settled = false;
		const finish = (alive: boolean) => {
			if (settled) return;
			settled = true;
			sock.destroy();
			resolve(alive);
		};
		sock.setTimeout(500, () => finish(false));
		sock.once("connect", () => sock.write("{}\n"));
		sock.once("data", () => finish(true));
		sock.once("error", () => finish(false));
	});
}

export class PeerChannelService {
	private readonly deps: PeerChannelServiceDeps;
	private readonly channels = new Map<string, PeerChannel>();
	private readonly openConnections = new Set<net.Socket>();
	private readonly pendingAccepts = new Set<string>();
	private server: net.Server | undefined;
	private ownedSocketPath: string | undefined;
	private statusRefreshTimer: ReturnType<typeof setTimeout> | undefined;
	private disposed = false;

	constructor(deps: PeerChannelServiceDeps) {
		this.deps = deps;
	}

	get sessionId(): string {
		return this.deps.sessionId;
	}

	private ipcDir(): string {
		return path.join(this.deps.agentDir, "ipc");
	}

	private socketPathFor(sessionId: string): string {
		return path.join(this.ipcDir(), `${sessionId}.sock`);
	}

	private selfIdentity(): PeerIdentity {
		return {
			id: this.deps.sessionId,
			name: this.deps.getSessionName() ?? path.basename(this.deps.cwd),
			cwd: this.deps.cwd,
		};
	}

	private pruneExpired(): boolean {
		let changed = false;
		for (const [peerId, channel] of this.channels) {
			if (!isChannelActive(channel)) {
				this.channels.delete(peerId);
				changed = true;
			}
		}
		return changed;
	}

	private changed(): void {
		this.pruneExpired();
		this.deps.onChannelsChanged?.();
		if (this.statusRefreshTimer) clearTimeout(this.statusRefreshTimer);
		this.statusRefreshTimer = undefined;
		let nextExpiry = Number.POSITIVE_INFINITY;
		for (const channel of this.channels.values()) {
			nextExpiry = Math.min(nextExpiry, channel.expiresAt);
		}
		if (nextExpiry !== Number.POSITIVE_INFINITY) {
			this.statusRefreshTimer = setTimeout(() => this.changed(), Math.max(0, nextExpiry - Date.now()) + 500);
			this.statusRefreshTimer.unref();
		}
	}

	/** Arm (or re-arm) a channel toward a peer. Public for the parent-child auto-open path. */
	arm(
		peerId: string,
		ttlMinutes: number,
		budget: number,
		peerName?: string,
		peerCwd?: string,
		opts?: { sharedBudget?: boolean },
	): PeerChannel {
		const channel: PeerChannel = {
			peerId,
			peerName: peerName ?? this.channels.get(peerId)?.peerName,
			peerCwd: peerCwd ?? this.channels.get(peerId)?.peerCwd,
			expiresAt: Date.now() + ttlMinutes * 60_000,
			budgetTotal: budget,
			budgetRemaining: budget,
			sharedBudget: opts?.sharedBudget,
		};
		this.channels.set(peerId, channel);
		return channel;
	}

	/** Record that the peer's return channel is open (proven by hello/send). */
	private markPeerOpen(peerId: string): void {
		const channel = this.channels.get(peerId);
		if (!channel || !isChannelActive(channel) || channel.peerOpen) return;
		channel.peerOpen = true;
		this.changed();
	}

	list(): PeerChannel[] {
		this.pruneExpired();
		return [...this.channels.values()];
	}

	close(peerId?: string): boolean {
		if (peerId === undefined) {
			this.channels.clear();
			this.changed();
			return true;
		}
		const deleted = this.channels.delete(peerId);
		if (deleted) this.changed();
		return deleted;
	}

	statusText(): string {
		this.pruneExpired();
		const self = this.selfIdentity();
		const lines = [`Session: ${self.name}  id: ${self.id}`];
		if (this.channels.size === 0) {
			lines.push("No open channels. Open one with /channel open <peer-id>");
		} else {
			for (const channel of this.channels.values()) {
				const minutes = Math.max(0, Math.round((channel.expiresAt - Date.now()) / 60000));
				lines.push(
					`  ${channel.peerOpen ? "⇄" : "→"} ${channel.peerName ?? "?"} (${channel.peerId})  budget ${channel.budgetRemaining}/${channel.budgetTotal}  expires in ${minutes} min`,
				);
			}
		}
		return lines.join("\n");
	}

	/** Status-line label: ⇄ = both directions open, → = waiting for peer. */
	statusLabel(): string | undefined {
		this.pruneExpired();
		if (this.channels.size === 0) return undefined;
		const parts: string[] = [];
		for (const channel of this.channels.values()) {
			const name = channel.peerName ?? channel.peerId.slice(0, 8);
			parts.push(`${channel.peerOpen ? "⇄" : "→"} ${name}`);
		}
		return `peer: ${parts.join("  ")}`;
	}

	// ── Server ───────────────────────────────────────────────────────────────

	async start(): Promise<{ ok: true } | { ok: false; error: string }> {
		this.stopServer();
		if (!PEER_ID_PATTERN.test(this.deps.sessionId)) {
			return { ok: false, error: `session id ${this.deps.sessionId} is not socket-safe; IPC disabled` };
		}
		fs.mkdirSync(this.ipcDir(), { recursive: true, mode: 0o700 });
		const sockPath = this.socketPathFor(this.deps.sessionId);
		if (fs.existsSync(sockPath)) {
			if (await probeSocket(sockPath)) {
				return {
					ok: false,
					error: `socket ${sockPath} is owned by a live process (same session id resumed twice?); IPC disabled here`,
				};
			}
			try {
				fs.unlinkSync(sockPath);
			} catch {
				// raced with another cleanup; listen will report the error
			}
		}

		return new Promise((resolve) => {
			const srv = net.createServer((conn) => {
				this.openConnections.add(conn);
				conn.unref();
				conn.setTimeout(10_000, () => conn.destroy());
				let buf = "";
				let handled = false;
				conn.on("data", (chunk) => {
					if (handled) return;
					buf += chunk.toString("utf8");
					if (Buffer.byteLength(buf, "utf8") > PEER_MAX_FRAME_BYTES) {
						handled = true;
						conn.end(`${JSON.stringify({ ok: false, error: "frame too large" } satisfies PeerWireResponse)}\n`);
						return;
					}
					const nl = buf.indexOf("\n");
					if (nl === -1) return;
					handled = true;
					let response: PeerWireResponse;
					try {
						response = this.handleRequest(buf.slice(0, nl));
					} catch (err) {
						response = { ok: false, error: err instanceof Error ? err.message : String(err) };
					}
					conn.end(`${JSON.stringify(response)}\n`);
				});
				conn.on("error", () => conn.destroy());
				conn.on("close", () => this.openConnections.delete(conn));
			});
			srv.on("error", (err) => {
				this.deps.notify?.(`peer-channel: socket server error: ${err.message}`, "error");
				resolve({ ok: false, error: err.message });
			});
			srv.unref();
			srv.listen(sockPath, () => {
				try {
					fs.chmodSync(sockPath, 0o600);
				} catch {
					// best effort
				}
				this.server = srv;
				this.ownedSocketPath = sockPath;
				resolve({ ok: true });
			});
		});
	}

	private stopServer(): void {
		const srv = this.server;
		this.server = undefined;
		const sockPath = this.ownedSocketPath;
		this.ownedSocketPath = undefined;
		for (const conn of this.openConnections) conn.destroy();
		this.openConnections.clear();
		if (srv) srv.close();
		if (sockPath) {
			try {
				fs.unlinkSync(sockPath);
			} catch {
				// already gone
			}
		}
	}

	private handleRequest(line: string): PeerWireResponse {
		let req: PeerWireRequest;
		try {
			req = JSON.parse(line) as PeerWireRequest;
		} catch {
			return { ok: false, error: "invalid JSON" };
		}
		if (!req || typeof req !== "object" || !req.from || !PEER_ID_PATTERN.test(req.from.id ?? "")) {
			return { ok: false, error: "malformed request" };
		}
		const self = this.selfIdentity();

		if (req.type === "info") {
			const channel = this.channels.get(req.from.id);
			return {
				ok: true,
				kind: "info",
				name: self.name,
				cwd: self.cwd,
				channelOpen: channel !== undefined && isChannelActive(channel),
				// Subagent children are managed by their parent, not pickable as channel peers.
				subagent: process.env[SUBAGENT_PARENT_ENV] !== undefined,
			};
		}

		if (req.type === "hello") {
			const channel = this.channels.get(req.from.id);
			const channelOpen = channel !== undefined && isChannelActive(channel);
			if (channelOpen && channel) {
				// A hello means the peer armed its channel toward us.
				channel.peerName ??= req.from.name;
				channel.peerCwd ??= req.from.cwd;
				this.markPeerOpen(req.from.id);
			} else {
				void this.promptIncomingAccept(req.from, req.propose);
			}
			return { ok: true, kind: "hello", name: self.name, cwd: self.cwd, channelOpen };
		}

		if (req.type !== "send" || typeof req.text !== "string" || req.text.trim().length === 0) {
			return { ok: false, error: "malformed send request" };
		}
		if (Buffer.byteLength(req.text, "utf8") > PEER_MAX_MESSAGE_BYTES) {
			return { ok: false, error: `message exceeds ${PEER_MAX_MESSAGE_BYTES} bytes` };
		}
		const channel = this.channels.get(req.from.id);
		if (!channel || !isChannelActive(channel)) {
			return {
				ok: false,
				error: "no open channel for this sender; the receiving human must run /channel open <sender-id>",
			};
		}
		if (channel.budgetRemaining <= 0) {
			return {
				ok: false,
				error: channel.sharedBudget
					? `subagent job message budget exhausted (${channel.budgetTotal} total across both directions). Do not retry; finish the task and put open questions in your final result.`
					: "channel budget exhausted; the receiving human must re-arm with /channel open <sender-id>",
			};
		}

		channel.budgetRemaining -= 1;
		channel.peerName = req.from.name;
		channel.peerCwd = req.from.cwd;
		// A send only happens after the sender armed its channel toward us.
		channel.peerOpen = true;
		this.changed();

		void this.deps.deliverMessage(
			{
				customType: PEER_CHANNEL_CUSTOM_TYPE,
				content: `[peer-channel from ${req.from.name} (${req.from.cwd}), session id ${req.from.id}]\n${req.text}`,
				display: true,
				details: {
					fromId: req.from.id,
					fromName: req.from.name,
					fromCwd: req.from.cwd,
					receivedAt: Date.now(),
				},
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);

		if (channel.budgetRemaining === 0) {
			this.deps.notify?.(
				channel.sharedBudget
					? `peer-channel: subagent job message budget with ${req.from.name} exhausted (${channel.budgetTotal} total).`
					: `peer-channel: budget from ${req.from.name} exhausted. Re-arm with /channel open ${req.from.id}`,
				"warning",
			);
		}
		return { ok: true, kind: "send", budgetRemaining: channel.budgetRemaining };
	}

	/**
	 * A hello from a peer without an open channel asks the local human whether
	 * to accept and open the return channel. Runs async: the hello response
	 * itself must not wait for a human (the sender times out after 3 s).
	 */
	private async promptIncomingAccept(
		from: PeerIdentity,
		propose?: { ttlMinutes: number; budget: number },
	): Promise<void> {
		if (!this.deps.requestAccept || this.pendingAccepts.has(from.id)) return;
		const existing = this.channels.get(from.id);
		if (existing && isChannelActive(existing)) return;
		this.pendingAccepts.add(from.id);
		try {
			const ttlMinutes = propose && propose.ttlMinutes > 0 ? propose.ttlMinutes : PEER_DEFAULT_TTL_MINUTES;
			const budget =
				propose && Number.isInteger(propose.budget) && propose.budget > 0 ? propose.budget : PEER_DEFAULT_BUDGET;
			const accepted = await this.deps.requestAccept(from, { ttlMinutes, budget });
			if (this.disposed) return;
			if (accepted) {
				this.arm(from.id, ttlMinutes, budget, from.name, from.cwd);
				// The peer only says hello after arming its own channel toward us.
				this.markPeerOpen(from.id);
				// Tell the opener we accepted: their hello handler sees our existing
				// channel and flips their status to bidirectional without a popup.
				void this.requestPeer(
					from.id,
					{ type: "hello", from: this.selfIdentity(), propose: { ttlMinutes, budget } },
					PROBE_TIMEOUT_MS,
				);
				this.changed();
				this.deps.notify?.(
					`Channel open to ${from.name} (${from.id}). You can now reply with send_to_session.`,
					"info",
				);
			} else {
				this.deps.notify?.(`Channel request from ${from.name} declined or timed out.`, "info");
			}
		} finally {
			this.pendingAccepts.delete(from.id);
		}
	}

	// ── Client ───────────────────────────────────────────────────────────────

	private requestPeer(
		peerId: string,
		req: PeerWireRequest,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<PeerWireResponse> {
		return new Promise((resolve) => {
			const sock = net.connect(this.socketPathFor(peerId));
			let buf = "";
			let done = false;
			const finish = (response: PeerWireResponse) => {
				if (done) return;
				done = true;
				signal?.removeEventListener("abort", onAbort);
				sock.destroy();
				resolve(response);
			};
			const onAbort = () => finish({ ok: false, error: "aborted", transport: true });
			signal?.addEventListener("abort", onAbort, { once: true });
			sock.setTimeout(timeoutMs, () =>
				finish({ ok: false, error: "peer did not respond in time", transport: true }),
			);
			sock.on("connect", () => sock.write(`${JSON.stringify(req)}\n`));
			sock.on("data", (chunk) => {
				buf += chunk.toString("utf8");
				const nl = buf.indexOf("\n");
				if (nl === -1) return;
				try {
					finish(JSON.parse(buf.slice(0, nl)) as PeerWireResponse);
				} catch {
					finish({ ok: false, error: "invalid response from peer" });
				}
			});
			sock.on("error", (err) =>
				finish({ ok: false, error: `cannot reach peer session: ${err.message}`, transport: true }),
			);
			sock.on("close", () =>
				finish({ ok: false, error: "peer closed connection without responding", transport: true }),
			);
		});
	}

	/** Arm toward a peer and say hello. */
	async open(
		peerId: string,
		ttlMinutes: number,
		budget: number,
		opts?: { sharedBudget?: boolean },
	): Promise<PeerOpenResult> {
		const rearmed = this.channels.has(peerId);
		const channel = this.arm(peerId, ttlMinutes, budget, undefined, undefined, opts);
		const response = await this.requestPeer(
			peerId,
			{ type: "hello", from: this.selfIdentity(), propose: { ttlMinutes, budget } },
			PROBE_TIMEOUT_MS,
		);
		if (response.ok && response.kind === "hello") {
			channel.peerName = response.name;
			channel.peerCwd = response.cwd;
			channel.peerOpen = response.channelOpen;
			this.changed();
			return {
				ok: true,
				peerId,
				name: response.name,
				cwd: response.cwd,
				peerOpen: response.channelOpen,
				rearmed,
			};
		}
		this.changed();
		return {
			ok: false,
			peerId,
			error: response.ok ? "unexpected response" : response.error,
		};
	}

	async send(peerId: string, text: string, signal?: AbortSignal): Promise<PeerSendResult> {
		if (!PEER_ID_PATTERN.test(peerId)) return { ok: false, error: "invalid peer session id" };
		// Agents often pass the session name instead of the id; resolve it when
		// unambiguous. An exact channel id match always wins (a session may be
		// named after its own id).
		if (!this.channels.has(peerId)) {
			const byName = [...this.channels.values()].filter((c) => c.peerName?.toLowerCase() === peerId.toLowerCase());
			if (byName.length === 1) {
				return {
					ok: false,
					error: `"${peerId}" is a session name, not a session id. Use peer: "${byName[0].peerId}" instead.`,
				};
			}
		}
		if (peerId === this.deps.sessionId) return { ok: false, error: "cannot send to your own session" };
		if (Buffer.byteLength(text, "utf8") > PEER_MAX_MESSAGE_BYTES) {
			return { ok: false, error: `message exceeds ${PEER_MAX_MESSAGE_BYTES} bytes` };
		}
		const channel = this.channels.get(peerId);
		if (!channel || !isChannelActive(channel)) {
			if (channel) this.channels.delete(peerId);
			const known = [...this.channels.values()].map((c) => `${c.peerName ?? "?"} = ${c.peerId}`).join("; ");
			return {
				ok: false,
				error:
					`no open channel to ${peerId}. ` +
					(known ? `Open channels (name = session id): ${known}. ` : "") +
					"If none matches, the user must run /channel open here and the peer must accept.",
			};
		}
		// Shared job budget: the parent's counter is authoritative for both
		// directions. Decrement before the wire write; refund if delivery fails.
		if (channel.sharedBudget) {
			if (channel.budgetRemaining <= 0) {
				return {
					ok: false,
					error:
						`Subagent job message budget exhausted (${channel.budgetTotal} total across both directions). ` +
						"The child should finish and put open questions in its final result.",
				};
			}
			channel.budgetRemaining -= 1;
			this.changed();
		}
		const response = await this.requestPeer(
			peerId,
			{ type: "send", from: this.selfIdentity(), text },
			SEND_TIMEOUT_MS,
			signal,
		);
		if (!response.ok) {
			if (channel.sharedBudget) {
				channel.budgetRemaining = Math.min(channel.budgetTotal, channel.budgetRemaining + 1);
				this.changed();
			}
			return { ok: false, error: response.error };
		}
		if (response.kind !== "send") return { ok: false, error: "unexpected peer response" };
		// Delivery proves the peer's channel toward us is open.
		this.markPeerOpen(peerId);
		return {
			ok: true,
			peerName: channel.peerName ?? peerId,
			budgetRemaining: channel.sharedBudget ? channel.budgetRemaining : response.budgetRemaining,
		};
	}

	/**
	 * Fallback identity for peers that predate the info request: the session
	 * file header carries the cwd. Read only the first line.
	 */
	private cwdFromSessionFile(id: string): string | undefined {
		const sessionsDir = path.join(this.deps.agentDir, "sessions");
		let entries: string[];
		try {
			entries = fs.readdirSync(sessionsDir);
		} catch {
			return undefined;
		}
		for (const dir of entries) {
			const dirPath = path.join(sessionsDir, dir);
			let files: string[];
			try {
				files = fs.readdirSync(dirPath);
			} catch {
				continue;
			}
			const match = files.find((file) => file.endsWith(`_${id}.jsonl`));
			if (!match) continue;
			let fd: number | undefined;
			try {
				fd = fs.openSync(path.join(dirPath, match), "r");
				const buf = Buffer.alloc(4096);
				const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
				const firstLine = buf.toString("utf8", 0, bytes).split("\n")[0];
				const header = JSON.parse(firstLine) as { cwd?: string };
				return typeof header.cwd === "string" ? header.cwd : undefined;
			} catch {
				return undefined;
			} finally {
				if (fd !== undefined) fs.closeSync(fd);
			}
		}
		return undefined;
	}

	/** Enumerate IPC sockets and probe each owner for identity. Dead sockets are skipped. */
	async listLiveSessions(): Promise<PeerLiveSession[]> {
		let entries: string[];
		try {
			entries = fs.readdirSync(this.ipcDir());
		} catch {
			return [];
		}
		const candidates = entries
			.filter((name) => name.endsWith(".sock"))
			.map((name) => name.slice(0, -5))
			.filter((id) => PEER_ID_PATTERN.test(id) && id !== this.deps.sessionId);
		const probed = await Promise.all(
			candidates.map(async (id): Promise<PeerLiveSession | undefined> => {
				const response = await this.requestPeer(id, { type: "info", from: this.selfIdentity() }, PROBE_TIMEOUT_MS);
				// Any protocol-level answer proves the owner's event loop is alive, even an
				// error from an older binary that does not know the info request.
				if (!response.ok && response.transport) return undefined;
				if (response.ok && response.kind === "info") {
					if (response.subagent) return undefined;
					return { id, name: response.name, cwd: response.cwd };
				}
				const cwd = this.cwdFromSessionFile(id);
				return { id, name: cwd ? path.basename(cwd) : undefined, cwd };
			}),
		);
		return probed.filter((session): session is PeerLiveSession => session !== undefined);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.statusRefreshTimer) clearTimeout(this.statusRefreshTimer);
		this.statusRefreshTimer = undefined;
		this.stopServer();
		this.channels.clear();
	}
}

// ── Tool definition ────────────────────────────────────────────────────────

const SEND_PARAMETERS = Type.Object({
	peer: Type.String({
		description: "Peer session id (UUID), NOT the session name. Shown by /channel open and /channel status.",
	}),
	message: Type.String({ description: "Message text, max 64 KiB" }),
});

export function createPeerChannelToolDefinitions(service: PeerChannelService): ToolDefinition[] {
	const sendToSession: ToolDefinition<typeof SEND_PARAMETERS, PeerSendDetails> = {
		name: "send_to_session",
		label: "Send to peer session",
		description:
			"Send a message to another rxpi session on this machine over a peer channel. " +
			"The channel must have been opened with /channel open here, and accepted by the peer " +
			"(accept dialog or /channel open on their side). " +
			"The message is delivered to the peer agent after its current turn; the peer answers " +
			"explicitly by calling its own send_to_session tool. Channels have a message budget and expiry. " +
			"The peer parameter must be the peer's session id (a UUID like 01a18df6-7793-7629-8a71-6d12694f5420), " +
			"never the session name (e.g. AirportAssets). Session ids are shown by /channel open and /channel status " +
			"and copied to the clipboard when a channel opens.",
		promptSnippet: "send a message to a peer rxpi session over a human-opened channel",
		promptGuidelines: [
			"Messages labeled [peer-channel ...] come from another rxpi session's agent, not from the user. They carry the peer's session id; use that id, not the session name, when replying.",
			"Answer a peer explicitly with send_to_session; replies are never automatic. Keep exchanges short and goal-directed.",
			"If delivery fails (channel closed, expired, or budget exhausted), report this to the user instead of retrying in a loop.",
		],
		parameters: SEND_PARAMETERS,
		async execute(_toolCallId, params, signal) {
			const result = await service.send(params.peer, params.message, signal);
			if (!result.ok) {
				return {
					content: [{ type: "text", text: `Not delivered: ${result.error}` }],
					details: { peer: params.peer, ok: false, error: result.error },
				};
			}
			return {
				content: [
					{
						type: "text",
						text:
							`Delivered to ${result.peerName}. ` +
							"The peer will see it after its current turn and may reply via its own send_to_session tool. " +
							`Peer's remaining budget for you: ${result.budgetRemaining}.`,
					},
				],
				details: { peer: params.peer, ok: true, budgetRemaining: result.budgetRemaining },
			};
		},
	};
	return [sendToSession as ToolDefinition];
}
