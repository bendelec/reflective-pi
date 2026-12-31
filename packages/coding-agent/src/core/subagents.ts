/**
 * Core subagent service: async-only delegation to child processes running
 * named prompt templates.
 *
 * Admission is queue-based, never a silent rejection: a spawn always creates
 * a job; running it is gated by a global parallel cap AND per-tier caps.
 * Waiters are admitted FIFO (first admissible, so a blocked high-tier job
 * does not block an admissible mid-tier job behind it). Every spawn result
 * and the periodic status injection report occupancy, queue position, and
 * the reason a job is waiting, so the model always has the full picture.
 *
 * Children are separate processes running the same executable in JSON mode
 * with a restricted environment (--no-extensions plus the provider extension
 * registered in the parent, and the sampling child extension when template
 * sampling is configured). Provider-extension pass-through is an interim
 * mechanism until dynamic model discovery moves into core.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { ToolDefinition } from "./extensions/types.ts";
import { isModelTier, type ModelTier } from "./model-profiles.ts";
import type { PeerChannelService } from "./peer-channels.ts";
import type { PromptTemplate } from "./prompt-templates.ts";
import { SubagentActivity } from "./subagent-activity.ts";

export const DEFAULT_SUBAGENT_MAX_PARALLEL = 2;
export const SUBAGENT_MAX_DEPTH = 2;
/** Env var carrying the child's delegation depth (children at MAX_DEPTH get no tools). */
export const SUBAGENT_DEPTH_ENV = "PI_SUBAGENT_DEPTH";
/** Env var carrying the spawning session's id; the child arms a channel back to it. */
export const SUBAGENT_PARENT_ENV = "PI_SUBAGENT_PARENT_ID";
/** Env var carrying the shared parent<->child message budget for this job. */
export const SUBAGENT_CHANNEL_BUDGET_ENV = "PI_SUBAGENT_CHANNEL_BUDGET";
/** Env var read by the workspace sampling-child extension; name kept for compatibility. */
export const TEMPLATE_SAMPLING_ENV = "PI_WORKSPACE_TEMPLATE_SAMPLING";
/** Default total messages per job across BOTH directions; 0 disables the channel. */
export const DEFAULT_SUBAGENT_CHANNEL_BUDGET = 10;
/** Job channels are closed explicitly on job end; the TTL is only a crash safety net. */
export const SUBAGENT_CHANNEL_TTL_MINUTES = 24 * 60;
const CHANNEL_ARM_TIMEOUT_MS = 10_000;
const CHANNEL_ARM_RETRY_MS = 150;

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface SubagentSettings {
	/** Global cap on concurrently running subagents (all tiers combined). Default 2. */
	maxParallel?: number;
	/** Optional per-tier caps. null or absent = unlimited within the global cap. */
	maxParallelPerTier?: Partial<Record<ModelTier, number | null>>;
	/** Total parent<->child messages per job (both directions). Default 10; 0 disables. */
	channelBudget?: number;
}

export type SubagentJobState =
	| "queued"
	| "running"
	| "cancelling"
	| "completed"
	| "failed"
	| "cancelled"
	| "delivery_failed";

export interface SubagentJob {
	readonly id: string;
	readonly prompt: string;
	readonly model: string;
	readonly tier: ModelTier;
	state: SubagentJobState;
	readonly controller: AbortController;
	readonly activity: SubagentActivity;
	startedAt: number;
	result?: string;
	/** Child session id once the parent<->child channel is armed. */
	channelPeerId?: string;
}

/** Read-only job info for the live viewer. */
export interface SubagentViewInfo {
	readonly id: string;
	readonly prompt: string;
	readonly model: string;
	readonly state: string;
	readonly startedAt: number;
}

export interface SubagentStatusMessage {
	customType: string;
	content: string;
	display: boolean;
	details?: Record<string, unknown>;
}

