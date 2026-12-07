# Reflective-pi roadmap

This is the fork's own roadmap, not an inherited upstream Pi roadmap. The first
reflective-context evaluation phase is complete; evidence and model grades live in
[the phase-one evaluation archive](evaluations/reflective-context/phase-1/README.md).
The next implementation target is described below.

## Identity

- This is a fork of `earendil-works/pi-mono` whose binary is named `rxpi`.
- Source metadata retains the inherited npm package name
  `@earendil-works/pi-coding-agent`, but rxpi is **not published to npm**. The
  fork does not control that npm identity and is distributed through GitHub
  releases.
- `APP_NAME` remains `pi`, preserving `PI_*` environment variables and the shared
  `.pi/` directory. `BINARY_NAME` is `rxpi` and controls user-facing display and
  process title.

## Implemented

### Model-led context curation

- **Context-status messages** report context use between eligible turns. The
  derived hygiene threshold tracks automatic compaction: ten percentage points
  below its line, clamped to 50–80%.
- **One-action curation tools** separate read-only `list_context` from mutating
  `prune_context` and `summarize_context`. A missing mutation payload fails
  explicitly rather than looking like a successful no-op.
- **Proactive-hygiene guidance** instructs the model to curate for future value at
  work-package boundaries, not only under capacity pressure.
- **Block summaries** are implemented. `summarize_context` can use the active
  model or an optional `reflectiveContext.summarizationModel`.
- **Recent-action protection** prevents agent tools from pruning or summarizing
  the shorter trailing span of 8 visible blocks or approximately 8192 tokens,
  rounded to whole atomic blocks. Listings retain IDs and mark protected blocks;
  mutations process eligible IDs and report protected skips without a tool error.
  Human `/prune` remains an override.
- **Post-prune accounting feedback** was tested and then removed: re-reading
  replaceable files is not itself a curation failure.

### Durable and user-controlled state

- **Append-only markers** implement `included`, `excluded`, and `summarized`
  curation states without deleting session history.
- **Atomic blocks** keep a tool call and its results together.
- **`/prune`** lets users inspect, exclude, and restore atomic blocks. It can show
  and restore summaries, but cannot yet request one.
- **Context refresh after a curation turn** ensures that the next request and the
  compaction check use the pruned context rather than a stale pre-prune estimate.
- **Branch-scoped curation** uses path-local `context_edit` and cancellation entries.
  Descendants inherit changes; siblings are unaffected. Legacy `prune` markers remain
  a session-global baseline and are read for compatibility; existing files are not
  automatically rewritten.
- **Fork and clone handling** preserves path-local curation and the legacy global
  baseline for retained targets. `/fork` and `/clone` extract a selected path;
  CLI `--fork` copies the full session tree.

### Supporting fixes

- Compaction does not send excluded entries to its summary model.
- Context-status messages count toward compaction estimation.
- The `rxpi` binary name is used consistently by self-update, transcript analysis,
  release artifacts, and related tests.
- Bun applies the configured provider HTTP timeout.

### Bundled default curation skill

- The shipped `examples/skills/context-curation` skill loads as a builtin
  fallback only when no user, project, or configured skill is named
  `context-curation`. User skills always win; detection is by the documented
  name convention. Listed with `source: "builtin"`, disableable via
  `enableBuiltinSkills` or `--no-skills`.

## Daily-driver product work (planned order)

The context-curation experiment phase is concluded; rxpi is a daily driver and
works well with a curation skill present. The current focus is making rxpi the
harness we want to use every day. UI primitives and anything that switches
main-session state live in core; provider, channel, and policy logic stay in
extensions on top of core APIs.

1. **Viewport-bounded fullscreen rendering (core; implemented in 0.88.1).**
   Fullscreen draws visible rows and remeasures new, dirty, or still-updating
   messages. Width changes still reflow the full transcript, and rendered
   lines remain cached, so memory still grows with the transcript. Konsole and
   the VS Code terminal were both smoke-tested. Regular (main-screen) mode was
   removed afterwards: fullscreen is the only interactive renderer, and
   transcript-on-exit uses the alt-screen renderer's dump-on-stop path.
2. **Named model tier profiles (core + workspace extension).** User settings
   define `high`, `mid`, and `low` provider/model pairs. `/model-profile` lists
   profiles or activates one for the current session, switching the main model
   to `mid`. `/model high|mid|low` selects a tier; a manual model choice leaves
   the profile active for subagents. The workspace extension (separate repo at
   `~/.pi/agent/extensions/workspace`) resolves template `tier:` at dispatch;
   explicit `model:` still wins.
