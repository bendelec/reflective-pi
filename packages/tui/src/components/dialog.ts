import { getKeybindings } from "../keybindings.ts";
import {
	type Component,
	dispatchMouseEvent,
	type Focusable,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "../tui.ts";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../utils.ts";
import { Input } from "./input.ts";
import { type SelectItem, SelectList, type SelectListTheme } from "./select-list.ts";

/**
 * Modal dialog framework: a bordered container with a title, a stack of
 * focusable fields, and an OK/Cancel button row. The dialog is shown via
 * `TUI.showOverlay` and keeps keyboard focus itself; fields are focused
 * internally (Tab / Shift+Tab cycle, configurable via keybindings).
 *
 * Fields are plain components so callers can add custom ones; the built-in
 * TextField, SelectField, and ToggleField cover declarative dialog specs.
 */

export type DialogFieldValue = string | boolean;

export interface DialogTheme {
	border: (text: string) => string;
	title: (text: string) => string;
	label: (text: string) => string;
	focusedLabel: (text: string) => string;
	value: (text: string) => string;
	placeholder: (text: string) => string;
	error: (text: string) => string;
	button: (text: string) => string;
	buttonFocused: (text: string) => string;
	scrollInfo: (text: string) => string;
	selectList: SelectListTheme;
}

/** A field inside a Dialog. The dialog wires the request callbacks on construction. */
export interface DialogField extends Component, Focusable {
	getValue(): DialogFieldValue;
	/** Return an error message for the current value, or undefined when valid. */
	validate(): string | undefined;
	setError(error: string | undefined): void;
	/** Collapse any expanded state (e.g. an open dropdown) when focus leaves. */
	collapse?(): void;
	/** True when the field consumes up/down itself (e.g. an open list); otherwise the dialog moves focus. */
	handlesVerticalNavigation?(): boolean;
	/** Ask the dialog to submit (e.g. Enter in a text field). */
	onSubmitRequest?: () => void;
	/** Ask the dialog to cancel (e.g. Escape in a field). */
	onCancelRequest?: () => void;
}

export interface TextFieldOptions {
	value?: string;
	placeholder?: string;
	validate?: (value: string) => string | undefined;
}

/** Label line above a single-line text input. Enter submits the dialog. */
export class TextField implements DialogField {
	private readonly label: string;
	private readonly theme: DialogTheme;
	private readonly input: Input;
	private readonly validateFn: ((value: string) => string | undefined) | undefined;
	private error: string | undefined;

	focused = false;
	onSubmitRequest?: () => void;
	onCancelRequest?: () => void;

	constructor(label: string, theme: DialogTheme, options: TextFieldOptions = {}) {
		this.label = label;
		this.theme = theme;
		this.validateFn = options.validate;
		// Two-space prompt: indents the value and matches Input's mouse column offset.
		this.input = new Input({
			prompt: "  ",
			placeholder: options.placeholder ?? "",
			placeholderStyle: theme.placeholder,
		});
		if (options.value !== undefined) this.input.setValue(options.value);
		this.input.onSubmit = () => this.onSubmitRequest?.();
		this.input.onEscape = () => this.onCancelRequest?.();
	}

	getValue(): string {
		return this.input.getValue();
	}

	setValue(value: string): void {
		this.input.setValue(value);
	}

	validate(): string | undefined {
		return this.validateFn?.(this.input.getValue());
	}

	setError(error: string | undefined): void {
		this.error = error;
	}

	handleInput(data: string): void {
		this.error = undefined;
		this.input.focused = this.focused;
		this.input.handleInput(data);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.button !== "left") return undefined;
		if (event.type === "press" || event.type === "click") {
			const inputRow = this.label === "" ? 0 : 1;
			if (event.y === inputRow) {
				this.input.handleMouse({ ...event, y: 0 });
			}
			return { handled: true, focus: true };
		}
		return undefined;
	}

	invalidate(): void {
		this.input.invalidate();
	}

	render(width: number): string[] {
		this.input.focused = this.focused;
		const lines: string[] = [];
		if (this.label !== "") {
			const label = this.focused ? this.theme.focusedLabel(this.label) : this.theme.label(this.label);
			lines.push(truncateToWidth(label, width, ""));
		}
		lines.push(...this.input.render(width));
		if (this.error) lines.push(truncateToWidth(this.theme.error(`  ${this.error}`), width, ""));
		return lines;
	}
}