export interface SubagentServiceDeps {
	cwd: string;
	/** Effective settings.subagents (profile overlays already applied). */
	getSettings: () => SubagentSettings | undefined;
	getTemplates: () => readonly PromptTemplate[];
	getParentModel: () => string | undefined;
	getThinkingLevel: () => ThinkingLevel | undefined;
	/** Resolve a tier via the active model profile; throws when unavailable. */
	resolveTier: (tier: ModelTier) => { provider: string; id: string };
	/** Tier of an explicit model reference: matching tier of the active profile, else mid. */
	tierForModel: (modelRef: string) => ModelTier;
	findModel: (provider: string, id: string) => { api: string } | undefined;
	/** Extension entry path that registered this provider in the parent, if any. */
	getProviderExtensionPath: (provider: string) => string | undefined;
	sendCustomMessage: (
		message: SubagentStatusMessage,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	) => Promise<void>;
	/** Notify the UI that job occupancy changed (status line refresh). */
	onJobsChanged?: () => void;
	/** The session's peer-channel service; enables automatic parent<->child channels. */
	getPeerChannels?: () => PeerChannelService | undefined;
	/** Test override for the channel readiness deadline. */
	channelArmTimeoutMs?: number;
	/** Test override; production resolves the running executable. */
	executable?: string;
}

export type SubagentSpawnResult =
	| { ok: true; job: SubagentJob; admission: string }
	| { ok: false; error: string; code: string };

// ── Sampling (ported from the workspace extension; openai-completions only) ──

type SamplingField =
	| "temperature"
	| "top_p"
	| "top_k"
	| "frequency_penalty"
	| "presence_penalty"
	| "repetition_penalty";
export type SamplingSettings = Partial<Record<SamplingField, number>>;
const SAMPLING_FIELDS: readonly SamplingField[] = [
	"temperature",
	"top_p",
	"top_k",
	"frequency_penalty",
	"presence_penalty",
	"repetition_penalty",
];

function samplingValid(field: SamplingField, value: number): boolean {
	if (!Number.isFinite(value)) return false;
	if (field === "top_k") return Number.isSafeInteger(value) && value >= 0;
	if (field === "top_p") return value > 0 && value <= 1;
	if (field === "frequency_penalty") return value >= -2 && value <= 2;
	if (field === "presence_penalty") return value >= -2 && value <= 2;
	if (field === "repetition_penalty") return value > 0 && value <= 2;
	return value >= 0 && value <= 2;
}

function samplingRange(field: SamplingField): string {
	if (field === "top_k") return "an integer >= 0";
	if (field === "top_p") return "a number > 0 and <= 1";
	if (field === "frequency_penalty") return "a number from -2 to 2";
	if (field === "presence_penalty") return "a number from -2 to 2 (0 = neutral)";
	if (field === "repetition_penalty") return "a number > 0 and <= 2 (1 = neutral)";
	return "a number from 0 to 2";
}

/** Accept scalar numeric frontmatter; never silently ignore a misspelled or invalid value. */
export function parseTemplateSampling(
	frontmatter: Record<string, unknown>,
	path: string,
): SamplingSettings | undefined {
	const settings: SamplingSettings = {};
	for (const field of SAMPLING_FIELDS) {
		const raw = frontmatter[field];
		if (raw === undefined) continue;
		const value = typeof raw === "number" ? raw : Number(String(raw).trim());
		if (typeof raw === "boolean" || !samplingValid(field, value)) {
			throw new Error(`Invalid ${field} "${String(raw)}" in ${path}: expected ${samplingRange(field)}.`);
		}
		settings[field] = value;
	}
	return SAMPLING_FIELDS.some((field) => settings[field] !== undefined) ? settings : undefined;
}

// ── Executable resolution (ported from the workspace extension) ────────────

/**
 * Run children with the same executable as their parent.
 *
 * Candidate chain: PI_EXECUTABLE, argv[1], /proc/self/exe (readlink resolves
 * bun-compiled builds whose argv[1] is a virtual $bunfs path; a " (deleted)"
 * suffix after a relink is dropped because the path then holds the new
 * binary), argv[0]. Fallback "pi" via PATH.
 */
function parentExecutable(): string {
	const candidates = [process.env.PI_EXECUTABLE, process.argv[1], "/proc/self/exe", process.argv[0]];
	for (const candidate of candidates) {
		if (!candidate || candidate.includes("$bunfs")) continue;
		try {
			let resolved = candidate === "/proc/self/exe" ? readlinkSync(candidate) : candidate;
			if (resolved.endsWith(" (deleted)")) resolved = resolved.slice(0, -10);
			if (existsSync(resolved)) return resolved;
		} catch {
			// unreadable or nonexistent — try the next candidate
		}
	}
	const last = process.env.PI_EXECUTABLE || process.argv[1] || process.argv[0];
	if (last && !last.includes("$bunfs") && existsSync(last)) return last;
	return "pi";
}

