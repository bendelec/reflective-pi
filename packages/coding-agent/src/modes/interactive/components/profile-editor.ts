/**
 * Model profile picker and editor built on the serializable dialog specs
 * (showSpecMenuDetailed/showSpecDialogDetailed).
 *
 * The picker optimizes for the common case: Enter or click activates a
 * profile directly. Each row has an "Edit" button (mouse click or the
 * tui.select.action key) opening the edit dialog, which also hosts the
 * settings-override editor and deletion.
 *
 * All persistence and activation go through the injected deps so the editor
 * stays testable and independent of the session/settings plumbing.
 */

import type { TUI } from "@earendil-works/pi-tui";
import type { DialogSelectOption } from "../../../core/extensions/types.ts";
import { MODEL_TIERS, type ModelProfile } from "../../../core/model-profiles.ts";
import { showSpecDialog, showSpecDialogDetailed, showSpecMenuDetailed } from "./extension-dialog.ts";

export interface ProfileEditorDeps {
	getProfiles(): Readonly<Record<string, ModelProfile>>;
	getActiveProfile(): string | undefined;
	/** Selectable provider/model references, sorted. */
	getModelOptions(): DialogSelectOption[];
	saveProfiles(profiles: Record<string, ModelProfile>): void;
	activateProfile(name: string): Promise<void>;
	/** Open the per-profile settings override editor for the named profile. */
	editSettingsOverrides(name: string): Promise<void>;
	showStatus(message: string): void;
	showError(message: string): void;
}

/** Sentinel menu value that cannot collide with a profile name (names exclude control chars). */
const NEW_PROFILE = "\0new";

const NAME_PATTERN = "^[A-Za-z0-9._-]+$";

/** Edit or create a profile. Resolves with the saved name, or undefined on cancel/delete. */
async function editProfile(
	tui: TUI,
	deps: ProfileEditorDeps,
	original: string | undefined,
): Promise<string | undefined> {
	const options = deps.getModelOptions();
	const existing = original !== undefined ? deps.getProfiles()[original] : undefined;
	const settingsOverrides = existing?.settings;
	let name = original ?? "";
	let tiers: ModelProfile = existing ?? {
		high: options[0]?.value ?? "",
		mid: options[0]?.value ?? "",
		low: options[0]?.value ?? "",
	};

	for (;;) {
		const result = await showSpecDialogDetailed(tui, {
			title: original === undefined ? "New model profile" : `Edit profile "${original}"`,
			fields: [
				{
					type: "text",
					id: "name",
					label: "Name",
					value: name,
					required: true,
					pattern: NAME_PATTERN,
					patternError: "Use letters, digits, '.', '-', '_'",
				},
				...MODEL_TIERS.map((tier) => ({
					type: "select" as const,
					id: tier,
					label: `Tier: ${tier}`,
					options,
					value: tiers[tier],
					required: true,
					filterable: true,
					maxVisible: 8,
				})),
			],
			okLabel: "Save",
			...(original !== undefined
				? {
						actions: [
							{ id: "overrides", label: "Settings overrides…" },
							{ id: "delete", label: "Delete…" },
						],
					}
				: {}),
		});
		if (result === undefined) return undefined;
		const { values, action } = result;

		if (action === "delete") {
			const isActive = original === deps.getActiveProfile();
			const confirmed = await showSpecDialog(tui, {
				title: `Delete profile "${original}"?`,
				message: isActive
					? "This profile is active in this session; tier switching will fail until another profile is selected."
					: undefined,
				fields: [],
				okLabel: "Delete",
			});
			if (confirmed === undefined) {
				name = String(values.name);
				tiers = { high: String(values.high), mid: String(values.mid), low: String(values.low) };
				continue;
			}
			const next = { ...deps.getProfiles() };
			delete next[original!];
			deps.saveProfiles(next);
			deps.showStatus(`Profile "${original}" deleted.${isActive ? " Select another profile." : ""}`);
			return undefined;
		}

		const newName = String(values.name).trim();
		if (newName !== original && Object.hasOwn(deps.getProfiles(), newName)) {
			deps.showError(`Profile "${newName}" already exists.`);
			name = newName;
			tiers = { high: String(values.high), mid: String(values.mid), low: String(values.low) };
			continue;
		}

		const next = { ...deps.getProfiles() };
		if (original !== undefined && original !== newName) delete next[original];
		next[newName] = {
			high: String(values.high),
			mid: String(values.mid),
			low: String(values.low),
			...(settingsOverrides !== undefined ? { settings: settingsOverrides } : {}),
		};
		deps.saveProfiles(next);

		// Renaming the active profile keeps it active under the new name.
		if (original !== undefined && original !== newName && deps.getActiveProfile() === original) {
			try {
				await deps.activateProfile(newName);
			} catch (error) {
				deps.showError(error instanceof Error ? error.message : String(error));
			}
		}

		if (action === "overrides") {
			await deps.editSettingsOverrides(newName);
		}
		return newName;
	}
}

/** Open the profile picker. Resolves when a profile is activated or the user cancels. */
export async function showProfileEditor(tui: TUI, deps: ProfileEditorDeps): Promise<void> {
	for (;;) {
		const profiles = deps.getProfiles();
		const active = deps.getActiveProfile();
		const items: DialogSelectOption[] = Object.keys(profiles)
			.sort()
			.map((name) => ({
				value: name,
				label: name === active ? `${name} (active)` : name,
				description: MODEL_TIERS.map((tier) => `${tier}: ${profiles[name]![tier]}`).join("  "),
				actions: [{ id: "edit", label: "Edit" }],
			}));
		items.push({ value: NEW_PROFILE, label: "New profile…" });

		const choice = await showSpecMenuDetailed(tui, {
			title: "Model profiles",
			items,
			filterable: true,
			maxVisible: 10,
		});
		if (choice === undefined) return;

		if (choice.action === "edit" || choice.value === NEW_PROFILE) {
			const target = choice.action === "edit" ? choice.value : undefined;
			const saved = await editProfile(tui, deps, target);
			if (saved !== undefined) deps.showStatus(`Profile "${saved}" saved.`);
			continue;
		}

		try {
			await deps.activateProfile(choice.value);
		} catch (error) {
			deps.showError(error instanceof Error ? error.message : String(error));
			continue;
		}
		return;
	}
}
