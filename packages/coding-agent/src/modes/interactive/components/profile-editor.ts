/**
 * Model profile editor: menu-driven create/edit/rename/delete/activate flows
 * built on the serializable dialog specs (showSpecMenu/showSpecDialog).
 *
 * All persistence and activation go through the injected deps so the editor
 * stays testable and independent of the session/settings plumbing.
 */

import type { TUI } from "@earendil-works/pi-tui";
import type { DialogSelectOption, DialogValues } from "../../../core/extensions/types.ts";
import { MODEL_TIERS, type ModelProfile } from "../../../core/model-profiles.ts";
import { showSpecDialog, showSpecMenu } from "./extension-dialog.ts";

export interface ProfileEditorDeps {
	getProfiles(): Readonly<Record<string, ModelProfile>>;
	getActiveProfile(): string | undefined;
	/** Selectable provider/model references, sorted. */
	getModelOptions(): DialogSelectOption[];
	saveProfiles(profiles: Record<string, ModelProfile>): void;
	activateProfile(name: string): Promise<void>;
	showStatus(message: string): void;
	showError(message: string): void;
}

/** Sentinel menu value that cannot collide with a profile name (names exclude control chars). */
const NEW_PROFILE = "\0new";

const NAME_PATTERN = "^[A-Za-z0-9._-]+$";

/** Edit or create a profile. Resolves with the saved name, or undefined on cancel. */
async function editProfile(
	tui: TUI,
	deps: ProfileEditorDeps,
	original: string | undefined,
): Promise<string | undefined> {
	const profiles = deps.getProfiles();
	const options = deps.getModelOptions();
	const existing = original !== undefined ? profiles[original] : undefined;
	let name = original ?? "";
	let tiers: ModelProfile = existing ?? {
		high: options[0]?.value ?? "",
		mid: options[0]?.value ?? "",
		low: options[0]?.value ?? "",
	};

	for (;;) {
		const values: DialogValues | undefined = await showSpecDialog(tui, {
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
		});
		if (values === undefined) return undefined;

		const newName = String(values.name).trim();
		if (newName !== original && Object.hasOwn(profiles, newName)) {
			deps.showError(`Profile "${newName}" already exists.`);
			name = newName;
			tiers = { high: String(values.high), mid: String(values.mid), low: String(values.low) };
			continue;
		}

		const next = { ...profiles };
		if (original !== undefined && original !== newName) delete next[original];
		next[newName] = { high: String(values.high), mid: String(values.mid), low: String(values.low) };
		deps.saveProfiles(next);

		// Renaming the active profile keeps it active under the new name.
		if (original !== undefined && original !== newName && deps.getActiveProfile() === original) {
			try {
				await deps.activateProfile(newName);
			} catch (error) {
				deps.showError(error instanceof Error ? error.message : String(error));
			}
		}
		return newName;
	}
}

/** Open the profile editor. Resolves when the user leaves the menus. */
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
			}));
		items.push({ value: NEW_PROFILE, label: "New profile…" });

		const choice = await showSpecMenu(tui, { title: "Model profiles", items, filterable: true, maxVisible: 10 });
		if (choice === undefined) return;

		if (choice === NEW_PROFILE) {
			const saved = await editProfile(tui, deps, undefined);
			if (saved !== undefined) deps.showStatus(`Profile "${saved}" saved. Activate with /model-profile ${saved}.`);
			continue;
		}

		const action = await showSpecMenu(tui, {
			title: `Profile "${choice}"`,
			items: [
				{ value: "activate", label: "Activate" },
				{ value: "edit", label: "Edit…" },
				{ value: "delete", label: "Delete…" },
			],
		});
		if (action === undefined) continue;

		if (action === "activate") {
			try {
				await deps.activateProfile(choice);
			} catch (error) {
				deps.showError(error instanceof Error ? error.message : String(error));
				continue;
			}
			return;
		}

		if (action === "edit") {
			const saved = await editProfile(tui, deps, choice);
			if (saved !== undefined) deps.showStatus(`Profile "${saved}" saved.`);
			continue;
		}

		const isActive = choice === active;
		const confirmed = await showSpecDialog(tui, {
			title: `Delete profile "${choice}"?`,
			message: isActive
				? "This profile is active in this session; tier switching will fail until another profile is selected."
				: undefined,
			fields: [],
			okLabel: "Delete",
		});
		if (confirmed === undefined) continue;
		const next = { ...profiles };
		delete next[choice];
		deps.saveProfiles(next);
		deps.showStatus(`Profile "${choice}" deleted.${isActive ? " Select another profile with /model-profile." : ""}`);
	}
}