// ── Frontmatter validation helpers ─────────────────────────────────────────

function frontmatterString(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	return String(value).trim();
}

function parseThinkingLevel(value: unknown, path: string): ThinkingLevel | undefined {
	const raw = frontmatterString(value);
	if (!raw) return undefined;
	const level = raw.toLowerCase() as ThinkingLevel;
	if (THINKING_LEVELS.includes(level)) return level;
	throw new Error(`Invalid thinking level "${raw}" in ${path}. Use: ${THINKING_LEVELS.join(", ")}.`);
}

function parseModelTier(value: unknown, path: string): ModelTier | undefined {
	const raw = frontmatterString(value);
	if (raw === undefined || raw === "") return undefined;
	const tier = raw.toLowerCase();
	if (isModelTier(tier)) return tier;
	throw new Error(`Invalid model tier "${raw}" in ${path}. Use: high, mid, or low.`);
}

// ── Child process execution ────────────────────────────────────────────────

interface ChildRunResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	killed: boolean;
}

function runChild(
	executable: string,
	model: string,
	thinking: ThinkingLevel | undefined,
	sampling: SamplingSettings | undefined,
	providerExtension: string | undefined,
	samplingExtension: string | undefined,
	promptBody: string,
	task: string,
	cwd: string,
	depth: number,
	extraEnv: Record<string, string> | undefined,
	signal: AbortSignal,
	activity: SubagentActivity,
): Promise<ChildRunResult> {
	return new Promise((resolve) => {
		const args: string[] = [
			"--model",
			model,
			...(thinking ? ["--thinking", thinking] : []),
			"--system-prompt",
			promptBody,
			"--no-extensions",
			"--mode",
			"json",
			task,
		];

		// Provider/sampling extensions must come before --no-extensions.
		const noExtIdx = args.indexOf("--no-extensions");
		const extraExtensions = [providerExtension, samplingExtension].filter((path): path is string => !!path);
		for (const extension of extraExtensions.reverse()) {
			args.splice(noExtIdx, 0, "--extension", extension);
		}

		const env: NodeJS.ProcessEnv = { ...process.env, [SUBAGENT_DEPTH_ENV]: String(depth), ...extraEnv };
		// A child that delegates again must not inherit its parent's prompt settings.
		delete env[TEMPLATE_SAMPLING_ENV];
		if (sampling) env[TEMPLATE_SAMPLING_ENV] = JSON.stringify(sampling);

		const child = spawn(executable, args, {
			cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
			detached: process.platform !== "win32",
		});

		let stderr = "";
		let killed = false;
		let closed = false;
		let spawnError: string | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		child.stdout.on("data", (chunk: Buffer) => activity.pushChunk(chunk));
		child.stderr.on("data", (chunk: Buffer) => {
			const text = chunk.toString();
			stderr += text;
			activity.addDiagnostic(text);
		});

		const killProcess = (sig: NodeJS.Signals) => {
			if (!child.pid) return;
			try {
				if (process.platform === "win32") child.kill(sig);
				else process.kill(-child.pid, sig);
			} catch {
				// Process already exited.
			}
		};
		const abort = () => {
			if (killed || closed) return;
			killed = true;
			killProcess("SIGTERM");
			killTimer = setTimeout(() => {
				if (!closed) killProcess("SIGKILL");
			}, 3000);
			killTimer.unref();
		};

		child.on("error", (err) => {
			spawnError = `Failed to spawn subagent: ${err.message}`;
		});
		child.on("close", (code) => {
			closed = true;
			if (killTimer) clearTimeout(killTimer);
			signal.removeEventListener("abort", abort);
			activity.end();
			const streamError = activity.errorText;
			const exitCode = code ?? (killed ? 130 : 1);
			resolve({
				stdout: activity.finalText.trim(),
				stderr: [spawnError ?? stderr.trim(), streamError].filter(Boolean).join("\n"),
				exitCode: exitCode === 0 && streamError ? 1 : exitCode,
				killed,
			});
		});

		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
	});
}

// ── Service ────────────────────────────────────────────────────────────────

interface PreparedTask {
	template: PromptTemplate;
	model: string;
	tier: ModelTier;
	thinking: ThinkingLevel | undefined;
	sampling: SamplingSettings | undefined;
	promptBody: string;
	task: string;
}

