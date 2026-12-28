/**
 * /settings as a standard overlay dialog.
 *
 * Hosts the existing SettingsList (search, value cycling, submenus, mouse)
 * as a single button-less dialog field, so settings use the same overlay
 * stack and chrome as extension dialogs: stackable, never replaces the
 * editor, focus restored on close. Changes apply immediately, exactly as
 * in the previous inline selector; Escape closes without rollback.
 */

import {
	Dialog,
	type DialogField,
	type DialogFieldValue,
	type OverlayHandle,
	type SettingsList,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { getDialogTheme } from "../theme/theme.ts";
import { createSettingsList, type SettingsCallbacks, type SettingsConfig } from "./settings-selector.ts";

/** Adapter: the settings list as a dialog field. Enter cycles/opens submenus inside the list. */
class SettingsListField implements DialogField {
	private readonly list: SettingsList;

	focused = false;
	onSubmitRequest?: () => void;
	onCancelRequest?: () => void;

	constructor(list: SettingsList) {
		this.list = list;
	}

	getValue(): DialogFieldValue {
		return "";
	}

	handlesVerticalNavigation(): boolean {
		return true;
	}

	validate(): string | undefined {
		return undefined;
	}

	setError(_error: string | undefined): void {}

	handleInput(data: string): void {
		this.list.handleInput(data);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return this.list.handleMouse(event);
	}

	invalidate(): void {
		this.list.invalidate();
	}

	render(width: number): string[] {
		return this.list.render(width);
	}
}

/** Show a settings-style list as a standard overlay dialog. Resolves when it closes. */
export function showSettingsListDialog(
	tui: TUI,
	title: string,
	createList: (onCancel: () => void) => SettingsList,
	track?: Set<() => void>,
): Promise<void> {
	return new Promise((resolve) => {
		let closed = false;
		let handle: OverlayHandle | undefined;

		const close = () => {
			if (closed) return;
			closed = true;
			track?.delete(dismiss);
			handle?.hide();
			resolve();
		};
		const dismiss = close;
		track?.add(dismiss);

		const list = createList(close);
		const dialog = new Dialog({
			title,
			fields: [{ id: "settings", field: new SettingsListField(list) }],
			theme: getDialogTheme(),
			hideButtons: true,
			maxContentRows: Math.max(3, tui.terminal.rows - 6),
			onCancel: close,
		});

		handle = tui.showOverlay(dialog, {
			width: Math.min(88, Math.max(40, tui.terminal.columns - 4)),
			minWidth: 40,
			anchor: "center",
			margin: 1,
		});
	});
}

/** Show the settings dialog. Resolves when it closes (Escape or track dismissal). */
export function showSettingsDialog(
	tui: TUI,
	config: SettingsConfig,
	callbacks: Omit<SettingsCallbacks, "onCancel">,
	track?: Set<() => void>,
): Promise<void> {
	return showSettingsListDialog(
		tui,
		"Settings",
		(onCancel) => createSettingsList(config, { ...callbacks, onCancel }),
		track,
	);
}
