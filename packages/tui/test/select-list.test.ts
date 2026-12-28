import assert from "node:assert";
import { describe, it } from "node:test";
import { SelectList } from "../src/components/select-list.ts";
import type { TuiMouseEvent, TuiMouseEventType } from "../src/tui.ts";
import { visibleWidth } from "../src/utils.ts";

function mouse(type: TuiMouseEventType, x: number, y: number, width = 80): TuiMouseEvent {
	return {
		type,
		button: "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width,
		height: 10,
		shift: false,
		alt: false,
		ctrl: false,
		...(type === "click" ? { clickCount: 1 } : {}),
	};
}

const testTheme = {
	selectedPrefix: (text: string) => text,
	selectedText: (text: string) => text,
	description: (text: string) => text,
	scrollInfo: (text: string) => text,
	noMatch: (text: string) => text,
};

const visibleIndexOf = (line: string, text: string): number => {
	const index = line.indexOf(text);
	assert.notEqual(index, -1);
	return visibleWidth(line.slice(0, index));
};

describe("SelectList", () => {
	it("normalizes multiline descriptions to single line", () => {
		const items = [
			{
				value: "test",
				label: "test",
				description: "Line one\nLine two\nLine three",
			},
		];

		const list = new SelectList(items, 5, testTheme);
		const rendered = list.render(100);

		assert.ok(rendered.length > 0);
		assert.ok(!rendered[0].includes("\n"));
		assert.ok(rendered[0].includes("Line one Line two Line three"));
	});

	it("keeps descriptions aligned when the primary text is truncated", () => {
		const items = [
			{ value: "short", label: "short", description: "short description" },
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "long description",
			},
		];

		const list = new SelectList(items, 5, testTheme);
		const rendered = list.render(80);

		assert.equal(visibleIndexOf(rendered[0], "short description"), visibleIndexOf(rendered[1], "long description"));
	});

	it("uses the configured minimum primary column width", () => {
		const items = [
			{ value: "a", label: "a", description: "first" },
			{ value: "bb", label: "bb", description: "second" },
		];

		const list = new SelectList(items, 5, testTheme, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 20,
		});
		const rendered = list.render(80);

		assert.equal(rendered[0].indexOf("first"), 14);
		assert.equal(rendered[1].indexOf("second"), 14);
	});

	it("uses the configured maximum primary column width", () => {
		const items = [
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "first",
			},
			{ value: "short", label: "short", description: "second" },
		];

		const list = new SelectList(items, 5, testTheme, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 20,
		});
		const rendered = list.render(80);

		assert.equal(visibleIndexOf(rendered[0], "first"), 22);
		assert.equal(visibleIndexOf(rendered[1], "second"), 22);
	});

	it("allows overriding primary truncation while preserving description alignment", () => {
		const items = [
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "first",
			},
			{ value: "short", label: "short", description: "second" },
		];

		const list = new SelectList(items, 5, testTheme, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 12,
			truncatePrimary: ({ text, maxWidth }) => {
				if (text.length <= maxWidth) {
					return text;
				}

				return `${text.slice(0, Math.max(0, maxWidth - 1))}…`;
			},
		});
		const rendered = list.render(80);

		assert.ok(rendered[0].includes("…"));
		assert.equal(visibleIndexOf(rendered[0], "first"), visibleIndexOf(rendered[1], "second"));
	});

	it("renders row action buttons and fires onAction via the action key", () => {
		const items = [
			{ value: "a", label: "a", actions: [{ id: "edit", label: "Edit" }] },
			{ value: "b", label: "b" },
		];
		const list = new SelectList(items, 5, testTheme);
		const actions: Array<[string, string]> = [];
		list.onAction = (item, actionId) => actions.push([item.value, actionId]);

		const rendered = list.render(80);
		assert.ok(rendered[0].includes("[ Edit ]"));
		assert.ok(!rendered[1].includes("[ Edit ]"));

		list.handleInput("\x1b[C"); // right arrow: action on the selected row
		assert.deepEqual(actions, [["a", "edit"]]);

		// Row without actions: the action key does nothing.
		list.handleInput("\x1b[B");
		list.handleInput("\x1b[C");
		assert.deepEqual(actions, [["a", "edit"]]);
	});

	it("fires onAction on button click and onSelect on plain row click", () => {
		const items = [
			{ value: "a", label: "a", actions: [{ id: "edit", label: "Edit" }] },
			{ value: "b", label: "b", actions: [{ id: "edit", label: "Edit" }] },
		];
		const list = new SelectList(items, 5, testTheme);
		const actions: Array<[string, string]> = [];
		const selected: string[] = [];
		list.onAction = (item, actionId) => actions.push([item.value, actionId]);
		list.onSelect = (item) => selected.push(item.value);

		const rendered = list.render(80);
		const buttonX = visibleIndexOf(rendered[1], "[ Edit ]");
		list.handleMouse(mouse("press", buttonX + 1, 1));
		list.handleMouse(mouse("click", buttonX + 1, 1));
		assert.deepEqual(actions, [["b", "edit"]]);
		assert.deepEqual(selected, []);

		// Click on the label area selects instead.
		list.handleMouse(mouse("press", 3, 0));
		list.handleMouse(mouse("click", 3, 0));
		assert.deepEqual(selected, ["a"]);
		assert.deepEqual(actions, [["b", "edit"]]);
	});
});
