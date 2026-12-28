import { type TUI, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "../../../core/keybindings.ts";
import type { SubagentActivitySource } from "../../../core/subagent-activity.ts";
import type { SubagentViewInfo } from "../../../core/subagents.ts";
import type { Theme } from "../theme/theme.ts";

const REFRESH_DELAY_MS = 50;
const ELAPSED_REFRESH_MS = 1000;

function sanitize(text: string): string {
	return text
		.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g, "")
		.replace(/\x1b[P_^][\s\S]*?\x1b\\/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\t/g, "  ")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function keysHint(keybindings: KeybindingsManager, binding: Parameters<KeybindingsManager["getKeys"]>[0]): string {
	return keybindings
		.getKeys(binding)
		.map((key) =>
			key
				.replace(/pageUp/gi, "PgUp")
				.replace(/pageDown/gi, "PgDn")
				.replace(/escape/gi, "Esc"),
		)
		.join("/");
}

function elapsed(startedAt: number, now: number): string {
	const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
	if (seconds < 60) return `${seconds}s`;
	return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** Read-only live view of one subagent activity stream. Disposing this view never stops the job. */
export class SubagentViewer {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly done: () => void;
	private readonly source: SubagentActivitySource;
	private readonly info: SubagentViewInfo;
	private unsubscribe: (() => void) | undefined;
	private refreshTimer: ReturnType<typeof setTimeout> | undefined;
	private elapsedTimer: ReturnType<typeof setInterval> | undefined;
	private disposed = false;
	private following = true;
	private scrollOffset = 0;
	private cachedWidth = -1;
	private cachedHeader: string[] = [];
	private itemCache = new Map<number, { kind: string; text: string; width: number; lines: string[] }>();
	private cachedBody: string[] = [];
	private renderedItems: { id: number; kind: string; text: string; lines: string[] }[] = [];
	private cachedRevision = -1;

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		done: () => void,
		source: SubagentActivitySource,
		info: SubagentViewInfo,
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.done = done;
		this.source = source;
		this.info = info;
		this.unsubscribe = source.subscribe(() => this.onSourceUpdate());
		if (source.closed) this.finish();
		else
			this.elapsedTimer = setInterval(() => {
				this.cachedHeader = [];
				this.requestRender();
			}, ELAPSED_REFRESH_MS);
	}

	render(width: number): string[] {
		if (this.disposed) return [];
		const safeWidth = Math.max(1, Math.floor(width));
		const maxRows = Math.max(1, Math.floor(this.tui.terminal.rows));
		if (this.cachedWidth !== safeWidth) {
			this.cachedWidth = safeWidth;
			this.itemCache.clear();
			this.renderedItems = [];
			this.cachedBody = [];
			this.cachedRevision = -1;
			this.cachedHeader = [];
		}
		if (this.cachedHeader.length === 0) this.cachedHeader = this.renderHeader(safeWidth);
		if (this.cachedRevision !== this.source.revision) this.rebuildBody(safeWidth);

		const headerCount = Math.min(this.cachedHeader.length, Math.max(1, maxRows - 1));
		const header = this.cachedHeader.slice(0, headerCount);
		const viewportRows = Math.max(0, maxRows - header.length);
		const maxOffset = Math.max(0, this.cachedBody.length - viewportRows);
		this.scrollOffset = Math.min(this.scrollOffset, maxOffset);
		const end = this.following ? this.cachedBody.length : Math.max(0, this.cachedBody.length - this.scrollOffset);
		const start = Math.max(0, end - viewportRows);
		const body = this.cachedBody.slice(start, end);
		const lines = [...header, ...body];
		// Cover the whole overlay so parent text is never mistaken for child activity.
		while (lines.length < maxRows) lines.push(" ".repeat(safeWidth));
		return lines
			.slice(0, maxRows)
			.map((line) => (visibleWidth(line) > safeWidth ? truncateToWidth(line, safeWidth) : line));
	}

	handleInput(data: string): void {
		if (this.disposed) return;
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.finish();
			return;
		}
		if (this.keybindings.matches(data, "tui.altScreen.top")) {
			this.scrollOffset = Math.max(0, this.cachedBody.length);
			this.following = false;
		} else if (this.keybindings.matches(data, "tui.altScreen.bottom")) {
			this.following = true;
			this.scrollOffset = 0;
		} else if (this.keybindings.matches(data, "tui.select.up")) {
			this.scrollBy(1);
		} else if (this.keybindings.matches(data, "tui.select.down")) {
			this.scrollBy(-1);
		} else if (this.keybindings.matches(data, "tui.select.pageUp")) {
			this.scrollBy(Math.max(1, this.visibleBodyRows()));
		} else if (this.keybindings.matches(data, "tui.select.pageDown")) {
			this.scrollBy(-Math.max(1, this.visibleBodyRows()));
		} else {
			return;
		}
		this.requestRender();
	}

	invalidate(): void {
		this.cachedWidth = -1;
		this.cachedRevision = -1;
		this.cachedHeader = [];
		this.cachedBody = [];
		this.renderedItems = [];
		this.itemCache.clear();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		if (this.refreshTimer) clearTimeout(this.refreshTimer);
		this.refreshTimer = undefined;
		if (this.elapsedTimer) clearInterval(this.elapsedTimer);
		this.elapsedTimer = undefined;
		this.itemCache.clear();
		this.cachedBody = [];
		this.renderedItems = [];
		this.cachedHeader = [];
		this.cachedRevision = -1;
		this.cachedWidth = -1;
	}

	private finish(): void {
		if (this.disposed) return;
		this.dispose();
		this.done();
	}

	private onSourceUpdate(): void {
		if (this.disposed) return;
		if (this.source.closed) {
			this.finish();
			return;
		}
		this.cachedRevision = -1;
		this.cachedHeader = [];
		if (this.refreshTimer) return;
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			this.requestRender();
		}, REFRESH_DELAY_MS);
	}

	private requestRender(): void {
		if (!this.disposed) this.tui.requestRender();
	}

	private scrollBy(amount: number): void {
		if (amount > 0) {
			this.following = false;
			this.scrollOffset = Math.min(this.cachedBody.length, this.scrollOffset + amount);
			return;
		}
		this.scrollOffset = Math.max(0, this.scrollOffset + amount);
		if (this.scrollOffset === 0) this.following = true;
	}

	private visibleBodyRows(): number {
		return Math.max(
			1,
			this.tui.terminal.rows - Math.min(this.cachedHeader.length, Math.max(1, this.tui.terminal.rows - 1)),
		);
	}

	private renderHeader(width: number): string[] {
		const lastActivity = this.source.lastActivityAt;
		const activityText = lastActivity === undefined ? "none" : `${elapsed(lastActivity, Date.now())} ago`;
		const details = `${this.info.id}  ${this.info.model}  ${this.info.state}  elapsed ${elapsed(this.info.startedAt, Date.now())}  last activity ${activityText}`;
		const prompt = sanitize(this.info.prompt).replace(/\s+/g, " ").trim();
		const lines = [
			this.theme.fg("accent", this.theme.bold(`Subagent ${this.info.id}`)),
			this.theme.fg("text", details),
			this.theme.fg("muted", `Prompt: ${prompt}`),
			this.theme.fg("dim", this.hints()),
		];
		return lines.map((line) => truncateToWidth(line, width));
	}

	private hints(): string {
		const hints = [
			[keysHint(this.keybindings, "tui.select.up"), "up"],
			[keysHint(this.keybindings, "tui.select.down"), "down"],
			[keysHint(this.keybindings, "tui.select.pageUp"), "page up"],
			[keysHint(this.keybindings, "tui.select.pageDown"), "page down"],
			[keysHint(this.keybindings, "tui.altScreen.top"), "top"],
			[keysHint(this.keybindings, "tui.altScreen.bottom"), "bottom"],
			[keysHint(this.keybindings, "tui.select.cancel"), "detach"],
		];
		return hints
			.filter(([key]) => key)
			.map(([key, label]) => `${key} ${label}`)
			.join(" · ");
	}

	private rebuildBody(width: number): void {
		const items = this.source.items;
		const oldBodyLength = this.cachedBody.length;
		const oldEnd = Math.max(0, oldBodyLength - this.scrollOffset);
		let anchorId: number | undefined;
		let anchorLine = 0;
		if (!this.following && oldEnd > 0) {
			let line = 0;
			for (const rendered of this.renderedItems) {
				if (oldEnd <= line + rendered.lines.length) {
					anchorId = rendered.id;
					anchorLine = oldEnd - line - 1;
					break;
				}
				line += rendered.lines.length;
			}
		}

		let commonPrefix = 0;
		while (commonPrefix < items.length && commonPrefix < this.renderedItems.length) {
			const item = items[commonPrefix];
			const rendered = this.renderedItems[commonPrefix];
			if (
				!item ||
				!rendered ||
				item.id !== rendered.id ||
				item.kind !== rendered.kind ||
				item.text !== rendered.text
			)
				break;
			commonPrefix++;
		}

		const prefixLineCount = this.renderedItems
			.slice(0, commonPrefix)
			.reduce((count, item) => count + item.lines.length, 0);
		this.cachedBody.splice(prefixLineCount);
		this.renderedItems.splice(commonPrefix);
		for (let index = commonPrefix; index < items.length; index++) {
			const item = items[index];
			if (!item) continue;
			let cached = this.itemCache.get(item.id);
			if (!cached || cached.kind !== item.kind || cached.text !== item.text || cached.width !== width) {
				const content = `${item.kind}: ${sanitize(item.text)}`;
				cached = {
					kind: item.kind,
					text: item.text,
					width,
					lines: wrapTextWithAnsi(content, width).map((line) => this.styleItem(item.kind, line)),
				};
				this.itemCache.set(item.id, cached);
			}
			this.renderedItems.push({ id: item.id, kind: item.kind, text: item.text, lines: cached.lines });
			this.cachedBody.push(...cached.lines);
		}
		const currentIds = new Set(items.map((item) => item.id));
		for (const id of this.itemCache.keys()) if (!currentIds.has(id)) this.itemCache.delete(id);
		if (this.cachedBody.length === 0) this.cachedBody.push(this.theme.fg("dim", "Waiting for activity…"));
		this.cachedRevision = this.source.revision;
		if (this.following) this.scrollOffset = 0;
		else if (anchorId !== undefined) {
			let line = 0;
			const anchor = this.renderedItems.find((item) => item.id === anchorId);
			if (anchor) {
				for (const item of this.renderedItems) {
					if (item.id === anchorId) {
						this.scrollOffset = Math.max(
							0,
							this.cachedBody.length - line - Math.min(anchorLine + 1, item.lines.length),
						);
						break;
					}
					line += item.lines.length;
				}
			}
		}
	}

	private styleItem(kind: string, text: string): string {
		switch (kind) {
			case "thinking":
				return this.theme.fg("dim", text);
			case "tool":
				return this.theme.fg("toolOutput", text);
			case "status":
				return this.theme.fg("accent", text);
			case "diagnostic":
				return this.theme.fg("warning", text);
			default:
				return this.theme.fg("text", text);
		}
	}
}
