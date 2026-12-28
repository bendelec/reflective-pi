/**
 * Overlay dialogs and menus built from serializable extension UI specs.
 *
 * Specs (core/extensions/ui-spec.ts) are plain data; this module compiles them
 * into TUI dialog components and shows them on the overlay stack, so they can
 * stack and never replace the editor.
 */

import {
	Dialog,
	type DialogField,
	type DialogFieldValue,
	type DialogTheme,
	getKeybindings,
	Input,
	type OverlayHandle,
	SelectField,
	SelectList,
	TextField,
	ToggleField,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type {
	DialogFieldSpec,
	DialogSpec,
	DialogValues,
	ExtensionUIDialogOptions,
	MenuSpec,
} from "../../../core/extensions/types.ts";
import { getDialogTheme } from "../theme/theme.ts";
import { CountdownTimer } from "./countdown-timer.ts";

/** Compile a declarative field spec into a tui field with data validation. */
function buildField(spec: DialogFieldSpec, theme: DialogTheme): DialogField {
	if (spec.type === "text") {
		const regex = spec.pattern !== undefined ? new RegExp(spec.pattern) : undefined;
		return new TextField(spec.label, theme, {
			value: spec.value,
			placeholder: spec.placeholder,
			validate: (value) => {
				if (spec.required && value.trim().length === 0) return "Required";
				if (spec.minLength !== undefined && value.length < spec.minLength) {
					return `Must be at least ${spec.minLength} characters`;
				}
				if (regex && !regex.test(value)) return spec.patternError ?? "Invalid format";
				return undefined;
			},
		});
	}
	if (spec.type === "select") {
		return new SelectField(spec.label, spec.options, theme, {
			value: spec.value,
			maxVisible: spec.maxVisible,
			filterable: spec.filterable,
			validate: (value) => (spec.required && value.length === 0 ? "Required" : undefined),
		});
	}
	return new ToggleField(spec.label, theme, {
		value: spec.value,
		validate: (value) => (spec.requiredTrue && !value ? "Required" : undefined),
	});
}

function openDialog(
	tui: TUI,
	options: {
		title: string;
		message?: string;
		fields: Array<{ id: string; field: DialogField }>;
		okLabel?: string;
		cancelLabel?: string;
		hideButtons?: boolean;
		actions?: Array<{ id: string; label: string }>;
	},
	opts: ExtensionUIDialogOptions | undefined,
	resolve: (result: { values: DialogValues; action?: string } | undefined) => void,
	track?: Set<() => void>,
): void {
	if (opts?.signal?.aborted) {
		resolve(undefined);
		return;
	}

	let closed = false;
	let countdown: CountdownTimer | undefined;
	let handle: OverlayHandle | undefined;

	const close = (result: { values: DialogValues; action?: string } | undefined) => {
		if (closed) return;
		closed = true;
		opts?.signal?.removeEventListener("abort", onAbort);
		track?.delete(dismiss);
		countdown?.dispose();
		handle?.hide();
		resolve(result);
	};
	const dismiss = () => close(undefined);
	const onAbort = dismiss;
	track?.add(dismiss);
	opts?.signal?.addEventListener("abort", onAbort, { once: true });

	const dialog = new Dialog({
		title: options.title,
		message: options.message,
		fields: options.fields,
		theme: getDialogTheme(),
		okLabel: options.okLabel,
		cancelLabel: options.cancelLabel,
		hideButtons: options.hideButtons,
		actions: options.actions,
		maxContentRows: Math.max(3, tui.terminal.rows - 8),
		onSubmit: (values) => close({ values }),
		onAction: (action, values) => close({ values, action }),
		onCancel: () => close(undefined),
	});

	if (opts?.timeout && opts.timeout > 0) {
		countdown = new CountdownTimer(
			opts.timeout,
			tui,
			(s) => dialog.setTitle(`${options.title} (${s}s)`),
			() => close(undefined),
		);
	}

	handle = tui.showOverlay(dialog, {
		width: Math.min(72, Math.max(20, tui.terminal.columns - 4)),
		minWidth: 20,
		anchor: "center",
		margin: 1,
	});
}

/** Show a modal dialog from a spec. Resolves with field values, or undefined on cancel/abort/timeout. */
export function showSpecDialog(
	tui: TUI,
	spec: DialogSpec,
	opts?: ExtensionUIDialogOptions,
	track?: Set<() => void>,
): Promise<DialogValues | undefined> {
	return showSpecDialogDetailed(tui, spec, opts, track).then((result) => result?.values);
}

/** Like showSpecDialog, but also reports which action button (if any) submitted the dialog. */
export function showSpecDialogDetailed(
	tui: TUI,
	spec: DialogSpec,
	opts?: ExtensionUIDialogOptions,
	track?: Set<() => void>,
): Promise<{ values: DialogValues; action?: string } | undefined> {
	return new Promise((resolve) => {
		const theme = getDialogTheme();
		openDialog(
			tui,
			{
				title: spec.title,
				message: spec.message,
				fields: spec.fields.map((field) => ({ id: field.id, field: buildField(field, theme) })),
				okLabel: spec.okLabel,
				cancelLabel: spec.cancelLabel,
				actions: spec.actions,
			},
			opts,
			resolve,
			track,
		);
	});
}

/** A menu as a single dialog field: optional filter line plus a select list. */
class MenuField implements DialogField {
	private readonly list: SelectList;
	private readonly filterInput: Input | undefined;
	private value: string;
	/** Set when a row action button submitted the menu instead of plain selection. */
	pendingAction: string | undefined;

	focused = false;
	onSubmitRequest?: () => void;
	onCancelRequest?: () => void;

	constructor(spec: MenuSpec, theme: DialogTheme) {
		this.value = spec.items[0]?.value ?? "";
		this.list = new SelectList(spec.items, spec.maxVisible ?? 10, theme.selectList);
		this.list.onSelect = (item) => {
			this.value = item.value;
			this.onSubmitRequest?.();
		};
		this.list.onAction = (item, actionId) => {
			this.value = item.value;
			this.pendingAction = actionId;
			this.onSubmitRequest?.();
		};
		this.list.onCancel = () => this.onCancelRequest?.();
		this.filterInput = spec.filterable ? new Input({ prompt: "> " }) : undefined;
	}

	getValue(): DialogFieldValue {
		return this.list.getSelectedItem()?.value ?? this.value;
	}

	handlesVerticalNavigation(): boolean {
		return true;
	}

	validate(): string | undefined {
		return undefined;
	}

	setError(_error: string | undefined): void {}

	handleInput(data: string): void {
		if (!this.filterInput) {
			this.list.handleInput(data);
			return;
		}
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
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (!this.filterInput) return this.list.handleMouse(event);
		if (event.y === 0) return { handled: true, focus: true };
		return this.list.handleMouse({ ...event, y: event.y - 1 });
	}

	invalidate(): void {
		this.list.invalidate();
		this.filterInput?.invalidate();
	}

	render(width: number): string[] {
		const lines = this.filterInput ? this.filterInput.render(width) : [];
		lines.push(...this.list.render(width));
		return lines;
	}
}

/** Show a menu from a spec. Resolves with the chosen value, or undefined on cancel/abort/timeout. */
export function showSpecMenu(
	tui: TUI,
	spec: MenuSpec,
	opts?: ExtensionUIDialogOptions,
	track?: Set<() => void>,
): Promise<string | undefined> {
	return showSpecMenuDetailed(tui, spec, opts, track).then((result) => result?.value);
}

/** Like showSpecMenu, but also reports which row action button (if any) was used. */
export function showSpecMenuDetailed(
	tui: TUI,
	spec: MenuSpec,
	opts?: ExtensionUIDialogOptions,
	track?: Set<() => void>,
): Promise<{ value: string; action?: string } | undefined> {
	return new Promise((resolve) => {
		const theme = getDialogTheme();
		const field = new MenuField(spec, theme);
		openDialog(
			tui,
			{
				title: spec.title,
				fields: [{ id: "menu", field }],
				hideButtons: true,
			},
			opts,
			(result) =>
				resolve(
					result === undefined
						? undefined
						: {
								value: String(result.values.menu ?? ""),
								...(field.pendingAction ? { action: field.pendingAction } : {}),
							},
				),
			track,
		);
	});
}
