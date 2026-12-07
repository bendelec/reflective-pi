import assert from "node:assert";
import { describe, it } from "node:test";
import { BoundedTerminalWriter } from "../src/terminal-writer.ts";

const MAX_RENDER_WRITE_CHARS = 1024 * 1024;

describe("BoundedTerminalWriter", () => {
	it("splits oversized values at chunk boundaries without changing the output", () => {
		const writes: string[] = [];
		const writer = new BoundedTerminalWriter((data) => writes.push(data));
		const large = "x".repeat(MAX_RENDER_WRITE_CHARS + 500);
		writer.append("\x1b[?2026h");
		writer.append(large);
		writer.append("\x1b[?2026l");
		writer.flush();

		assert.ok(writes.length >= 2);
		assert.ok(writes.every((write) => write.length <= MAX_RENDER_WRITE_CHARS));
		assert.strictEqual(writes.join(""), `\x1b[?2026h${large}\x1b[?2026l`);
		assert.strictEqual(writer.length, large.length + 16);
	});

	it("never splits a surrogate pair across writes", () => {
		const writes: string[] = [];
		const writer = new BoundedTerminalWriter((data) => writes.push(data));
		// Fill the buffer so the next append straddles the chunk boundary with an emoji.
		writer.append("x".repeat(MAX_RENDER_WRITE_CHARS - 1));
		writer.append("\u{1F600}tail");
		writer.flush();

		assert.ok(writes.every((write) => write.length <= MAX_RENDER_WRITE_CHARS));
		const joined = writes.join("");
		assert.ok(joined.includes("\u{1F600}tail"));
		for (const write of writes) {
			assert.ok(!/[\uD800-\uDBFF]$/.test(write), "no write ends with a lone high surrogate");
			assert.ok(!/^[\uDC00-\uDFFF]/.test(write), "no write starts with a lone low surrogate");
		}
	});

	it("flushes only once and tracks written characters", () => {
		const writes: string[] = [];
		const writer = new BoundedTerminalWriter((data) => writes.push(data));
		writer.append("abc");
		writer.flush();
		writer.flush();
		assert.deepStrictEqual(writes, ["abc"]);
		assert.strictEqual(writer.length, 3);
	});
});
