/**
 * Serializable dialog and menu specifications for extension UI.
 *
 * These types are plain data: no functions, no terminal-specific types. The
 * same spec is rendered as an overlay dialog in interactive mode, forwarded
 * verbatim over RPC, and can be rendered by other frontends (e.g. a future
 * VS Code webview). Dynamic behavior is expressed by re-opening a dialog with
 * an updated spec, not by callbacks inside the spec.
 *
 * This file must not import from the TUI package or any runtime module.
 */

/** One option in a select field or menu. */
export interface DialogSelectOption {
	value: string;
	label: string;
	description?: string;
	/** Optional action buttons rendered at the right end of the row (e.g. "Edit"). */
	actions?: Array<{ id: string; label: string }>;
}

/**
 * A dialog field. Validation is declarative so specs stay serializable:
 * - text: `required` (non-empty after trim), `minLength`, `pattern` (regex source).
 * - select: `required` (a non-empty value must be selected).
 * - toggle: `requiredTrue` (must be checked, e.g. for consent).
 */
export type DialogFieldSpec =
	| {
			type: "text";
			id: string;
			label: string;
			value?: string;
			placeholder?: string;
			required?: boolean;
			minLength?: number;
			/** Regex source tested against the value. */
			pattern?: string;
			/** Error message shown when `pattern` does not match. Defaults to "Invalid format". */
			patternError?: string;
	  }
	| {
			type: "select";
			id: string;
			label: string;
			options: DialogSelectOption[];
			value?: string;
			required?: boolean;
			/** Maximum visible rows in the open dropdown. */
			maxVisible?: number;
			/** Show a filter input in the open dropdown; typing fuzzy-matches options by value or label. */
			filterable?: boolean;
	  }
	| {
			type: "toggle";
			id: string;
			label: string;
			value?: boolean;
			requiredTrue?: boolean;
	  };

/** A modal dialog with fields and OK/Cancel buttons. */
export interface DialogSpec {
	title: string;
	/** Optional message text shown above the fields. */
	message?: string;
	fields: DialogFieldSpec[];
	okLabel?: string;
	cancelLabel?: string;
	/** Extra action buttons above OK/Cancel; activating one validates, then reports its id with the values. */
	actions?: Array<{ id: string; label: string }>;
}

/** A menu: a titled list of options; choosing one resolves its value. */
export interface MenuSpec {
	title: string;
	items: DialogSelectOption[];
	/** Maximum visible rows before the list scrolls. */
	maxVisible?: number;
	/** Show a filter input line; typing fuzzy-matches items by value or label. */
	filterable?: boolean;
}

/** Result values of a submitted dialog, keyed by field id. */
export type DialogValues = Record<string, string | boolean>;
