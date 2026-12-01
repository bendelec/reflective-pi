import { type Component, Container } from "../tui.ts";

/** A scroll document can supply rows without allocating a flat transcript on every frame. */
export interface ScrollContent {
	readonly length: number;
	readonly version?: object;
	at(index: number): string | undefined;
	slice(start?: number, end?: number): readonly string[];
}

interface Chunk {
	component: Component;
	row: number;
	lines: readonly string[];
}

/** Fenwick tree: prefix sums, height changes and row lookups without walking history. */
class Heights {
	private readonly sums = [0];

	prefix(count: number): number {
		let sum = 0;
		for (let i = count; i > 0; i -= i & -i) sum += this.sums[i]!;
		return sum;
	}

	append(height: number): void {
		const i = this.sums.length;
		this.sums.push(height + this.prefix(i - 1) - this.prefix(i - (i & -i)));
	}

	truncate(count: number): void {
		this.sums.length = count + 1;
	}

	update(index: number, delta: number): void {
		for (let i = index + 1; i < this.sums.length; i += i & -i) this.sums[i]! += delta;
	}

	/** First entry whose end is strictly after row. Zero-height entries are skipped. */
	find(row: number): { index: number; top: number } {
		let index = 0;
		let top = 0;
		for (let step = 2 ** Math.floor(Math.log2(this.sums.length)); step > 0; step >>>= 1) {
			const next = index + step;
			if (next < this.sums.length && top + this.sums[next]! <= row) {
				index = next;
				top += this.sums[next]!;
			}
		}
		return { index, top };
	}
}

interface Entry {
	component: Component;
	index: number;
	lines: readonly string[];
}

const equalLines = (left: readonly string[], right: readonly string[]): boolean =>
	left === right || (left.length === right.length && left.every((line, index) => line === right[index]));

/** The body of a WindowedDocument. Add each component once and mutate the list via its methods. */
export class WindowedList extends Container {
	private readonly live = new Set<Component>();
	private window?: {
		width: number;
		entries: Map<Component, Entry>;
		heights: Heights;
		ordered: Entry[];
		rebuildFrom: number;
		dirty: Set<Component>;
		version: object;
	};

	override addChild(component: Component, live = false): void {
		super.addChild(component);
		if (live) this.live.add(component);
	}

	/** Live entries can change without a notification (e.g. extension components). */
	setLive(component: Component, live: boolean): void {
		if (live) this.live.add(component);
		else this.live.delete(component);
		this.markDirty(component);
	}

	markDirty(component: Component): void {
		if (this.window?.entries.has(component)) this.window.dirty.add(component);
	}

	insertBefore(before: Component, component: Component, live = false): void {
		const index = this.children.indexOf(before);
		if (index < 0) {
			this.addChild(component, live);
			return;
		}
		this.children.splice(index, 0, component);
		if (live) this.live.add(component);
		this.reindexFrom(index);
	}

	override removeChild(component: Component): void {
		const index = this.children.indexOf(component);
		if (index < 0) return;
		this.children.splice(index, 1);
		this.live.delete(component);
		this.window?.entries.delete(component);
		this.window?.dirty.delete(component);
		this.reindexFrom(index);
	}

	private reindexFrom(index: number): void {
		if (this.window) this.window.rebuildFrom = Math.min(this.window.rebuildFrom, index);
	}

	override clear(): void {
		super.clear();
		this.live.clear();
		this.window = undefined;
	}

	override invalidate(): void {
		super.invalidate();
		this.window = undefined;
	}

