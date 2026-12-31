# Prompt Templates

Prompt templates turn Markdown files into reusable `/` commands. Use one when you want to reuse the same prompt without adding executable behavior or a larger set of supporting instructions.

A template can accept arguments and appear in command completion. Pi can load templates from personal configuration, project configuration, an explicit path, or a Pi package. Project configuration loads only after project trust is granted.

## Create a template

Create `~/.pi/agent/prompts/review.md`:

```markdown
---
description: Review staged git changes
argument-hint: "[focus]"
---
Review the staged changes. Focus on ${1:-correctness, security, and error handling}.
```

The filename becomes the command name, so this template is available as `/review`. The `description` appears in command completion. If it is omitted, Pi uses the first non-empty line.

`argument-hint` is optional. Use `<angle brackets>` for required arguments and `[square brackets]` for optional arguments.

Run `/reload` after adding or changing a template in an active session.

<a id="invoke-a-template"></a>

## Use a template

Type the template command in the editor:

```text
/review
/review concurrency
```

Pi expands the template before the resulting text enters the agent. Extensions receive the raw input first through the `input` event unless an extension command with the same name handles it.

Templates support these substitutions:

| Syntax | Result |
|---|---|
| `$1`, `$2`, … | One positional argument |
| `$@` or `$ARGUMENTS` | All arguments joined with spaces |
| `${1:-default}` | First argument, or a default value |
| `${@:-default}` | All arguments, or a default value |
| `${@:N}` | Arguments starting at position `N` |
| `${@:N:L}` | `L` arguments starting at position `N` |

Arguments follow shell-like quoting, so `/review "API compatibility"` supplies one argument containing a space.

<a id="choose-where-it-loads"></a>

## Add it to Pi

Place the template in your user or project prompt directory. Conventional prompt directories load direct `.md` children only.

Settings and packages can select nested Markdown files; a package manifest can narrow discovery with explicit paths and globs. See [Settings](settings.md#resources) and [Pi Packages](packages.md) for these options.

Project templates become commands in the editor after trust is granted. Review their content before trusting an unfamiliar project. See [Security](security.md#understand-project-trust).

<a id="run-templates-as-subagents"></a>

## Run templates as subagents

The `run_async` tool runs a template in a background child process instead of the current session, with its own model binding. The main session stays responsive; the result arrives automatically as a later turn. `subagent_cancel` withdraws a queued or running job, and `/subagents` opens a management menu (attach a read-only live view, cancel, show stored results).

Frontmatter binds the child's model and sampling:

```markdown
---
description: Draft narrative prose
tier: high
# Or bind an exact model; this wins over tier:
# model: venice/zai-org-glm-5-2
thinking: low
temperature: 0.9
---
Write prose for $@.
```

- `tier` (`high`, `mid`, `low`) resolves through the active [model profile](models.md#model-tier-profiles). Without a profile, tier-bound templates fail with a clear error.
- `model` is an exact `provider/modelId` reference and overrides `tier`.
- With neither, the child inherits the parent session's model.
- `thinking` overrides the inherited thinking level.
- Numeric sampling fields (`temperature`, `top_p`, `top_k`, `frequency_penalty`, `presence_penalty`, `repetition_penalty`) apply only to `openai-completions` models and are validated before spawning.

Spawning always creates a job; admission to running is gated by `subagents.maxParallel` (global) and `subagents.maxParallelPerTier` (per tier), both configurable in [settings](settings.md) and overridable per model profile. Excess jobs queue FIFO and start automatically when a slot frees; the spawn result reports occupancy, the waiting reason, and the queue position. Children run with a restricted environment (no extensions except the provider registration needed for the selected model). Delegation depth is capped at 2: a subagent's subagent cannot delegate further.

Running jobs get an automatic [peer channel](peer-channels.md) to their parent, opened without an accept prompt once the child's socket is ready. The channel is an **emergency fallback**, not a coordination tool: task instructions should be self-contained, and the child is told to ask via `send_to_session` only when a genuine ambiguity blocks the work and different answers would materially change the result — otherwise it states a reasonable assumption in its final result. The child's task text carries the parent's session id and these rules. A shared message budget applies per job across **both** directions (`subagents.channelBudget`, default 10, `0` disables the channel); the parent side enforces the total. When the budget runs out, sends fail with an explicit explanation and the child should finish and put open questions in its final result. The channel closes when the job completes, fails, or is cancelled; if the child's socket never becomes ready, the job runs without a channel (a diagnostic notes this).
