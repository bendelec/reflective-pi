import { getHeapStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { applyImmutable, type Op, track } from "../src/delta/index.ts";
import { diffRevisions } from "../src/state/diff.ts";

// #9265: an append op's text was a V8 sliced string of the whole new string, so every op kept a full copy of the
// string it was cut from alive: a delta chain or a replica built from N appends to a growing text held N copies.

const gc = (() => {
	setFlagsFromString("--expose-gc");
	return runInNewContext("gc") as () => void;
})();

/** Heap bytes `build` leaves reachable through its result, and the result. */
function retained<T>(build: () => T): { bytes: number; kept: T } {
	gc();
	const before = getHeapStatistics().used_heap_size;
	const kept = build();
	gc();
	return { bytes: getHeapStatistics().used_heap_size - before, kept };
}

const BASE = "x".repeat(100_000);
const COMMITS = 300;
const piece = (index: number) => `line ${index} of a long streamed text\n`;

describe("append op text", () => {
	it("tracker append ops do not retain the string they were cut from", () => {
		const { bytes } = retained(() => {
			const tracker = track({ text: BASE });
			// The fork tracker's first flush is a complete base batch; consume it before measuring appends.
			tracker.flush();
			const ops: Op[] = [];
			for (let index = 0; index < COMMITS; index++) {
				// A rope, as a streaming writer builds it.
				tracker.state.text = tracker.state.text + piece(index);
				ops.push(...tracker.flush());
			}
			expect(ops.every((op) => op[0] === "a")).toBe(true);
			return { ops, value: tracker.state };
		});
		// One copy of the text plus the op texts: well under a megabyte. Sliced op texts held one copy per op (30 MB).
		expect(bytes).toBeLessThan(2_000_000);
	});

	it("diffRevisions append ops do not retain the string they were cut from", () => {
		const { bytes } = retained(() => {
			const ops: Op[] = [];
			let text = BASE;
			for (let index = 0; index < COMMITS; index++) {
				const next = text + piece(index);
				ops.push(...diffRevisions({ text }, { text: next }));
				text = next;
			}
			expect(ops.every((op) => op[0] === "a")).toBe(true);
			return { ops, text };
		});
		expect(bytes).toBeLessThan(2_000_000);
	});

	it("a replica that applies a long stream of appends retains the text once, not once per commit", () => {
		const { bytes, kept } = retained(() => {
			const tracker = track({ text: BASE });
			tracker.flush();
			// Like a watch or a remote replica: a value kept current by applying ops.
			let replica: { text: string } = { text: BASE };
			for (let index = 0; index < COMMITS; index++) {
				tracker.state.text = tracker.state.text + piece(index);
				const ops = tracker.flush();
				replica = applyImmutable(replica, ops);
			}
			// Comparing here would flatten the replica's text and drop what it retains; compare after measuring.
			return { replica, tracker };
		});
		expect(bytes).toBeLessThan(2_000_000);
		expect(kept.replica).toEqual(kept.tracker.state);
	});
});