	/** Measure new, dirty and live entries before scroll clamping/follow-end. */
	measure(width: number, render: (component: Component) => string[]) {
		if (this.window?.width !== width) {
			this.window = {
				width,
				entries: new Map(),
				ordered: [],
				heights: new Heights(),
				rebuildFrom: Infinity,
				dirty: new Set(),
				version: {},
			};
		}
		const { entries, ordered, heights, rebuildFrom, dirty } = this.window;
		// Defer structural edits until the next layout. Search and selection can still
		// access the previous frame's rows between a transcript mutation and redraw.
		if (rebuildFrom < ordered.length) {
			ordered.length = rebuildFrom;
			heights.truncate(rebuildFrom);
			this.window.version = {};
		}
		this.window.rebuildFrom = Infinity;
		for (const component of this.live) if (entries.has(component)) dirty.add(component);
		// Update the measured prefix. The suffix is indexed below, using these same entries.
		for (const component of dirty) {
			const entry = entries.get(component)!;
			const lines = render(component);
			if (!equalLines(entry.lines, lines)) {
				if (entry.index < ordered.length) heights.update(entry.index, lines.length - entry.lines.length);
				entry.lines = lines.slice();
				this.window.version = {};
			}
		}
		dirty.clear();
		if (ordered.length !== this.children.length) this.window.version = {};
		for (let index = ordered.length; index < this.children.length; index++) {
			const component = this.children[index]!;
			let entry = entries.get(component);
			if (!entry) {
				entry = { component, index, lines: render(component).slice() };
				entries.set(component, entry);
			} else {
				entry.index = index;
			}
			ordered.push(entry);
			heights.append(entry.lines.length);
		}
		const length = heights.prefix(ordered.length);
		return {
			length,
			version: this.window.version,
			*chunks(start: number, end: number): Iterable<Chunk> {
				for (let row = start; row < Math.min(end, length); ) {
					const { index, top } = heights.find(row);
					const { component, lines } = ordered[index]!;
					yield { component, row: top, lines };
					row = top + lines.length;
				}
			},
		};
	}
}

/** A flat, mouse-routable document; ScrollView opts into its row index in fullscreen layout. */
export class WindowedDocument extends Container {
	private readonly leading: readonly Component[];
	private readonly body: WindowedList;
	private leadingLines: readonly (readonly string[])[] = [];
	private bodyVersion: object | undefined;
	private version = {};

	constructor(leading: readonly Component[], body: WindowedList) {
		super();
		this.leading = leading;
		this.body = body;
		for (const component of leading) this.addChild(component);
		this.addChild(body);
	}

	measure(
		width: number,
		render: (component: Component) => string[],
	): ScrollContent & {
		chunks(start: number, end: number): Iterable<Chunk>;
	} {
		const prefix: Chunk[] = [];
		let prefixHeight = 0;
		for (const [index, component] of this.leading.entries()) {
			const rendered = render(component);
			const previous = this.leadingLines[index];
			const lines = previous && equalLines(previous, rendered) ? previous : rendered.slice();
			if (lines !== previous) this.version = {};
			prefix.push({ component, row: prefixHeight, lines });
			prefixHeight += lines.length;
		}
		this.leadingLines = prefix.map((chunk) => chunk.lines);
		const body = this.body.measure(width, render);
		if (body.version !== this.bodyVersion) {
			this.bodyVersion = body.version;
			this.version = {};
		}
		const length = prefixHeight + body.length;
		function* chunks(start: number, end: number): Generator<Chunk, void> {
			if (start >= end) return;
			for (const chunk of prefix) {
				if (chunk.lines.length > 0 && chunk.row < end && chunk.row + chunk.lines.length > start) yield chunk;
			}
			for (const chunk of body.chunks(Math.max(0, start - prefixHeight), end - prefixHeight)) {
				yield { ...chunk, row: chunk.row + prefixHeight };
			}
		}
		return {
			length,
			version: this.version,
			chunks,
			at(index) {
				if (index < 0) index += length;
				if (index < 0 || index >= length) return undefined;
				const chunk = chunks(index, index + 1).next().value;
				return chunk?.lines[index - chunk.row];
			},
			slice(start = 0, end = length) {
				if (start < 0) start = Math.max(0, length + start);
				if (end < 0) end = Math.max(0, length + end);
				const lines: string[] = [];
				for (const chunk of chunks(start, end)) {
					for (let row = Math.max(start, chunk.row); row < Math.min(end, chunk.row + chunk.lines.length); row++) {
						lines.push(chunk.lines[row - chunk.row]!);
					}
				}
				return lines;
			},
		};
	}
}