export interface SelectFieldOptions {
	value?: string;
	maxVisible?: number;
	/** Show a filter input above the open list; typing fuzzy-matches options by value or label. */
	filterable?: boolean;
	validate?: (value: string) => string | undefined;
}

/**
 * Label line above a dropdown. Enter/Space opens the list, arrows navigate,
 * Enter selects and closes, Escape closes the list (not the dialog).
 * Left/Right cycle the value while closed.
 */
export class SelectField implements DialogField {
	private readonly label: string;
	private readonly theme: DialogTheme;
	private readonly items: SelectItem[];
	private readonly list: SelectList;
	private readonly filterInput: Input | undefined;
	private readonly validateFn: ((value: string) => string | undefined) | undefined;
	private value: string;
	private open = false;
	private error: string | undefined;

	focused = false;
	onSubmitRequest?: () => void;
	onCancelRequest?: () => void;

	constructor(label: string, items: SelectItem[], theme: DialogTheme, options: SelectFieldOptions = {}) {
		this.label = label;
		this.theme = theme;
		this.items = items;
		this.validateFn = options.validate;
		this.value = options.value ?? items[0]?.value ?? "";
		this.list = new SelectList(items, options.maxVisible ?? 5, theme.selectList);
		this.list.onSelect = (item) => {
			this.value = item.value;
			this.open = false;
			this.error = undefined;
		};
		this.list.onCancel = () => {
			this.open = false;
		};
		this.filterInput = options.filterable ? new Input({ prompt: "> " }) : undefined;
		this.syncListSelection();
	}

	getValue(): string {
		return this.value;
	}

	validate(): string | undefined {
		return this.validateFn?.(this.value);
	}

	setError(error: string | undefined): void {
		this.error = error;
	}

	collapse(): void {
		this.open = false;
	}

	handlesVerticalNavigation(): boolean {
		return this.open;
	}

	isOpen(): boolean {
		return this.open;
	}

	private openList(): void {
		this.open = true;
		this.filterInput?.setValue("");
		this.list.setFilter("");
		this.syncListSelection();
	}

	private syncListSelection(): void {
		const index = this.items.findIndex((item) => item.value === this.value);
		this.list.setSelectedIndex(Math.max(0, index));
	}

	private currentLabel(): string {
		return this.items.find((item) => item.value === this.value)?.label ?? this.value;
	}

	private cycle(delta: number): void {
		if (this.items.length === 0) return;
		const index = this.items.findIndex((item) => item.value === this.value);
		const next = (Math.max(0, index) + delta + this.items.length) % this.items.length;
		this.value = this.items[next]!.value;
		this.error = undefined;
		this.syncListSelection();
	}

