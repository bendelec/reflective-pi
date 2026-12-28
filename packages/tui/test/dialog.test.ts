import assert from "node:assert";
import { describe, it } from "node:test";
import {
	Dialog,
	type DialogFieldValue,
	type DialogTheme,
	SelectField,
	TextField,
	ToggleField,
} from "../src/components/dialog.ts";
import type { TuiMouseEvent, TuiMouseEventType } from "../src/tui.ts";
import { stripTerminalSequences, visibleWidth } from "../src/utils.ts";

function mouse(type: TuiMouseEventType, x: number, y: number, width = 40, height = 10): TuiMouseEvent {
	return {
		type,
		button: "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width,
		height,
		shift: false,
		alt: false,
		ctrl: false,
		...(type === "click" ? { clickCount: 1 } : {}),
	};
}

const theme: DialogTheme = {
	border: (text) => text,
	title: (text) => text,
	label: (text) => text,
	focusedLabel: (text) => `*${text}`,
	value: (text) => text,
	placeholder: (text) => text,
	error: (text) => text,
	button: (text) => text,
	buttonFocused: (text) => `>${text}`,
	scrollInfo: (text) => text,
	selectList: {
		selectedPrefix: (text) => text,
		selectedText: (text) => text,
		description: (text) => text,
		scrollInfo: (text) => text,
		noMatch: (text) => text,
	},
};

const ENTER = "\r";
const ESCAPE = "\x1b";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";