export class SubagentService {
	private readonly jobs = new Map<string, SubagentJob>();
	private readonly depth: number;
	private readonly executable: string;
	private readonly deps: SubagentServiceDeps;
	private disposed = false;

	constructor(deps: SubagentServiceDeps, depth: number) {
		this.deps = deps;
		this.depth = depth;
		// Resolve once: a binary relink while this session runs breaks lazy
		// re-derivation (/proc/self/exe gains " (deleted)", bun falls back to
		// $bunfs). The captured value keeps pointing at the real install path.
		this.executable = deps.executable ?? parentExecutable();
	}

	get delegationDepth(): number {
		return this.depth;
	}

	list(): SubagentJob[] {
		return [...this.jobs.values()];
	}

	get(id: string): SubagentJob | undefined {
		return this.jobs.get(id);
	}

	private caps(): { global: number; perTier: Record<ModelTier, number> } {
		const settings = this.deps.getSettings();
		const global =
			typeof settings?.maxParallel === "number" &&
			Number.isSafeInteger(settings.maxParallel) &&
			settings.maxParallel > 0
				? settings.maxParallel
				: DEFAULT_SUBAGENT_MAX_PARALLEL;
		const perTier: Record<ModelTier, number> = { high: Infinity, mid: Infinity, low: Infinity };
		for (const tier of ["high", "mid", "low"] as const) {
			const value = settings?.maxParallelPerTier?.[tier];
			if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) perTier[tier] = value;
		}
		return { global, perTier };
	}

	private runningJobs(): SubagentJob[] {
		return [...this.jobs.values()].filter((job) => job.state === "running" || job.state === "cancelling");
	}

	private occupancy(): { global: number; perTier: Record<ModelTier, number> } {
		const running = this.runningJobs();
		const perTier: Record<ModelTier, number> = { high: 0, mid: 0, low: 0 };
		for (const job of running) perTier[job.tier]++;
		return { global: running.length, perTier };
	}

	private capLabel(cap: number): string {
		return cap === Infinity ? "unlimited" : String(cap);
	}

	/** Total per-job message budget across both directions; 0 disables the channel. */
	private channelBudget(): number {
		const value = this.deps.getSettings()?.channelBudget;
		if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
		return DEFAULT_SUBAGENT_CHANNEL_BUDGET;
	}

	/**
	 * Arm the parent side of the parent<->child channel once the child's session
	 * id is known and its socket responds. The child arms its side from env at
	 * startup, so open() finds an armed peer and no human accept is involved.
	 * Readiness failure is non-fatal: the job runs without a channel.
	 */
	private async armChildChannel(job: SubagentJob, budget: number, state: { stopped: boolean }): Promise<void> {
		const peerChannels = this.deps.getPeerChannels?.();
		if (!peerChannels) return;
		const deadline = Date.now() + (this.deps.channelArmTimeoutMs ?? CHANNEL_ARM_TIMEOUT_MS);
		let attempted: string | undefined;
		try {
			while (!state.stopped && !job.controller.signal.aborted && Date.now() < deadline) {
				const childId = job.activity.sessionId;
				if (childId) {
					attempted = childId;
					const result = await peerChannels.open(childId, SUBAGENT_CHANNEL_TTL_MINUTES, budget, {
						sharedBudget: true,
					});
					if (state.stopped || job.controller.signal.aborted) return;
					if (result.ok && result.peerOpen) {
						job.channelPeerId = childId;
						job.activity.addStatus(`Parent channel open (shared budget ${budget})`);
						this.deps.onJobsChanged?.();
						return;
					}
				}
				await new Promise((resolve) => setTimeout(resolve, CHANNEL_ARM_RETRY_MS));
			}
			if (!state.stopped && !job.controller.signal.aborted) {
				job.activity.addDiagnostic(
					"Parent<->child channel not established before the readiness deadline; job runs without it.",
				);
			}
		} finally {
			// open() arms before the hello; drop the record unless we fully succeeded.
			if (!job.channelPeerId && attempted) peerChannels.close(attempted);
		}
	}

	/** One-line occupancy summary used in spawn results and status injection. */
	occupancyText(): string {
		const caps = this.caps();
		const occ = this.occupancy();
		const tiers = (["high", "mid", "low"] as const)
			.map((tier) => `${tier} ${occ.perTier[tier]}/${this.capLabel(caps.perTier[tier])}`)
			.join(", ");
		return `${tiers}; global ${occ.global}/${caps.global}`;
	}

	private admissionReason(job: SubagentJob): string | undefined {
		const caps = this.caps();
		const occ = this.occupancy();
		if (occ.global >= caps.global) return `global cap reached (${occ.global}/${caps.global} running)`;
		if (occ.perTier[job.tier] >= caps.perTier[job.tier]) {
			const blockers = this.runningJobs()
				.filter((other) => other.tier === job.tier)
				.map((other) => `${other.id} "${other.prompt}"`)
				.join(", ");
			return `${job.tier} tier cap reached (${occ.perTier[job.tier]}/${caps.perTier[job.tier]} running: ${blockers})`;
		}
		return undefined;
	}

	private queuePosition(job: SubagentJob): number {
		return [...this.jobs.values()].filter((other) => other.state === "queued").indexOf(job) + 1;
	}

	/** Full admission picture for a freshly spawned (or inspected) job. */
	admissionText(job: SubagentJob): string {
		if (job.state !== "queued") {
			return `Job ${job.id} running (${job.tier} tier). Occupancy: ${this.occupancyText()}.`;
		}
		const reason = this.admissionReason(job) ?? "waiting for an admissible slot";
		return (
			`Job ${job.id} queued (not running).\n` +
			`Reason: ${reason}.\n` +
			`Occupancy: ${this.occupancyText()}.\n` +
			`Queue position: ${this.queuePosition(job)}. It will start automatically when a slot frees.`
		);
	}

	private prepare(
		promptName: string,
		task: string,
	): { ok: true; prepared: PreparedTask } | { ok: false; error: string; code: string } {
		const templates = this.deps.getTemplates();
		const name = promptName.trim();
		const argument = task.trim();
		const template = templates.find((t) => t.name === name || t.name === `/${name}`);
		if (!template) {
			return {
				ok: false,
				error: `Unknown prompt: "${name}". Available prompts: ${templates.map((t) => t.name).join(", ") || "(none discovered)"}`,
				code: "unknown_prompt",
			};
		}

		const frontmatter = template.frontmatter ?? {};
		const explicitModel = frontmatterString(frontmatter.model);
		let tier: ModelTier;
		let model: string;
		try {
			const declaredTier = parseModelTier(frontmatter.tier, template.filePath);
			if (explicitModel) {
				// Explicit model frontmatter overrides tier binding; the job still
				// counts against a tier for admission purposes.
				model = explicitModel;
				tier = declaredTier ?? this.deps.tierForModel(model);
			} else if (declaredTier) {
				const resolved = this.deps.resolveTier(declaredTier);
				model = `${resolved.provider}/${resolved.id}`;
				tier = declaredTier;
			} else {
				const parentModel = this.deps.getParentModel();
				if (!parentModel) {
					return {
						ok: false,
						error: `No model configured for prompt "${name}" and no parent model to inherit. Add "model:" or "tier:" to the prompt frontmatter.`,
						code: "no_model",
					};
				}
				model = parentModel;
				tier = this.deps.tierForModel(model);
			}
		} catch (err) {
			return {
				ok: false,
				error: `Error: ${err instanceof Error ? err.message : String(err)}`,
				code: "invalid_tier",
			};
		}

		let thinking: ThinkingLevel | undefined;
		try {
			thinking = parseThinkingLevel(frontmatter.thinking, template.filePath) ?? this.deps.getThinkingLevel();
		} catch (err) {
			return {
				ok: false,
				error: `Error: ${err instanceof Error ? err.message : String(err)}`,
				code: "invalid_thinking",
			};
		}

		let sampling: SamplingSettings | undefined;
		try {
			sampling = parseTemplateSampling(frontmatter, template.filePath);
			if (sampling) {
				const slash = model.indexOf("/");
				const selected = slash > 0 ? this.deps.findModel(model.slice(0, slash), model.slice(slash + 1)) : undefined;
				if (!selected) throw new Error(`Cannot resolve model ${model} to validate prompt sampling settings.`);
				if (selected.api !== "openai-completions") {
					throw new Error(`Prompt sampling requires an openai-completions model; ${model} uses ${selected.api}.`);
				}
			}
		} catch (err) {
			return {
				ok: false,
				error: `Error: ${err instanceof Error ? err.message : String(err)}`,
				code: "invalid_sampling",
			};
		}

		return {
			ok: true,
			prepared: {
				template,
				model,
				tier,
				thinking,
				sampling,
				promptBody: template.content.replace(/\$@/g, argument),
				task: argument,
			},
		};
	}

	spawn(promptName: string, task: string): SubagentSpawnResult {
		if (this.disposed) return { ok: false, error: "Subagent service is shut down.", code: "shutdown" };
		const result = this.prepare(promptName, task);
		if (!result.ok) return result;
		const prepared = result.prepared;

		let id = randomUUID().slice(0, 8);
		while (this.jobs.has(id)) id = randomUUID().slice(0, 8);
		const job: SubagentJob = {
			id,
			prompt: prepared.template.name,
			model: prepared.model,
			tier: prepared.tier,
			state: "queued",
			controller: new AbortController(),
			activity: new SubagentActivity(),
			startedAt: Date.now(),
		};
		job.activity.addStatus("Queued");
		this.jobs.set(id, job);
		this.hasHadJobs = true;
		this.preparedTasks.set(id, prepared);
		this.pump();
		this.deps.onJobsChanged?.();
		return { ok: true, job, admission: this.admissionText(job) };
	}

	cancel(id: string): { ok: boolean; message: string } {
		const job = this.jobs.get(id);
		if (!job) return { ok: false, message: `Unknown subagent job: ${id}` };
		if (job.state === "queued") {
			job.state = "cancelled";
			job.activity.addStatus("Cancelled while queued");
			job.activity.close();
			this.pump();
			this.deps.onJobsChanged?.();
			return { ok: true, message: `Queued subagent ${id} cancelled.` };
		}
		if (job.state === "running") {
			job.state = "cancelling";
			job.activity.addStatus("Cancellation requested");
			job.controller.abort();
			this.deps.onJobsChanged?.();
			return { ok: true, message: `Cancellation requested for subagent ${id}.` };
		}
		return { ok: false, message: `Subagent ${id} is already ${job.state}.` };
	}

	/** Admit queued jobs FIFO (first admissible) while caps allow. */
	private pump(): void {
		if (this.disposed) return;
		for (;;) {
			const caps = this.caps();
			const occ = this.occupancy();
			if (occ.global >= caps.global) return;
			const next = [...this.jobs.values()].find(
				(job) => job.state === "queued" && occ.perTier[job.tier] < caps.perTier[job.tier],
			);
			if (!next) return;
			this.start(next);
			occ.global++;
			occ.perTier[next.tier]++;
		}
	}

	private start(job: SubagentJob): void {
		const prepared = this.preparedTasks.get(job.id);
		if (!prepared) return;
		const { model, thinking, sampling, promptBody, task } = prepared;
		job.state = "running";
		job.startedAt = Date.now();
		job.activity.addStatus("Running");
		this.deps.onJobsChanged?.();

		const provider = model.split("/")[0];
		const extensionPath = this.deps.getProviderExtensionPath(provider);
		let providerExtension: string | undefined;
		if (extensionPath) {
			// Workspace convention: a provider-specific child entry avoids loading
			// the whole extension in the child. Interim until discovery is core.
			const childEntry = join(dirname(extensionPath), "providers", provider, "index.ts");
			providerExtension = existsSync(childEntry) ? childEntry : extensionPath;
		}
		let samplingExtension: string | undefined;
		if (sampling && extensionPath) {
			const candidate = join(dirname(extensionPath), "sampling-child.ts");
			if (existsSync(candidate)) samplingExtension = candidate;
			else
				job.activity.addDiagnostic(
					"Sampling configured but sampling-child.ts not found; sampling not applied in child.",
				);
		}

		void (async () => {
			const budget = this.channelBudget();
			const peerChannels = this.deps.getPeerChannels?.();
			const channelEnabled = budget > 0 && peerChannels !== undefined;
			const channelState = { stopped: false };
			let childTask = task;
			let extraEnv: Record<string, string> | undefined;
			let armPromise: Promise<void> | undefined;
			if (channelEnabled && peerChannels) {
				extraEnv = {
					[SUBAGENT_PARENT_ENV]: peerChannels.sessionId,
					[SUBAGENT_CHANNEL_BUDGET_ENV]: String(budget),
				};
				childTask =
					`${task}\n\n---\n` +
					`Parent channel (emergency fallback only): your instructions are meant to be ` +
					`self-contained. Work from them; do not use the channel for routine coordination, ` +
					`progress reports, or alignment. Ask via send_to_session with peer: ` +
					`"${peerChannels.sessionId}" only when a genuine ambiguity blocks the work and ` +
					`different answers would materially change the result; otherwise state a reasonable ` +
					`assumption in your final result instead of asking. A shared budget of ${budget} ` +
					`messages total (both directions) applies. If send_to_session fails (channel not ` +
					`established or budget exhausted), do not retry — finish the task as best you can ` +
					`and put open questions in your final result.`;
				armPromise = this.armChildChannel(job, budget, channelState);
			}
			let resultText: string;
			try {
				const result = await runChild(
					this.executable,
					model,
					thinking,
					sampling,
					providerExtension,
					samplingExtension,
					promptBody,
					childTask,
					this.deps.cwd,
					this.depth + 1,
					extraEnv,
					job.controller.signal,
					job.activity,
				);
				if (job.controller.signal.aborted || result.killed) {
					job.state = "cancelled";
					resultText = `Subagent ${job.id} ("${job.prompt}") was cancelled.\n\nPartial output:\n${result.stdout || "(none)"}`;
				} else if (result.exitCode !== 0) {
					job.state = "failed";
					resultText = `Subagent ${job.id} ("${job.prompt}") failed (exit ${result.exitCode}).\n\nSTDERR:\n${result.stderr || "(none)"}\n\nSTDOUT:\n${result.stdout || "(none)"}`;
				} else {
					job.state = "completed";
					resultText = `Subagent ${job.id} ("${job.prompt}") completed.\n\n${result.stdout || "(no output)"}`;
				}
			} catch (err) {
				job.state = job.controller.signal.aborted ? "cancelled" : "failed";
				resultText = `Subagent ${job.id} ("${job.prompt}") ${job.state}: ${err instanceof Error ? err.message : String(err)}`;
			} finally {
				channelState.stopped = true;
				await armPromise;
				if (job.channelPeerId) {
					this.deps.getPeerChannels?.()?.close(job.channelPeerId);
					job.channelPeerId = undefined;
				}
			}

			this.pump();
			if (this.disposed) return;
			job.result = resultText;
			job.activity.addStatus(`Job ${job.state}`);
			this.deps.onJobsChanged?.();
			try {
				// Idle completion bypasses before_agent_start; append status before waking it.
				// While streaming, the session defers this until the tool batch finishes.
				const status = this.statusMessage();
				if (status) await this.deps.sendCustomMessage(status, { triggerTurn: false });
				await this.deps.sendCustomMessage(
					{
						customType: "subagent-result",
						content: resultText,
						display: true,
						details: { jobId: job.id, prompt: job.prompt, model: job.model, tier: job.tier, state: job.state },
					},
					{ triggerTurn: true, deliverAs: "steer" },
				);
			} catch (err) {
				job.state = "delivery_failed";
				job.activity.addStatus("Result delivery failed");
				this.deps.onJobsChanged?.();
				await this.deps
					.sendCustomMessage(
						{
							customType: "subagent-result",
							content: `Subagent ${job.id} finished, but result delivery failed: ${err instanceof Error ? err.message : String(err)}. The result is stored; use /subagents to view it.`,
							display: true,
							details: { jobId: job.id, state: job.state },
						},
						{ triggerTurn: false },
					)
					.catch(() => {});
			}
		})();
	}

	private readonly preparedTasks = new Map<string, PreparedTask>();
	private hasHadJobs = false;

	/** Occupancy status for context injection; undefined in sessions that never spawned a job. */
	statusMessage(): SubagentStatusMessage | undefined {
		if (!this.hasHadJobs && this.jobs.size === 0) return undefined;
		const active = [...this.jobs.values()].filter(
			(job) => job.state === "queued" || job.state === "running" || job.state === "cancelling",
		);
		const running = active.filter((job) => job.state !== "queued").length;
		const queued = active.length - running;
		return {
			customType: "subagent-status",
			content: active.length
				? `Subagent status (not user input): running=${running} queued=${queued} (${this.occupancyText()}) [${active.map((job) => `${job.id}: ${job.prompt} (${job.tier}, ${job.state})`).join(", ")}].`
				: "Subagent status (not user input): no active subagents.",
			display: false,
		};
	}

	/** Short status-line label, or undefined when no jobs are active. */
	statusLabel(): string | undefined {
		const active = [...this.jobs.values()].filter(
			(job) => job.state === "queued" || job.state === "running" || job.state === "cancelling",
		);
		if (!active.length) return undefined;
		const running = active.filter((job) => job.state !== "queued").length;
		const queued = active.length - running;
		return `subagents ${running}/${this.caps().global}${queued ? ` +${queued} queued` : ""}`;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const job of this.jobs.values()) {
			job.activity.close();
			job.controller.abort();
		}
		this.jobs.clear();
		this.preparedTasks.clear();
	}
}

