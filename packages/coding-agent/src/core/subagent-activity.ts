/**
 * Bounded live activity tracking for one subagent child process.
 *
 * Parses the child's JSON-mode stdout incrementally into a capped history of
 * activity items (assistant text, thinking, tool calls, statuses, diagnostics)
 * that a read-only viewer can subscribe to. Closing a viewer never owns the
 * job; only the service closes the activity.
 */

export type SubagentActivityKind = "thinking" | "text" | "tool" | "status" | "diagnostic";

export interface SubagentActivityItem {
	readonly id: number;
	readonly kind: SubagentActivityKind;
	readonly text: string;
}

/** Read-only live data supplied to the viewer; closing a view never owns the job. */
export interface SubagentActivitySource {
	readonly items: readonly SubagentActivityItem[];
	readonly revision: number;
	readonly lastActivityAt: number | undefined;
	readonly sessionId: string | undefined;
	readonly closed: boolean;
	subscribe(listener: () => void): () => void;
}

const MAX_ITEMS = 512;
const MAX_HISTORY_CHARS = 256 * 1024;
const MAX_ITEM_CHARS = 32 * 1024;
const MAX_RECORD_BYTES = 16 * 1024 * 1024;

type RecordValue = Record<string, unknown>;
type ActiveBlock = { kind: "text" | "thinking"; itemId: number; text: string };

function isRecord(value: unknown): value is RecordValue {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(value: unknown, key: string): string | undefined {
	return isRecord(value) && typeof value[key] === "string" ? value[key] : undefined;
}

function contentText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is RecordValue => isRecord(block) && block.type === "text" && typeof block.text === "string",
		)
		.map((block) => block.text as string)
		.join("\n");
}

function brief(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		return value
			.filter((part): part is RecordValue => isRecord(part) && part.type === "text" && typeof part.text === "string")
			.map((part) => part.text as string)
			.join(" ");
	}
	return "";
}

/** Incremental, bounded reader for one subagent's JSON-mode stdout. */
export class SubagentActivity implements SubagentActivitySource {
	private history: SubagentActivityItem[] = [];
	private historyChars = 0;
	private nextId = 1;
	private currentRevision = 0;
	private decoder = new TextDecoder("utf-8", { fatal: true });
	private pending = "";
	private pendingBytes = 0;
	private discardingOversizedRecord = false;
	private listeners = new Set<() => void>();
	private activeBlocks = new Map<number, ActiveBlock>();
	private toolItems = new Map<string, number>();
	private activityTime: number | undefined;
	private currentSessionId: string | undefined;
	private ended = false;
	private isClosed = false;
	private output = "";
	private providerError: string | undefined;
	private protocolError: string | undefined;

	get items(): readonly SubagentActivityItem[] {
		return this.history;
	}
	get revision(): number {
		return this.currentRevision;
	}
	get lastActivityAt(): number | undefined {
		return this.activityTime;
	}
	get sessionId(): string | undefined {
		return this.currentSessionId;
	}
	get closed(): boolean {
		return this.isClosed;
	}
	get finalText(): string {
		return this.output;
	}
	get errorText(): string | undefined {
		if (this.protocolError && this.providerError) return `${this.providerError}; ${this.protocolError}`;
		return this.protocolError ?? this.providerError;
	}