3. **Generalize dynamic model discovery (extension-first).** The
   qwen-token-plan and openai-codex extensions prove the provider hook. Factor
   a shared `/v1/models`-style discovery helper instead of per-provider copies;
   make extension-discovered models first-class with sane metadata defaults and
   per-model overrides. The static catalogue becomes a fallback for providers
   without discovery, then eventually removable.
4. **TUI dialog framework (core) + channel UI (extension).** Step 0
   (implemented): fullscreen is the only interactive mode; the regular
   (main-screen) renderer, `--tui-mode`, and the `tuiMode` setting are removed.
   Then dialogs,
   dropdowns, text/number inputs, and modal overlays in `packages/tui`, exposed
   to extensions. Standard dialogs are declarative, JSON-serializable specs
   (`DialogSpec`/`MenuSpec`) defined in core, never closures or tui imports:
   interactive mode renders them as overlay Components, RPC mode forwards them
   verbatim, and a future VS Code webview renders the same specs as native UI.
   Validation is data (`required`, `pattern`), not callbacks. `ctx.ui.custom`
   stays the terminal-only escape hatch; Component rendering is not abstracted.
   The peer-channel extension then gets a running-session picker
   and an approval popup with timeout and message-budget fields, backed by a
   live-session registry in the extension. Use the same widgets to select and
   edit model profiles, with provider and model pickers for each tier. Expose
   enough via the extension API for the workspace extension to offer a subagent
   menu: pick a background job and attach or cancel without typing its ID.
   Mouse support is deferred: keyboard-first dialogs deliver most of the value
   without fighting terminal-native text selection.
5. **VS Code plugin (long term).** rxpi as backend via RPC mode (the existing
   headless JSON protocol already carries semantic events and dialog requests),
   webview UI for the frontend. A webview sidesteps terminal rendering entirely.
   The item-4 declarative dialog specs are the seam: no Component-level
   renderer abstraction is planned.

## Research track (deferred)

These were the planned order of the curation-experiment phase. They remain
valid research directions but are no longer the active sequence; the
daily-driver product work above takes precedence.

1. **Replace automatic compaction with hard, harness-led cleanup.** At the
   automatic capacity boundary, pause the working model's task, supply a fresh
   block inventory without requiring `list_context`, and require a bounded series
   of keep/prune/summarize decisions before resuming. Reserve room to perform the
   cleanup; if it cannot finish safely or fit the context, stop and request user
   intervention. Do not fall back to automatic summary compaction. Keep manual
   `/compact` unchanged. This is planned work, not an implemented feature.
2. **Investigate training initiative.** If the forced process works, use its
   decision points and reviewed session examples to explore adapting a capable,
   affordable smaller model (potentially with a LoRA) to curate at natural work
   boundaries without being forced. Hold out entire tasks and sessions for
   evaluation; method and model are not yet selected.
3. **Explore a monitoring model.** Test a separate, cheaper model that follows the
   working session, notices finished work packages and other process risks, and
   can request a pause or prepare candidate summaries. This is a larger harness
   design, not an implementation commitment for the current Pi fork.

These are sequential research priorities, not a promise to pursue all three if
an earlier phase changes the evidence.

### Other deferred product work

- Attribute usable per-block capacity more reliably in `list_context` and
  `/prune`; server-reported context use cannot simply be divided among blocks.
- Let users request summaries from `/prune`, not only inspect and restore them.
- Explore structured, selectable summaries for cases where manual `/compact` is
  used; do not reintroduce automatic summarization as a fallback.

Bash-aware re-acquisition counts and further wording-only hint experiments are
not current priorities: rereading replaceable files is not a demonstrated loss,
and more hints have not made initiative reliable.

## Current limitations and decisions

- Curation changes are append-only. New writes use standard `context_edit` entries
  for exclusion or replacement, and a fork-only `context_edit_cancel` for restoration.
  `PruneState` remains a three-state presentation model; legacy `prune` entries are
  read as a session-global baseline, while new operations are branch-local by
  `id`/`parentId` ancestry. Cancellation restores raw originals rather than falling
  back to the legacy baseline. Compaction retention still bounds what restoration
  can recover.
- Upstream v0.87.1 accepts unknown entry types but ignores cancellation entries;
  replacement support is also narrower than rxpi's. Session compatibility is
  therefore soft, not full behavioral compatibility.
- Per-turn context-status insertion is intentionally out of scope. Threshold-based
  messages provide awareness without adding noise or forcing terminal responses
  into extra turns.

## References

- [Reflective context management](packages/coding-agent/docs/reflective-context.md)
  — user and agent behavior.
- [Context construction](packages/coding-agent/docs/context-building.md) — tree,
  projection, compaction, and curation state.
- [Context curation internals](packages/coding-agent/docs/prune.md) — atomic
  blocks, previews, selector, and accounting.
