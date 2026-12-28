/**
 * Per-profile settings override editor.
 *
 * Reuses the /settings item inventory (buildSettingsItems) but routes changes
 * into a draft override object instead of the global setters. Every scalar
 * item gains an "(inherit)" value; selecting it removes the override key so
 * the global/project value applies again. Changes are reported immediately
 * via onChange, mirroring the apply-immediately behavior of /settings.
 *
 * Cache warming and default project trust are intentionally not overridable:
 * their getters read global settings only (billing / trust decisions).
 */

import { SettingsList } from "@earendil-works/pi-tui";
import type { Settings } from "../../../core/settings-manager.ts";
import { getSettingsListTheme } from "../theme/theme.ts";
import {
	buildSettingsItems,
	SETTINGS_INHERIT_VALUE,
	type SettingsCallbacks,
	type SettingsConfig,
} from "./settings-selector.ts";

/** Item id -> settings key path written by the override editor. */
const OVERRIDE_PATHS: Record<string, readonly string[]> = {
	autocompact: ["compaction", "enabled"],
	"show-images": ["terminal", "showImages"],
	"image-width-cells": ["terminal", "imageWidthCells"],
	"auto-resize-images": ["images", "autoResize"],
	"block-images": ["images", "blockImages"],
	"skill-commands": ["enableSkillCommands"],
	"steering-mode": ["steeringMode"],
	"follow-up-mode": ["followUpMode"],
	transport: ["transport"],
	"http-idle-timeout": ["httpIdleTimeoutMs"],
	"hide-thinking": ["hideThinkingBlock"],
	"mermaid-rendering": ["markdown", "mermaid"],
	"cache-miss-notices": ["showCacheMissNotices"],
	"collapse-changelog": ["collapseChangelog"],
	"quiet-startup": ["quietStartup"],
	"double-escape-action": ["doubleEscapeAction"],
	"tree-filter-mode": ["treeFilterMode"],
	"show-hardware-cursor": ["showHardwareCursor"],
	"editor-padding": ["editorPaddingX"],
	"output-padding": ["outputPad"],
	"autocomplete-max-visible": ["autocompleteMaxVisible"],
	"clear-on-shrink": ["terminal", "clearOnShrink"],
	"terminal-progress": ["terminal", "showTerminalProgress"],
	"fullscreen-exit-output": ["fullscreenExitOutput"],
	"fullscreen-scrollbar": ["fullscreenScrollbar"],
	"fullscreen-copy-on-select": ["fullscreenCopyOnSelect"],
	theme: ["theme"],
	"warnings.anthropic-extra-usage": ["warnings", "anthropicExtraUsage"],
	"subagent-max-parallel": ["subagents", "maxParallel"],
	"subagent-cap-high": ["subagents", "maxParallelPerTier", "high"],
	"subagent-cap-mid": ["subagents", "maxParallelPerTier", "mid"],
	"subagent-cap-low": ["subagents", "maxParallelPerTier", "low"],
	"subagent-channel-budget": ["subagents", "channelBudget"],
};

const EXCLUDED_IDS = new Set(["cache-warming-mode", "default-project-trust"]);

function hasPath(root: Record<string, unknown>, path: readonly string[]): boolean {
	let current: unknown = root;
	for (const key of path) {
		if (typeof current !== "object" || current === null) return false;
		current = (current as Record<string, unknown>)[key];
	}
	return current !== undefined;
}

function setPath(root: Record<string, unknown>, path: readonly string[], value: unknown): void {
	let current = root;
	for (const key of path.slice(0, -1)) {
		const next = current[key];
		if (typeof next !== "object" || next === null || Array.isArray(next)) {
			current[key] = {};
		}
		current = current[key] as Record<string, unknown>;
	}
	current[path[path.length - 1]!] = value;
}