	handleInput(data: string): void {
		if (this.open) {
			if (this.filterInput) {
				const kb = getKeybindings();
				if (
					kb.matches(data, "tui.select.up") ||
					kb.matches(data, "tui.select.down") ||
					kb.matches(data, "tui.select.pageUp") ||
					kb.matches(data, "tui.select.pageDown") ||
					kb.matches(data, "tui.select.confirm") ||
					kb.matches(data, "tui.select.cancel") ||
					kb.matches(data, "tui.select.action")
				) {
					this.list.handleInput(data);
					return;
				}
				this.filterInput.handleInput(data);
				this.list.setFilter(this.filterInput.getValue());
				return;
			}
			this.list.handleInput(data);
			return;
		}
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.confirm") || kb.matches(data, "tui.dialog.toggle")) {
			this.openList();
		} else if (kb.matches(data, "tui.editor.cursorLeft")) {
			this.cycle(-1);
		} else if (kb.matches(data, "tui.editor.cursorRight")) {
			this.cycle(1);
		} else if (kb.matches(data, "tui.select.cancel")) {
			this.onCancelRequest?.();
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.button !== "left") return undefined;
		// Rows: 0 label, 1 value, then optional filter line, then the open list.
		const listOffset = this.filterInput ? 3 : 2;
		if (event.type === "wheel" && this.open && event.y >= listOffset) {
			return this.list.handleMouse({ ...event, y: event.y - listOffset });
		}
		if (event.type !== "press" && event.type !== "click") return undefined;
		if (event.y === 1 && event.type === "click") {
			if (this.open) this.open = false;
			else this.openList();
			return { handled: true, focus: true };
		}
		if (this.open && this.filterInput && event.y === 2) {
			return { handled: true, focus: true };
		}
		if (this.open && event.y >= listOffset) {
			const listHeight = this.list.render(event.width).length;
			if (event.y - listOffset < listHeight) {
				this.list.handleMouse({ ...event, y: event.y - listOffset });
				return { handled: true, focus: true };
			}
		}
		return { handled: true, focus: true };
	}

	invalidate(): void {
		this.list.invalidate();
		this.filterInput?.invalidate();
	}

	render(width: number): string[] {
		const label = this.focused ? this.theme.focusedLabel(this.label) : this.theme.label(this.label);
		const marker = this.open ? "▴" : "▾";
		const valueLine = truncateToWidth(this.theme.value(`  ${this.currentLabel()} ${marker}`), width, "");
		const lines = [truncateToWidth(label, width, ""), valueLine];
		if (this.open) {
			if (this.filterInput) lines.push(...this.filterInput.render(width));
			lines.push(...this.list.render(width));
		}
		if (this.error) lines.push(truncateToWidth(this.theme.error(`  ${this.error}`), width, ""));
		return lines;
	}
}

export interface ToggleFieldOptions {
	value?: boolean;
	validate?: (value: boolean) => string | undefined;
}

/** Single-line checkbox. Enter/Space toggles. */
export class ToggleField implements DialogField {
	private readonly label: string;
	private readonly theme: DialogTheme;
	private readonly validateFn: ((value: boolean) => string | undefined) | undefined;
	private value: boolean;
	private error: string | undefined;

	focused = false;
	onSubmitRequest?: () => void;
	onCancelRequest?: () => void;

	constructor(label: string, theme: DialogTheme, options: ToggleFieldOptions = {}) {
		this.label = label;
		this.theme = theme;
		this.validateFn = options.validate;
		this.value = options.value ?? false;
	}

	getValue(): boolean {
		return this.value;
	}

	validate(): string | undefined {
		return this.validateFn?.(this.value);
	}

	setError(error: string | undefined): void {
		this.error = error;
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.confirm") || kb.matches(data, "tui.dialog.toggle")) {
			this.value = !this.value;
			this.error = undefined;
		} else if (kb.matches(data, "tui.select.cancel")) {
			this.onCancelRequest?.();
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.button !== "left") return undefined;
		if (event.type === "press") return { handled: true, focus: true };
		if (event.type === "click") {
			this.value = !this.value;
			this.error = undefined;
			return { handled: true, focus: true };
		}
		return undefined;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const label = this.focused ? this.theme.focusedLabel(this.label) : this.theme.label(this.label);
		const box = this.value ? "[x]" : "[ ]";
		const lines = [truncateToWidth(`${label}: ${box}`, width, "")];
		if (this.error) lines.push(truncateToWidth(this.theme.error(`  ${this.error}`), width, ""));
		return lines;
	}
}

export interface DialogFieldEntry {
	id: string;
	field: DialogField;
}

export interface DialogOptions {
	title: string;
	/** Optional message text shown above the fields (wrapped to the dialog width). */
	message?: string;
	fields: DialogFieldEntry[];
	theme: DialogTheme;
	okLabel?: string;
	cancelLabel?: string;
	/** Extra action buttons on their own row above OK/Cancel (ignored when hideButtons). */
	actions?: Array<{ id: string; label: string }>;
	/** Hide the separator and OK/Cancel row; fields submit via their own confirm action. */
	hideButtons?: boolean;
	/** Maximum field-area rows before the content scrolls (indicators excluded). */
	maxContentRows?: number;
	onSubmit?: (values: Record<string, DialogFieldValue>) => void;
	onCancel?: () => void;
	/** Action button activated; receives the current field values after validation passes. */
	onAction?: (actionId: string, values: Record<string, DialogFieldValue>) => void;
}