// ── Tool definitions ───────────────────────────────────────────────────────

const SUBAGENT_PARAMETERS = Type.Object({
	prompt: Type.String({
		description:
			"Name of the prompt template to run (e.g. scout, draft, qa) — available templates live in .pi/prompts in the project and its parents",
	}),
	task: Type.String({
		description: "The task description / argument to pass to the subagent prompt",
	}),
});

export function createSubagentToolDefinitions(service: SubagentService): ToolDefinition[] {
	const depth = service.delegationDepth;
	const runAsync: ToolDefinition<typeof SUBAGENT_PARAMETERS> = {
		name: "run_async",
		label: "Start Async Subagent",
		description: `Start a named prompt template in a background subagent and immediately return a job ID. Results are delivered automatically as a later turn (or start a turn when idle); the main session stays responsive. Spawning always creates a job; running it is gated by a global parallel cap and per-tier caps, so jobs may queue — the result reports occupancy, the reason, and the queue position. Cancel unneeded jobs with subagent_cancel. Depth level: ${depth + 1}/${SUBAGENT_MAX_DEPTH}.`,
		promptSnippet: "Start independent long-running subagent work without blocking the main session",
		promptGuidelines: [
			"Use run_async to delegate context-heavy work (scouting files, summarizing, drafting, reviewing) to subagents instead of doing it all in your own context.",
			"run_async prompt templates live in .pi/prompts — project-local plus inherited from the parent project-type folder. Check both before assuming what's available.",
			"Templates bind a model via tier (high/mid/low of the active profile) or an explicit model id. Use the right tier per task: low for routine work, high for architecture/design.",
			"Keep each task focused — one chapter, one module, one review pass; don't batch unrelated work. Give concurrent subagents separate file scopes to avoid conflicting edits.",
			"Results arrive automatically as a later turn; do not poll or redo the same task. Queued is normal, not an error: the spawn result explains why and the queue position. Cancel stale queued jobs with subagent_cancel so they don't block the tier.",
			"Write self-contained task instructions: include the context, paths, and constraints the child needs; do not plan the task around the channel or hold back details expecting questions. The automatic parent<->child channel is an emergency fallback for genuinely blocking ambiguity, not a coordination tool. If a child asks, answer briefly (a small shared message budget applies per job across both directions); frequent questions mean the instructions were incomplete. When the budget runs out, the child finishes and puts open questions in its result.",
		],
		parameters: SUBAGENT_PARAMETERS,
		executionMode: "parallel",
		async execute(_toolCallId, params) {
			const result = service.spawn(params.prompt, params.task);
			if (!result.ok) {
				return { content: [{ type: "text", text: result.error }], details: { error: result.code } };
			}
			const { job, admission } = result;
			return {
				content: [
					{
						type: "text",
						text: `Subagent ${job.id} created: "${job.prompt}" (${job.model}, ${job.tier} tier).\n${admission}\nContinue working; its result will arrive automatically. Use /subagents to check or cancel it.`,
					},
				],
				details: { jobId: job.id, prompt: job.prompt, model: job.model, tier: job.tier, state: job.state },
			};
		},
	};

	const cancelSchema = Type.Object({
		id: Type.String({ description: "Job ID reported by run_async or /subagents" }),
	});
	const cancel: ToolDefinition<typeof cancelSchema> = {
		name: "subagent_cancel",
		label: "Cancel Subagent",
		description:
			"Cancel a queued or running subagent job by ID. Queued jobs are removed immediately; running jobs are terminated (SIGTERM, then SIGKILL). Use this to withdraw stale queued work that would otherwise block its tier.",
		promptSnippet: "Cancel a queued or running subagent job",
		parameters: cancelSchema,
		async execute(_toolCallId, params) {
			const result = service.cancel(params.id.trim());
			return {
				content: [{ type: "text", text: result.message }],
				details: { ok: result.ok, jobId: params.id.trim() },
			};
		},
	};

	return [runAsync as ToolDefinition, cancel as ToolDefinition];
}