describe("Dialog", () => {
	it("renders a frame with consistent width", () => {
		const dialog = new Dialog({
			title: "Edit profile",
			fields: [
				{ id: "name", field: new TextField("Name", theme, { value: "qwen_temp" }) },
				{ id: "enabled", field: new ToggleField("Enabled", theme, { value: true }) },
			],
			theme,
		});
		dialog.focused = true;
		const lines = dialog.render(40);
		for (const line of lines) {
			assert.strictEqual(visibleWidth(line), 40, `bad width: ${JSON.stringify(line)}`);
		}
		assert.ok(lines[0]!.includes("Edit profile"));
		assert.ok(lines.some((line) => stripTerminalSequences(line).includes("qwen_temp")));
		assert.ok(lines.some((line) => line.includes("Enabled: [x]")));
		assert.ok(lines.some((line) => line.includes("[ OK ]")));
		assert.ok(lines.some((line) => line.includes("[ Cancel ]")));
	});

	it("cycles focus with tab and shift+tab across fields and buttons", () => {
		const name = new TextField("Name", theme);
		const enabled = new ToggleField("Enabled", theme);
		const dialog = new Dialog({
			title: "T",
			fields: [
				{ id: "name", field: name },
				{ id: "enabled", field: enabled },
			],
			theme,
		});
		dialog.focused = true;
		dialog.render(40);
		assert.strictEqual(name.focused, true);
		dialog.handleInput(TAB);
		assert.strictEqual(name.focused, false);
		assert.strictEqual(enabled.focused, true);
		dialog.handleInput(TAB);
		assert.strictEqual(dialog.getFocusIndex(), dialog.okButtonIndex);
		dialog.handleInput(TAB);
		assert.strictEqual(dialog.getFocusIndex(), dialog.okButtonIndex + 1);
		dialog.handleInput(TAB);
		assert.strictEqual(dialog.getFocusIndex(), 0);
		dialog.handleInput(SHIFT_TAB);
		assert.strictEqual(dialog.getFocusIndex(), dialog.okButtonIndex + 1);
	});

	it("submits values on enter in a text field", () => {
		let submitted: Record<string, DialogFieldValue> | undefined;
		const dialog = new Dialog({
			title: "T",
			fields: [
				{ id: "name", field: new TextField("Name", theme, { value: "abc" }) },
				{ id: "enabled", field: new ToggleField("Enabled", theme, { value: true }) },
			],
			theme,
			onSubmit: (values) => {
				submitted = values;
			},
		});
		dialog.focused = true;
		dialog.handleInput(ENTER);
		assert.deepStrictEqual(submitted, { name: "abc", enabled: true });
	});

	it("blocks submit on validation error and focuses the invalid field", () => {
		let submitted = false;
		let cancelled = false;
		const name = new TextField("Name", theme, {
			validate: (value) => (value.length === 0 ? "Name is required" : undefined),
		});
		const other = new TextField("Other", theme, { value: "x" });
		const dialog = new Dialog({
			title: "T",
			fields: [
				{ id: "name", field: name },
				{ id: "other", field: other },
			],
			theme,
			onSubmit: () => {
				submitted = true;
			},
			onCancel: () => {
				cancelled = true;
			},
		});
		dialog.focused = true;
		dialog.handleInput(TAB); // focus other
		dialog.handleInput(ENTER);
		assert.strictEqual(submitted, false);
		assert.strictEqual(dialog.getFocusIndex(), 0);
		assert.ok(dialog.render(40).some((line) => line.includes("Name is required")));
		// Fix the value and submit again.
		name.setValue("ok");
		dialog.handleInput(ENTER);
		assert.strictEqual(submitted, true);
		assert.strictEqual(cancelled, false);
	});

	it("cancels on escape from a field and from a button", () => {
		let cancelled = 0;
		const dialog = new Dialog({
			title: "T",
			fields: [{ id: "name", field: new TextField("Name", theme) }],
			theme,
			onCancel: () => {
				cancelled++;
			},
		});
		dialog.focused = true;
		dialog.handleInput(ESCAPE);
		assert.strictEqual(cancelled, 1);
		dialog.handleInput(TAB); // OK button
		dialog.handleInput(ESCAPE);
		assert.strictEqual(cancelled, 2);
	});

	it("activates buttons with enter", () => {
		let submitted = false;
		let cancelled = false;
		const dialog = new Dialog({
			title: "T",
			fields: [],
			theme,
			onSubmit: () => {
				submitted = true;
			},
			onCancel: () => {
				cancelled = true;
			},
		});
		dialog.focused = true;
		dialog.handleInput(ENTER); // OK focused by default
		assert.strictEqual(submitted, true);
		dialog.handleInput(TAB); // Cancel
		dialog.handleInput(ENTER);
		assert.strictEqual(cancelled, true);
	});

	it("select field opens, selects, and closes without cancelling the dialog", () => {
		let cancelled = false;
		const select = new SelectField(
			"Tier",
			[
				{ value: "high", label: "High" },
				{ value: "mid", label: "Mid" },
				{ value: "low", label: "Low" },
			],
			theme,
			{ value: "mid" },
		);
		const dialog = new Dialog({
			title: "T",
			fields: [{ id: "tier", field: select }],
			theme,
			onCancel: () => {
				cancelled = true;
			},
		});
		dialog.focused = true;
		dialog.handleInput(ENTER); // open
		assert.strictEqual(select.isOpen(), true);
		dialog.handleInput(DOWN); // mid -> low
		dialog.handleInput(ENTER); // select
		assert.strictEqual(select.isOpen(), false);
		assert.strictEqual(select.getValue(), "low");
		assert.strictEqual(cancelled, false);
		// Escape while open closes the dropdown only.
		dialog.handleInput(ENTER);
		dialog.handleInput(ESCAPE);
		assert.strictEqual(select.isOpen(), false);
		assert.strictEqual(cancelled, false);
		// Escape while closed cancels the dialog.
		dialog.handleInput(ESCAPE);
		assert.strictEqual(cancelled, true);
	});

	it("filterable select field narrows the open list by typing", () => {
		const select = new SelectField(
			"Model",
			[
				{ value: "p/alpha", label: "Alpha" },
				{ value: "p/beta", label: "Beta" },
			],
			theme,
			{ filterable: true },
		);
		const dialog = new Dialog({ title: "T", fields: [{ id: "m", field: select }], theme });
		dialog.focused = true;
		dialog.handleInput(ENTER); // open
		assert.strictEqual(select.isOpen(), true);
		dialog.handleInput("b");
		dialog.handleInput("e"); // filter matches label "Beta"
		dialog.handleInput(ENTER); // select the only match
		assert.strictEqual(select.getValue(), "p/beta");
		assert.strictEqual(select.isOpen(), false);
		// Reopening resets the filter and shows all options again.
		dialog.handleInput(ENTER);
		const rendered = select.render(40).join("\n");
		assert.ok(rendered.includes("Alpha"));
		assert.ok(rendered.includes("Beta"));
		// A filter with no matches leaves the value unchanged on confirm.
		dialog.handleInput("z");
		dialog.handleInput(ENTER);
		assert.strictEqual(select.getValue(), "p/beta");
	});

	it("filterable select field matches substrings of the full provider/model reference", () => {
		const select = new SelectField(
			"Model",
			[
				{ value: "venice/muse-wonder", label: "venice/muse-wonder" },
				{ value: "venice/spark-open", label: "venice/spark-open" },
				{ value: "p/alpha", label: "p/alpha" },
			],
			theme,
			{ filterable: true },
		);
		const dialog = new Dialog({ title: "T", fields: [{ id: "m", field: select }], theme });
		dialog.focused = true;
		dialog.handleInput(ENTER); // open
		for (const ch of "muse") dialog.handleInput(ch);
		const rendered = select.render(60).join("\n");
		assert.ok(rendered.includes("venice/muse-wonder"));
		assert.ok(!rendered.includes("spark-open"));
		dialog.handleInput(ENTER);
		assert.strictEqual(select.getValue(), "venice/muse-wonder");
	});

	it("arrow keys move focus between fields and buttons unless a field consumes them", () => {
		const text = new TextField("Name", theme);
		const select = new SelectField(
			"Tier",
			[
				{ value: "a", label: "A" },
				{ value: "b", label: "B" },
			],
			theme,
		);
		const dialog = new Dialog({
			title: "T",
			fields: [
				{ id: "name", field: text },
				{ id: "tier", field: select },
			],
			theme,
		});
		dialog.focused = true;
		dialog.handleInput(""); // initialize field focus
		assert.strictEqual(text.focused, true);

		dialog.handleInput(DOWN); // text -> select
		assert.strictEqual(select.focused, true);
		dialog.handleInput(DOWN); // select -> OK button
		assert.strictEqual(text.focused, false);
		assert.strictEqual(select.focused, false);
		dialog.handleInput("\x1b[A"); // up -> select again
		assert.strictEqual(select.focused, true);

		// While the dropdown is open, down navigates the list instead of moving focus.
		dialog.handleInput(ENTER); // open
		dialog.handleInput(DOWN);
		assert.strictEqual(select.isOpen(), true);
		assert.strictEqual(select.focused, true);
		dialog.handleInput(ENTER); // pick "b", closes
		assert.strictEqual(select.getValue(), "b");
		assert.strictEqual(select.isOpen(), false);

		dialog.handleInput("\x1b[A"); // closed select -> up moves focus to text
		assert.strictEqual(text.focused, true);
	});

	it("select field cycles with left/right while closed", () => {
		const select = new SelectField(
			"Tier",
			[
				{ value: "a", label: "A" },
				{ value: "b", label: "B" },
			],
			theme,
		);
		const dialog = new Dialog({ title: "T", fields: [{ id: "v", field: select }], theme });
		dialog.focused = true;
		assert.strictEqual(select.getValue(), "a");
		dialog.handleInput(RIGHT);
		assert.strictEqual(select.getValue(), "b");
		dialog.handleInput(RIGHT);
		assert.strictEqual(select.getValue(), "a");
		dialog.handleInput(LEFT);
		assert.strictEqual(select.getValue(), "b");
	});

	it("toggle field toggles with enter and space", () => {
		const toggle = new ToggleField("Enabled", theme);
		const dialog = new Dialog({ title: "T", fields: [{ id: "v", field: toggle }], theme });
		dialog.focused = true;
		dialog.handleInput(ENTER);
		assert.strictEqual(toggle.getValue(), true);
		dialog.handleInput(" ");
		assert.strictEqual(toggle.getValue(), false);
	});

	it("clicking the OK button submits", () => {
		let submitted: Record<string, DialogFieldValue> | undefined;
		const dialog = new Dialog({
			title: "T",
			fields: [{ id: "name", field: new TextField("Name", theme, { value: "v" }) }],
			theme,
			onSubmit: (values) => {
				submitted = values;
			},
		});
		dialog.focused = true;
		// Rows: 0 border, 1 label, 2 input, 3 separator, 4 buttons, 5 border.
		dialog.render(40);
		dialog.handleMouse(mouse("click", 4, 4, 40, 6));
		assert.deepStrictEqual(submitted, { name: "v" });
	});

	it("clicking the cancel button cancels", () => {
		let cancelled = false;
		const dialog = new Dialog({
			title: "T",
			fields: [{ id: "name", field: new TextField("Name", theme) }],
			theme,
			onCancel: () => {
				cancelled = true;
			},
		});
		dialog.focused = true;
		dialog.render(40);
		// Cancel starts at 3 + "[ OK ]".length + 2 = 11.
		dialog.handleMouse(mouse("click", 12, 4, 40, 6));
		assert.strictEqual(cancelled, true);
	});

	it("clicking a toggle row toggles it and swallows other clicks", () => {
		const toggle = new ToggleField("Enabled", theme);
		const dialog = new Dialog({ title: "T", fields: [{ id: "v", field: toggle }], theme });
		dialog.focused = true;
		dialog.render(40);
		// Rows: 0 border, 1 toggle, 2 separator, 3 buttons, 4 border.
		dialog.handleMouse(mouse("click", 5, 1, 40, 5));
		assert.strictEqual(toggle.getValue(), true);
		assert.strictEqual(dialog.getFocusIndex(), 0);
		// Border click is swallowed, not forwarded.
		assert.strictEqual(dialog.handleMouse(mouse("click", 0, 0, 40, 5))?.handled, true);
	});

	it("clicking a select value row opens the dropdown and clicking an item selects it", () => {
		const select = new SelectField(
			"Tier",
			[
				{ value: "a", label: "A" },
				{ value: "b", label: "B" },
			],
			theme,
		);
		const dialog = new Dialog({ title: "T", fields: [{ id: "v", field: select }], theme });
		dialog.focused = true;
		dialog.render(40);
		// Rows: 0 border, 1 label, 2 value, 3 separator, 4 buttons, 5 border.
		dialog.handleMouse(mouse("click", 5, 2, 40, 6));
		assert.strictEqual(select.isOpen(), true);
		dialog.render(40);
		// Open rows: 0 border, 1 label, 2 value, 3 item A, 4 item B, 5 separator, ...
		dialog.handleMouse(mouse("press", 5, 4, 40, 8));
		dialog.handleMouse(mouse("click", 5, 4, 40, 8));
		assert.strictEqual(select.getValue(), "b");
		assert.strictEqual(select.isOpen(), false);
	});

	it("scrolls tall content to keep the focused field visible", () => {
		const fields = Array.from({ length: 8 }, (_, i) => ({
			id: `f${i}`,
			field: new ToggleField(`Field ${i}`, theme),
		}));
		const dialog = new Dialog({ title: "T", fields, theme, maxContentRows: 3 });
		dialog.focused = true;
		let lines = dialog.render(40);
		assert.ok(lines.some((line) => line.includes("Field 0")));
		assert.ok(!lines.some((line) => line.includes("Field 7")));
		assert.ok(lines.some((line) => line.includes("↓ 5 more")));
		// Move focus to the last field; the window must follow.
		for (let i = 0; i < 7; i++) dialog.handleInput(TAB);
		lines = dialog.render(40);
		assert.ok(lines.some((line) => line.includes("Field 7")));
		assert.ok(lines.some((line) => line.includes("↑")));
	});

	it("tab collapses an open dropdown when focus leaves", () => {
		const select = new SelectField("Tier", [{ value: "a", label: "A" }], theme);
		const dialog = new Dialog({
			title: "T",
			fields: [
				{ id: "v", field: select },
				{ id: "w", field: new ToggleField("Other", theme) },
			],
			theme,
		});
		dialog.focused = true;
		dialog.handleInput(ENTER);
		assert.strictEqual(select.isOpen(), true);
		dialog.handleInput(TAB);
		assert.strictEqual(select.isOpen(), false);
	});

	it("renders a wrapped message above the fields", () => {
		const dialog = new Dialog({
			title: "T",
			message: "This is a longer message that should wrap across multiple lines in a narrow dialog.",
			fields: [{ id: "v", field: new ToggleField("Enabled", theme) }],
			theme,
		});
		dialog.focused = true;
		const lines = dialog.render(30);
		for (const line of lines) assert.strictEqual(visibleWidth(line), 30);
		const text = lines.map((line) => stripTerminalSequences(line)).join("\n");
		assert.ok(text.includes("This is a longer message"));
		assert.ok(text.includes("Enabled: [ ]"));
	});

	it("hideButtons omits the separator and button row", () => {
		const toggle = new ToggleField("Enabled", theme);
		const dialog = new Dialog({
			title: "Menu",
			fields: [{ id: "v", field: toggle }],
			theme,
			hideButtons: true,
		});
		dialog.focused = true;
		const lines = dialog.render(30);
		assert.ok(!lines.some((line) => line.includes("[ OK ]")));
		assert.ok(!lines.some((line) => line.includes("├")));
		// Tab wraps between fields only.
		dialog.handleInput(TAB);
		assert.strictEqual(dialog.getFocusIndex(), 0);
	});

	it("setTitle updates the rendered title", () => {
		const dialog = new Dialog({ title: "Before", fields: [], theme });
		dialog.focused = true;
		assert.ok(dialog.render(30)[0]!.includes("Before"));
		dialog.setTitle("After (3s)");
		const lines = dialog.render(30);
		assert.ok(lines[0]!.includes("After (3s)"));
		for (const line of lines) assert.strictEqual(visibleWidth(line), 30);
	});

	it("action buttons participate in focus order and report validated values", () => {
		const fired: Array<[string, Record<string, DialogFieldValue>]> = [];
		let submitted = false;
		const dialog = new Dialog({
			title: "T",
			fields: [
				{
					id: "name",
					field: new TextField("Name", theme, {
						value: "v",
						validate: (value) => (value.length === 0 ? "Required" : undefined),
					}),
				},
			],
			theme,
			actions: [{ id: "extra", label: "Extra" }],
			onSubmit: () => {
				submitted = true;
			},
			onAction: (id, values) => fired.push([id, values]),
		});
		dialog.focused = true;
		const lines = dialog.render(40);
		assert.ok(lines.some((line) => line.includes("[ Extra ]")));

		// Focus order: name field -> Extra -> OK -> Cancel.
		dialog.handleInput(TAB);
		assert.strictEqual(dialog.getFocusIndex(), 1);
		dialog.handleInput(ENTER);
		assert.deepStrictEqual(fired, [["extra", { name: "v" }]]);
		assert.strictEqual(submitted, false);

		// OK still submits; Cancel still cancels.
		dialog.handleInput(TAB);
		dialog.handleInput(ENTER);
		assert.strictEqual(submitted, true);
	});

	it("action buttons validate before firing", () => {
		const fired: string[] = [];
		const dialog = new Dialog({
			title: "T",
			fields: [
				{
					id: "name",
					field: new TextField("Name", theme, {
						validate: (value) => (value.length === 0 ? "Required" : undefined),
					}),
				},
			],
			theme,
			actions: [{ id: "extra", label: "Extra" }],
			onAction: (id) => fired.push(id),
		});
		dialog.focused = true;
		dialog.render(40);
		dialog.handleInput(TAB);
		dialog.handleInput(ENTER);
		assert.deepStrictEqual(fired, []);
		assert.strictEqual(dialog.getFocusIndex(), 0);
		assert.ok(dialog.render(40).some((line) => line.includes("Required")));
	});

	it("clicking an action button fires it with the current values", () => {
		const fired: Array<[string, Record<string, DialogFieldValue>]> = [];
		const dialog = new Dialog({
			title: "T",
			fields: [{ id: "name", field: new TextField("Name", theme, { value: "v" }) }],
			theme,
			actions: [{ id: "extra", label: "Extra" }],
			onAction: (id, values) => fired.push([id, values]),
		});
		dialog.focused = true;
		// Rows: 0 border, 1 label, 2 input, 3 separator, 4 actions, 5 OK/Cancel, 6 border.
		const lines = dialog.render(40);
		const actionRow = lines.findIndex((line) => line.includes("[ Extra ]"));
		assert.strictEqual(actionRow, 4);
		dialog.handleMouse(mouse("click", 4, actionRow, 40, 7));
		assert.deepStrictEqual(fired, [["extra", { name: "v" }]]);
	});
});