/** Delete the leaf, then prune parent objects left empty. */
function deletePath(root: Record<string, unknown>, path: readonly string[]): void {
	const chain: Record<string, unknown>[] = [root];
	let current = root;
	for (const key of path.slice(0, -1)) {
		const next = current[key];
		if (typeof next !== "object" || next === null) return;
		current = next as Record<string, unknown>;
		chain.push(current);
	}
	delete current[path[path.length - 1]!];
	for (let i = chain.length - 1; i > 0; i--) {
		if (Object.keys(chain[i]!).length > 0) break;
		delete chain[i - 1]![path[i - 1]!];
	}
}

export interface ProfileOverridesListOptions {
	/** Display config built from base settings merged with the current draft. */
	config: SettingsConfig;
	/** Draft override object; mutated in place as the user edits. */
	overrides: Partial<Settings>;
	/** Called after every edit; persist the draft and apply it when the profile is active. */
	onChange: () => void;
	onCancel: () => void;
	/** Optional live theme preview while browsing the theme submenu. */
	onThemePreview?: (theme: string) => void;
}

export function createProfileOverridesList(options: ProfileOverridesListOptions): SettingsList {
	const draft = options.overrides as Record<string, unknown>;
	const write = (path: readonly string[], value: unknown): void => {
		setPath(draft, path, value);
		options.onChange();
	};

	const callbacks: SettingsCallbacks = {
		onAutoCompactChange: (enabled) => write(OVERRIDE_PATHS.autocompact!, enabled),
		onShowImagesChange: (enabled) => write(OVERRIDE_PATHS["show-images"]!, enabled),
		onImageWidthCellsChange: (width) => write(OVERRIDE_PATHS["image-width-cells"]!, width),
		onAutoResizeImagesChange: (enabled) => write(OVERRIDE_PATHS["auto-resize-images"]!, enabled),
		onBlockImagesChange: (blocked) => write(OVERRIDE_PATHS["block-images"]!, blocked),
		onEnableSkillCommandsChange: (enabled) => write(OVERRIDE_PATHS["skill-commands"]!, enabled),
		onSteeringModeChange: (mode) => write(OVERRIDE_PATHS["steering-mode"]!, mode),
		onFollowUpModeChange: (mode) => write(OVERRIDE_PATHS["follow-up-mode"]!, mode),
		onTransportChange: (transport) => write(OVERRIDE_PATHS.transport!, transport),
		onHttpIdleTimeoutMsChange: (timeoutMs) => write(OVERRIDE_PATHS["http-idle-timeout"]!, timeoutMs),
		onCacheWarmingModeChange: () => {}, // excluded: global-only setting
		onModelThinkingLevelChange: (provider, modelId, level) => {
			const levels = { ...((draft.modelThinkingLevels as Record<string, unknown>) ?? {}) };
			levels[`${provider}/${modelId}`] = level;
			write(["modelThinkingLevels"], levels);
		},
		onModelThinkingLevelRemove: (provider, modelId) => {
			const levels = { ...((draft.modelThinkingLevels as Record<string, unknown>) ?? {}) };
			delete levels[`${provider}/${modelId}`];
			if (Object.keys(levels).length === 0) {
				deletePath(draft, ["modelThinkingLevels"]);
				options.onChange();
			} else {
				write(["modelThinkingLevels"], levels);
			}
		},
		onThemeChange: (theme) => write(OVERRIDE_PATHS.theme!, theme),
		onThemePreview: options.onThemePreview,
		onHideThinkingBlockChange: (hidden) => write(OVERRIDE_PATHS["hide-thinking"]!, hidden),
		onMermaidRenderingModeChange: (mode) => write(OVERRIDE_PATHS["mermaid-rendering"]!, mode),
		onShowCacheMissNoticesChange: (shown) => write(OVERRIDE_PATHS["cache-miss-notices"]!, shown),
		onCollapseChangelogChange: (collapsed) => write(OVERRIDE_PATHS["collapse-changelog"]!, collapsed),
		onDoubleEscapeActionChange: (action) => write(OVERRIDE_PATHS["double-escape-action"]!, action),
		onTreeFilterModeChange: (mode) => write(OVERRIDE_PATHS["tree-filter-mode"]!, mode),
		onShowHardwareCursorChange: (enabled) => write(OVERRIDE_PATHS["show-hardware-cursor"]!, enabled),
		onEditorPaddingXChange: (padding) => write(OVERRIDE_PATHS["editor-padding"]!, padding),
		onOutputPadChange: (padding) => write(OVERRIDE_PATHS["output-padding"]!, padding),
		onAutocompleteMaxVisibleChange: (maxVisible) => write(OVERRIDE_PATHS["autocomplete-max-visible"]!, maxVisible),
		onSubagentMaxParallelChange: (maxParallel) => write(OVERRIDE_PATHS["subagent-max-parallel"]!, maxParallel),
		onSubagentTierCapChange: (tier, cap) => write(OVERRIDE_PATHS[`subagent-cap-${tier}`]!, cap),
		onSubagentChannelBudgetChange: (budget) => write(OVERRIDE_PATHS["subagent-channel-budget"]!, budget),
		onQuietStartupChange: (enabled) => write(OVERRIDE_PATHS["quiet-startup"]!, enabled),
		onDefaultProjectTrustChange: () => {}, // excluded: global-only setting
		onClearOnShrinkChange: (enabled) => write(OVERRIDE_PATHS["clear-on-shrink"]!, enabled),
		onShowTerminalProgressChange: (enabled) => write(OVERRIDE_PATHS["terminal-progress"]!, enabled),
		onFullscreenExitOutputChange: (output) => write(OVERRIDE_PATHS["fullscreen-exit-output"]!, output),
		onFullscreenScrollbarChange: (mode) => write(OVERRIDE_PATHS["fullscreen-scrollbar"]!, mode),
		onFullscreenCopyOnSelectChange: (enabled) => write(OVERRIDE_PATHS["fullscreen-copy-on-select"]!, enabled),
		onWarningsChange: (warnings) => write(["warnings"], warnings),
		onCancel: options.onCancel,
	};

	const { items, dispatch } = buildSettingsItems(options.config, callbacks, { allowInherit: true });
	const editable = items.filter((item) => !EXCLUDED_IDS.has(item.id));

	// Replace the warnings submenu with a flat inheritable toggle (one warning today).
	const warningsIndex = editable.findIndex((item) => item.id === "warnings");
	if (warningsIndex !== -1) {
		const warnings = draft.warnings as { anthropicExtraUsage?: boolean } | undefined;
		editable[warningsIndex] = {
			id: "warnings.anthropic-extra-usage",
			label: "Anthropic extra usage warning",
			description: "Warn when Anthropic subscription auth may use paid extra usage",
			currentValue:
				typeof warnings?.anthropicExtraUsage === "boolean"
					? String(warnings.anthropicExtraUsage)
					: SETTINGS_INHERIT_VALUE,
			values: [SETTINGS_INHERIT_VALUE, "true", "false"],
		};
	}

	for (const item of editable) {
		const path = OVERRIDE_PATHS[item.id];
		if (!path || !item.values) continue;
		item.values = [SETTINGS_INHERIT_VALUE, ...item.values.filter((value) => value !== SETTINGS_INHERIT_VALUE)];
		if (!hasPath(draft, path)) {
			item.currentValue = SETTINGS_INHERIT_VALUE;
		}
	}

	const onChange = (id: string, newValue: string): void => {
		const path = OVERRIDE_PATHS[id];
		if (newValue === SETTINGS_INHERIT_VALUE && path) {
			deletePath(draft, path);
			options.onChange();
			return;
		}
		if (id === "warnings.anthropic-extra-usage") {
			write(OVERRIDE_PATHS[id]!, newValue === "true");
			return;
		}
		dispatch(id, newValue);
	};

	return new SettingsList(editable, 10, getSettingsListTheme(), onChange, options.onCancel, { enableSearch: true });
}