	subscribe(listener: () => void): () => void {
		if (this.isClosed) return () => {};
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	pushChunk(chunk: Uint8Array): void {
		if (this.ended || this.isClosed) return;
		let decoded: string;
		try {
			decoded = this.decoder.decode(chunk, { stream: true });
		} catch {
			this.decoder = new TextDecoder("utf-8", { fatal: true });
			this.pending = "";
			this.pendingBytes = 0;
			this.protocolDiagnostic("Invalid UTF-8 in JSONL stream");
			return;
		}
		this.consume(decoded);
	}

	end(): void {
		if (this.ended || this.isClosed) return;
		this.ended = true;
		try {
			this.consume(this.decoder.decode());
		} catch {
			this.protocolDiagnostic("Incomplete or invalid UTF-8 at end of stream");
			this.pending = "";
			this.pendingBytes = 0;
		}
		if (this.pending.length > 0) {
			this.protocolDiagnostic("Incomplete JSONL record at end of stream");
			this.pending = "";
			this.pendingBytes = 0;
		}
	}

	addStatus(text: string): void {
		this.add("status", text, false);
	}
	addDiagnostic(text: string): void {
		this.add("diagnostic", text, true);
	}

	close(): void {
		if (this.isClosed) return;
		this.isClosed = true;
		this.currentRevision++;
		for (const listener of this.listeners) {
			try {
				listener();
			} catch {
				/* Isolate viewers from lifecycle notifications. */
			}
		}
		this.listeners.clear();
	}

	private consume(text: string): void {
		while (text.length > 0) {
			if (this.discardingOversizedRecord) {
				const newline = text.indexOf("\n");
				if (newline < 0) return;
				this.discardingOversizedRecord = false;
				text = text.slice(newline + 1);
				continue;
			}
			const newline = text.indexOf("\n");
			const segment = newline < 0 ? text : text.slice(0, newline + 1);
			this.pending += segment;
			this.pendingBytes += new TextEncoder().encode(segment).byteLength;
			if (newline < 0) {
				if (this.pendingBytes > MAX_RECORD_BYTES) this.discardOversizedRecord();
				return;
			}
			text = text.slice(newline + 1);
			const line = this.pending.slice(0, -1).replace(/\\r$/, "");
			const lineBytes = this.pendingBytes - 1;
			this.pending = "";
			this.pendingBytes = 0;
			if (lineBytes > MAX_RECORD_BYTES) {
				this.protocolDiagnostic("JSONL record exceeded 16 MiB and was discarded");
				continue;
			}
			if (line.length === 0) {
				this.protocolDiagnostic("Empty JSONL record");
				continue;
			}
			try {
				const value: unknown = JSON.parse(line);
				if (!isRecord(value)) throw new Error("record is not an object");
				this.process(value);
			} catch (error: unknown) {
				this.protocolDiagnostic(
					`Malformed JSONL record: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	}

	private discardOversizedRecord(): void {
		this.pending = "";
		this.pendingBytes = 0;
		this.discardingOversizedRecord = true;
		this.protocolDiagnostic("JSONL record exceeded 16 MiB and was discarded");
	}

	private protocolDiagnostic(text: string): void {
		this.protocolError ??= text;
		this.addDiagnostic(text);
	}

	private process(event: RecordValue): void {
		const type = event.type;
		if (type === "session") {
			if (typeof event.id === "string") this.currentSessionId = event.id;
			this.changed(true);
			return;
		}
		this.activityTime = Date.now();
		switch (type) {
			case "message_start":
				this.activeBlocks.clear();
				break;
			case "message_update":
				this.messageUpdate(event.assistantMessageEvent);
				break;
			case "message_end":
				this.messageEnd(event.message);
				break;
			case "tool_execution_start":
			case "tool_execution_update":
			case "tool_execution_end":
				this.toolExecution(event, type);
				break;
			case "auto_retry_start":
				this.add(
					"status",
					`Retry ${String(event.attempt ?? "")}/${String(event.maxAttempts ?? "")}: ${String(event.errorMessage ?? "")}`.trim(),
					false,
				);
				break;
			case "auto_retry_end":
				if (event.success === false && typeof event.finalError === "string") this.providerError = event.finalError;
				this.add("status", event.success === false ? "Retry failed" : "Retry succeeded", false);
				break;
			case "compaction_start":
				this.add("status", `Compaction started (${String(event.reason ?? "unknown")})`, false);
				break;
			case "compaction_end":
				this.add(
					"status",
					event.aborted === true
						? "Compaction aborted"
						: event.errorMessage
							? `Compaction failed: ${String(event.errorMessage)}`
							: "Compaction completed",
					false,
				);
				break;
			case "summarization_retry_scheduled":
			case "summarization_retry_attempt_start":
			case "summarization_retry_finished":
				this.add("status", this.statusSummary(type, event), false);
				break;
			case "agent_settled":
				this.add("status", "Agent settled", false);
				break;
			default:
				break;
		}
	}

	private messageUpdate(raw: unknown): void {
		if (!isRecord(raw) || typeof raw.type !== "string") return;
		const index = typeof raw.contentIndex === "number" ? raw.contentIndex : 0;
		switch (raw.type) {
			case "text_start":
			case "thinking_start": {
				const kind = raw.type === "text_start" ? "text" : "thinking";
				const itemId = this.add(kind, kind === "text" ? "Assistant: " : "Thinking: ", true);
				if (this.activeBlocks.size < MAX_ITEMS) this.activeBlocks.set(index, { kind, itemId, text: "" });
				break;
			}
			case "text_delta":
			case "thinking_delta": {
				const kind = raw.type === "text_delta" ? "text" : "thinking";
				let block = this.activeBlocks.get(index);
				if (!block || block.kind !== kind) {
					const itemId = this.add(kind, kind === "text" ? "Assistant: " : "Thinking: ", true);
					block = { kind, itemId, text: "" };
					if (this.activeBlocks.size < MAX_ITEMS) this.activeBlocks.set(index, block);
				}
				if (typeof raw.delta === "string") {
					block.text = this.bounded(block.text + raw.delta);
					this.replace(block.itemId, `${kind === "text" ? "Assistant: " : "Thinking: "}${block.text}`);
				}
				break;
			}
			case "text_end":
			case "thinking_end": {
				const kind = raw.type === "text_end" ? "text" : "thinking";
				const block = this.activeBlocks.get(index);
				if (block && block.kind === kind && typeof raw.content === "string") {
					block.text = this.bounded(raw.content);
					this.replace(block.itemId, `${kind === "text" ? "Assistant: " : "Thinking: "}${block.text}`);
				}
				break;
			}
			case "toolcall_start":
				this.add("tool", `Tool call: ${String(raw.toolName ?? "unknown")}`, true);
				break;
			case "toolcall_end": {
				const call = isRecord(raw.toolCall) ? raw.toolCall : undefined;
				if (call) this.add("tool", `Tool call complete: ${String(call.name ?? "unknown")}`, true);
				break;
			}
			default:
				break;
		}
	}

	private messageEnd(raw: unknown): void {
		const role = stringField(raw, "role");
		if (role !== "assistant") {
			this.output = "";
			this.providerError = undefined;
			this.activeBlocks.clear();
			this.changed(true);
			return;
		}
		const message = isRecord(raw) ? raw : undefined;
		const content = message && Array.isArray(message.content) ? message.content : [];
		content.forEach((block, index) => {
			if (
				!isRecord(block) ||
				(block.type !== "text" && block.type !== "thinking") ||
				typeof block[block.type === "text" ? "text" : "thinking"] !== "string"
			)
				return;
			const active = this.activeBlocks.get(index);
			const kind = block.type;
			if (active?.kind === kind) {
				active.text = this.bounded(block[kind] as string);
				this.replace(active.itemId, `${kind === "text" ? "Assistant: " : "Thinking: "}${active.text}`);
			} else {
				this.add(
					kind,
					`${kind === "text" ? "Assistant: " : "Thinking: "}${this.bounded(block[kind] as string)}`,
					true,
				);
			}
		});
		const reason = stringField(raw, "stopReason");
		if (reason === "error" || reason === "aborted") {
			this.output = "";
			this.providerError = stringField(raw, "errorMessage") ?? `Request ${reason}`;
		} else {
			this.output = contentText(message?.content).trim();
			this.providerError = undefined;
		}
		this.activeBlocks.clear();
		this.changed(true);
	}

	private toolExecution(event: RecordValue, type: string): void {
		const name = typeof event.toolName === "string" ? event.toolName : "tool";
		const id = typeof event.toolCallId === "string" ? event.toolCallId : `${name}:${this.nextId}`;
		const prefix = `${name}: `;
		let text: string;
		if (type === "tool_execution_start") text = `Running ${name}${this.compactArgs(event.args)}`;
		else if (type === "tool_execution_update")
			text = `${prefix}${brief(isRecord(event.partialResult) ? event.partialResult.content : undefined) || "Working…"}`;
		else
			text = `${event.isError === true ? "Failed" : "Finished"} ${name}${brief(isRecord(event.result) ? event.result.content : undefined) ? `: ${brief(isRecord(event.result) ? event.result.content : undefined)}` : ""}`;
		const existing = this.toolItems.get(id);
		if (existing !== undefined && this.history.some((item) => item.id === existing)) this.replace(existing, text);
		else {
			if (this.toolItems.size >= MAX_ITEMS) {
				const oldest = this.toolItems.keys().next().value;
				if (oldest !== undefined) this.toolItems.delete(oldest);
			}
			this.toolItems.set(id, this.add("tool", text, true));
		}
	}

	private compactArgs(value: unknown): string {
		if (!isRecord(value)) return "";
		for (const key of ["path", "filePath", "command"]) {
			const candidate = value[key];
			if (typeof candidate === "string" && candidate.length > 0) return ` (${this.bounded(candidate)})`;
		}
		const safe: Record<string, unknown> = {};
		for (const [key, candidate] of Object.entries(value)) {
			if (/image|base64|data/i.test(key)) continue;
			if (typeof candidate === "string") safe[key] = candidate.slice(0, 160);
			else if (typeof candidate === "number" || typeof candidate === "boolean") safe[key] = candidate;
		}
		const json = JSON.stringify(safe);
		return json === "{}" ? "" : ` (${this.bounded(json)})`;
	}

	private statusSummary(type: string, event: RecordValue): string {
		if (type === "summarization_retry_scheduled")
			return `Summary retry scheduled: ${String(event.errorMessage ?? "")}`.trim();
		if (type === "summarization_retry_attempt_start")
			return `Summary retry started (${String(event.source ?? "unknown")})`;
		return "Summary retry finished";
	}

	private add(kind: SubagentActivityKind, rawText: string, event: boolean): number {
		const id = this.nextId++;
		const text = this.bounded(rawText);
		this.history.push({ id, kind, text });
		this.historyChars += text.length;
		while (this.history.length > MAX_ITEMS || this.historyChars > MAX_HISTORY_CHARS) {
			const removed = this.history.shift();
			if (removed) this.historyChars -= removed.text.length;
		}
		this.changed(event);
		return id;
	}

	private replace(id: number, rawText: string): void {
		const index = this.history.findIndex((item) => item.id === id);
		if (index < 0) return;
		const previous = this.history[index];
		const text = this.bounded(rawText);
		this.historyChars += text.length - previous.text.length;
		this.history[index] = { ...previous, text };
		while (this.history.length > MAX_ITEMS || this.historyChars > MAX_HISTORY_CHARS) {
			const removed = this.history.shift();
			if (removed) this.historyChars -= removed.text.length;
		}
		this.changed(true);
	}

	private bounded(text: string): string {
		return text.length > MAX_ITEM_CHARS ? `… [truncated] ${text.slice(-(MAX_ITEM_CHARS - 14))}` : text;
	}

	private changed(event: boolean): void {
		if (event) this.activityTime = Date.now();
		this.currentRevision++;
		for (const listener of this.listeners) {
			try {
				listener();
			} catch {
				/* Isolate viewers from stream processing. */
			}
		}
	}
}