type DialogMouseLayout = {
	width: number;
	innerWidth: number;
	/** One entry per rendered content row (between title and separator); null = scroll indicator. */
	contentRows: Array<{ fieldIndex: number; localY: number; fieldHeight: number } | null>;
	buttonRow: number;
	buttons: Array<{ start: number; end: number; index: number; row: number }>;
};

/**
 * Bordered modal dialog. Show it with `tui.showOverlay(dialog, { width, ... })`.
 * Tab/Shift+Tab cycle fields and buttons, Enter activates, Escape cancels.
 * Up/Down also move focus unless the focused field consumes them (open lists).
 * Validation runs on submit; the first invalid field is focused and shows its
 * error message. Tall content scrolls to keep the focused field visible.
 */
export class Dialog implements Component, Focusable {
	private title: string;
	private readonly message: string | undefined;
	private readonly fields: DialogFieldEntry[];
	private readonly theme: DialogTheme;
	private readonly okLabel: string;
	private readonly cancelLabel: string;
	private readonly actions: Array<{ id: string; label: string }>;
	private readonly hideButtons: boolean;
	private readonly maxContentRows: number | undefined;
	private readonly onSubmit: ((values: Record<string, DialogFieldValue>) => void) | undefined;
	private readonly onCancel: (() => void) | undefined;
	private readonly onAction: ((actionId: string, values: Record<string, DialogFieldValue>) => void) | undefined;
	private focusIndex = 0;
	private contentScrollTop = 0;
	private mouseLayout: DialogMouseLayout | undefined;

	focused = false;

	constructor(options: DialogOptions) {
		this.title = options.title;
		this.message = options.message;
		this.fields = options.fields;
		this.theme = options.theme;
		this.okLabel = options.okLabel ?? "OK";
		this.cancelLabel = options.cancelLabel ?? "Cancel";
		this.actions = options.hideButtons ? [] : (options.actions ?? []);
		this.hideButtons = options.hideButtons ?? false;
		this.maxContentRows = options.maxContentRows;
		this.onSubmit = options.onSubmit;
		this.onCancel = options.onCancel;
		this.onAction = options.onAction;
		for (const { field } of this.fields) {
			field.onSubmitRequest = () => this.submit();
			field.onCancelRequest = () => this.cancel();
		}
	}

	getFocusIndex(): number {
		return this.focusIndex;
	}

	setTitle(title: string): void {
		this.title = title;
	}

	/** Index of the OK button in the focus order. */
	get okButtonIndex(): number {
		return this.fields.length + this.actions.length;
	}

	private updateFieldFocus(): void {
		for (let i = 0; i < this.fields.length; i++) {
			this.fields[i]!.field.focused = this.focused && this.focusIndex === i;
		}
	}

	private moveFocus(delta: number): void {
		const count = this.fields.length + (this.hideButtons ? 0 : this.actions.length + 2);
		if (count === 0) return;
		const previous = this.fields[this.focusIndex]?.field;
		previous?.collapse?.();
		this.focusIndex = (this.focusIndex + delta + count) % count;
		this.updateFieldFocus();
	}

	/** Collect field values and run validation; focuses the first invalid field. */
	private collectValues(): { values: Record<string, DialogFieldValue>; valid: boolean } {
		const values: Record<string, DialogFieldValue> = {};
		let firstInvalid = -1;
		for (let i = 0; i < this.fields.length; i++) {
			const { id, field } = this.fields[i]!;
			const error = field.validate();
			field.setError(error);
			if (error !== undefined && firstInvalid < 0) firstInvalid = i;
			values[id] = field.getValue();
		}
		if (firstInvalid >= 0) {
			this.focusIndex = firstInvalid;
			this.updateFieldFocus();
			return { values, valid: false };
		}
		return { values, valid: true };
	}

	private submit(): void {
		const { values, valid } = this.collectValues();
		if (valid) this.onSubmit?.(values);
	}

	private cancel(): void {
		this.onCancel?.();
	}

	private activateButton(index: number): void {
		const actionIndex = index - this.fields.length;
		if (actionIndex >= 0 && actionIndex < this.actions.length) {
			const { values, valid } = this.collectValues();
			if (valid) this.onAction?.(this.actions[actionIndex]!.id, values);
			return;
		}
		if (index === this.okButtonIndex) this.submit();
		else this.cancel();
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.dialog.nextField")) {
			this.moveFocus(1);
			return;
		}
		if (kb.matches(data, "tui.dialog.previousField")) {
			this.moveFocus(-1);
			return;
		}
		const entry = this.fields[this.focusIndex];
		const up = kb.matches(data, "tui.select.up");
		const down = kb.matches(data, "tui.select.down");
		if ((up || down) && !(entry?.field.handlesVerticalNavigation?.() ?? false)) {
			this.moveFocus(up ? -1 : 1);
			return;
		}
		this.updateFieldFocus();
		if (entry) {
			entry.field.handleInput?.(data);
			return;
		}
		if (kb.matches(data, "tui.select.confirm")) {
			this.activateButton(this.focusIndex);
		} else if (kb.matches(data, "tui.select.cancel")) {
			this.cancel();
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.mouseLayout?.width !== event.width || !this.mouseLayout) {
			this.render(event.width);
		}
		const layout = this.mouseLayout!;
		// Swallow everything inside the dialog bounds so clicks never reach the base UI.
		const contentY = event.y - 1;
		if (event.button === "left" && (event.type === "press" || event.type === "click" || event.type === "wheel")) {
			if (event.type === "wheel") {
				const row = layout.contentRows[contentY];
				if (row) {
					const field = this.fields[row.fieldIndex]!.field;
					const result = field.handleMouse?.({
						...event,
						x: event.x - 2,
						y: row.localY,
						width: layout.innerWidth,
						height: row.fieldHeight,
					});
					if (result?.handled) return { handled: true };
				}
				// Scroll the field area when the wheel is not consumed by a field.
				if (layout.contentRows.length > 0) {
					this.contentScrollTop += event.wheelDelta ?? 0;
					return { handled: true };
				}
				return { handled: true };
			}
			if (contentY >= 0 && contentY < layout.contentRows.length) {
				const row = layout.contentRows[contentY];
				if (row) {
					this.focusIndex = row.fieldIndex;
					this.updateFieldFocus();
					const field = this.fields[row.fieldIndex]!.field;
					dispatchMouseEvent(field, {
						...event,
						x: event.x - 2,
						y: row.localY,
						width: layout.innerWidth,
						height: row.fieldHeight,
					});
				}
				return { handled: true, focus: true };
			}
			if (event.type === "click") {
				for (const button of layout.buttons) {
					if (event.y === button.row && event.x >= button.start && event.x < button.end) {
						this.focusIndex = button.index;
						this.activateButton(button.index);
						return { handled: true, focus: true };
					}
				}
			}
		}
		return { handled: true };
	}

	invalidate(): void {
		this.mouseLayout = undefined;
		for (const { field } of this.fields) field.invalidate();
	}

	render(width: number): string[] {
		this.updateFieldFocus();
		const inner = Math.max(1, width - 4);
		const border = this.theme.border;

		// Field content lines with per-field offsets, preceded by the wrapped message.
		const fieldLines: string[][] = this.fields.map(({ field }) => field.render(inner));
		const allLines: string[] = this.message ? wrapTextWithAnsi(this.message, inner) : [];
		const offsets: Array<{ start: number; end: number }> = [];
		for (const lines of fieldLines) {
			offsets.push({ start: allLines.length, end: allLines.length + lines.length });
			allLines.push(...lines);
		}

		// Scroll window keeping the focused field visible.
		const total = allLines.length;
		const budget = this.maxContentRows !== undefined ? Math.min(this.maxContentRows, total) : total;
		let start = Math.max(0, Math.min(this.contentScrollTop, Math.max(0, total - budget)));
		const focusedOffset = this.focusIndex < this.fields.length ? offsets[this.focusIndex] : undefined;
		if (focusedOffset && budget > 0) {
			if (focusedOffset.start < start) start = focusedOffset.start;
			if (focusedOffset.end > start + budget) start = Math.max(0, focusedOffset.end - budget);
			start = Math.max(0, Math.min(start, Math.max(0, total - budget)));
		}
		this.contentScrollTop = start;
		const windowLines = allLines.slice(start, start + budget);
		const hasTopIndicator = start > 0;
		const hasBottomIndicator = start + budget < total;

		const contentRows: DialogMouseLayout["contentRows"] = [];
		const contentLines: string[] = [];
		if (hasTopIndicator) {
			contentLines.push(this.theme.scrollInfo(`  ↑ ${start} more`));
			contentRows.push(null);
		}
		for (let i = 0; i < windowLines.length; i++) {
			const globalIndex = start + i;
			const fieldIndex = offsets.findIndex((offset) => globalIndex >= offset.start && globalIndex < offset.end);
			contentLines.push(windowLines[i]!);
			contentRows.push(
				fieldIndex >= 0
					? {
							fieldIndex,
							localY: globalIndex - offsets[fieldIndex]!.start,
							fieldHeight: fieldLines[fieldIndex]!.length,
						}
					: null,
			);
		}
		if (hasBottomIndicator) {
			contentLines.push(this.theme.scrollInfo(`  ↓ ${total - start - budget} more`));
			contentRows.push(null);
		}

		// Frame.
		const titleText = truncateToWidth(this.title, Math.max(0, width - 5), "");
		const titleWidth = visibleWidth(titleText);
		const topFill = Math.max(0, width - 5 - titleWidth);
		const lines: string[] = [border("╭─ ") + this.theme.title(titleText) + border(` ${"─".repeat(topFill)}╮`)];
		for (const line of contentLines) {
			lines.push(this.frameLine(line, inner));
		}
		// Button row (omitted for button-less dialogs such as menus).
		const okPlain = `[ ${this.okLabel} ]`;
		const cancelPlain = `[ ${this.cancelLabel} ]`;
		let buttonRow = -1;
		const buttons: DialogMouseLayout["buttons"] = [];
		if (!this.hideButtons) {
			lines.push(border(`├${"─".repeat(Math.max(0, width - 2))}┤`));
			if (this.actions.length > 0) {
				const actionRow = lines.length;
				let x = 3;
				const styled: string[] = [];
				for (let i = 0; i < this.actions.length; i++) {
					const action = this.actions[i]!;
					const plain = `[ ${action.label} ]`;
					const index = this.fields.length + i;
					const isFocused = this.focused && this.focusIndex === index;
					styled.push(isFocused ? this.theme.buttonFocused(plain) : this.theme.button(plain));
					buttons.push({ start: x, end: x + plain.length, index, row: actionRow });
					x += plain.length + 2;
				}
				lines.push(this.frameLine(` ${styled.join("  ")}`, inner));
			}
			const okFocused = this.focused && this.focusIndex === this.okButtonIndex;
			const cancelFocused = this.focused && this.focusIndex === this.okButtonIndex + 1;
			const okStyled = okFocused ? this.theme.buttonFocused(okPlain) : this.theme.button(okPlain);
			const cancelStyled = cancelFocused ? this.theme.buttonFocused(cancelPlain) : this.theme.button(cancelPlain);
			const buttonContent = ` ${okStyled}  ${cancelStyled}`;
			buttonRow = lines.length;
			lines.push(this.frameLine(buttonContent, inner));
			const okStart = 3;
			const cancelStart = okStart + okPlain.length + 2;
			buttons.push(
				{ start: okStart, end: okStart + okPlain.length, index: this.okButtonIndex, row: buttonRow },
				{
					start: cancelStart,
					end: cancelStart + cancelPlain.length,
					index: this.okButtonIndex + 1,
					row: buttonRow,
				},
			);
		}
		lines.push(border(`╰${"─".repeat(Math.max(0, width - 2))}╯`));

		this.mouseLayout = {
			width,
			innerWidth: inner,
			contentRows,
			buttonRow,
			buttons,
		};
		return lines;
	}

	private frameLine(content: string, inner: number): string {
		const clipped = visibleWidth(content) > inner ? truncateToWidth(content, inner, "") : content;
		const padding = " ".repeat(Math.max(0, inner - visibleWidth(clipped)));
		return `${this.theme.border("│")} ${clipped}${padding} ${this.theme.border("│")}`;
	}
}
