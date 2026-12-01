# rxpi — reflective-pi

**rxpi** is a proof of concept implementation for autonomous context curation 
implemented within a fork of the well known Pi agent harness project by Mario
Zechner / Earendil Works.

## Build and install rxpi locally (Linux)

Prerequisites: Git, GNU Make, Node.js 22.19 or newer with npm, and Bun.

```bash
git clone https://github.com/bendelec/reflective-pi.git
cd reflective-pi
make
make install
rxpi --version
```

The default branch is `reflective-context`. `make` installs locked dependencies
as needed (which may require network access) and builds with pinned model data.
`make install` only copies the built binary and runtime assets. It defaults to
`~/.local`; put `~/.local/bin` on your `PATH`. For a system-wide install, use
`sudo make install` (defaults to `/usr/local`). Set `PREFIX` to override either
location. Restart running processes to pick up a rebuilt binary; `/reload` only
reloads configuration and extensions.

The checkout does not include machine-local `~/.pi/agent` settings, model
overrides, credentials, sessions, or user-installed extensions. Configure those
separately on the notebook.

## Reflective context management

### The observation

Having done post-mortem analysis on dozens of long-running software development 
sessions with less than ideal outcome, two patterns clearly emerged:

1. Output quality tended to degrade as the context window filled up. Stale
information kept within the context would result in attention dilution and the
resulting degradation of output was strong enough to be subjectively observable
across a sufficiently large set of example sessions.

2. Harness induced (automatically triggered) compactions could often be identified
as inflection points in the sessions. Sessions would progress well towards the
goal until a specific compaction event, then would start drifting in a wrong direction.
Taking a closer look at the generated summary would sometimes tell the story: The
summary would give a lot of room to local one-off decisions without future impact
but then cut away important findings and strategic decisions in other places.

In interactive sessions, the user can control when to compact, and often steer the
compaction by adjusting the compaction prompt. In long-running unobserved sessions
where the model follows a plan or specification, this is not possible. The
harness will enforce compaction at a pre-defined trigger point (e.g. 60% context 
window), and the agent will get whatever summary the generic compaction prompt
happens to generate.

### The idea

There are, of course, various approaches to fix these issues. In a well set up project, 
hierarchical AGENT.md, project structure, specs, architecture and a working plan 
provide a clear enough picture to an agent to reorient itself at any given time. Many
of the observed failures were just as much proof of insufficient project setup
than of any inherent problem with compaction.

Nevertheless, the way compaction works in most harnesses at the moment is in 
principle backward oriented: compaction summarizes *the work done so far*. 
Long-running agents should be well placed to do better. When they follow a plan,
they know what they will do next. They can select material according to its value to 
the tasks coming up next, and filter out completed investigations, superseded 
output and other material that no longer supports that work.

If given appropriate tools, recent models should have the meta-cognitive ability
to keep their own context focused and forward-looking, actively curating it as
a function of quality and value, not of capacity.
 
### The mechanism

The harness provides three core tools to the model:
- `list_context` provides the model with a list of message groups currently in 
the context
- `prune_context` lets the model exclude blocks with no remaining value from 
the context completely
- `summarize_context` lets the model replace valuable blocks with concise summaries

An injection into the system prompt encourages the model to curate its own context,
mentioning the penalty of attention dilution and recommending a forward-looking,
quality based approach to context hygiene over a capacity-pressure based approach.

In addition, threshold-triggered `[context-status]` messages report context window use
to the model and provide mandatory fallback instructions under high pressure.

The TUI includes a "/prune" command for the user that allows manual pruning, but 
also restoration of messages in case valuable material was erroneously removed.

See [Reflective context management](packages/coding-agent/docs/reflective-context.md)
for more details on the reflective context curation mechanism and [Context construction](packages/coding-agent/docs/context-building.md) for the underlying session behavior.

### Provide a curation skill

In practical use, the single most important factor is whether a context-curation
skill is present. Projects with a sound skill do much better than projects
without one: with a skill visible, models curate at natural work boundaries and
keep their context focused; without one, many models fall back to
capacity-pressure curation, ignore work boundaries, and drift into
harness-enforced compaction.

Structure and phrasing matter little. Several different skills were tried in
detail, and any generally sound skill works. What matters is that a skill
exists and stays visible to the model.

Start from the
[example context-curation skill](packages/coding-agent/examples/skills/context-curation/SKILL.md)
— a template, to be adjusted to personal preferences or project needs. Copy it
into your user or project skills directory, for example
`.pi/skills/context-curation/SKILL.md`, and adapt it to your workflow.

### Evaluation

In addition to using the rxpi PoC during my own work on a C++ based game, I attempted
a more structural approach to evaluating if and how various models pick up
on the concept.

I designed a standard task that I intended to exceed a 128k context window several
times over, and ran that same task with several different models, each limited to the
128k context. Once the models were finished, I analyzed if they showed initiative in
managing their context or if they ignored it and the harness fell back on automatic
compaction. If they used the tool, I also evaluated the model's selection of what
context to prune and what to keep, and their reasoning process, if available.

This is an inherently subjective process, but I tried to keep it as objective as possible.
I used AI agents to help me dissect and analyze the sessions effectively.

### Result summary

The findings below describe the first evaluation phase, run before a curation
skill became standard practice. Since then, day-to-day work with rxpi on
complex projects has been good: with a sound curation skill visible, the models
used regularly curate their context competently and sessions stay focused. The
skill is the decisive practical factor; the phase-one results characterize
behavior without one.

Overall, the phase-one results were a mixed bag. 

On the plus side, all but the weakest models have proven that they are able to 
competently use the tools provided to curate their own context, and that they are able
to make good decisions on what context to keep and what to prune. I have also
collected a certain amount of anecdotal evidence both during the evaluation (e.g. Qwen
3.8 Flash session) and during work on my game project, that sessions where the model
actively curated their own context and kept it focused did provide, on average, better 
results and less drift than sessions that fell back on automated compaction.

On the negative side, all evaluated projects showed very little initiative to pro-actively
curate their context before capacity pressure caused increasingly urgent warning prompts
to be injected. Many models ignored the provided tools even then, and ran into 
harness-enforced compaction unless the user intervened with clear orders to 
interrupt work and curate context now. The models that did best overall (each 
for their respective class) were the models of the Qwen 3.8 family. I evaluated all 
three sizes (27b, flash next and max). Each showed initiative to curate its context 
before capacity pressure at least once, and each showed better consistency than other
models in a similar class. Unfortunately, even Qwen 3.8 models did not stick to it in
the long run, but got distracted and eventually ran into harness-induced auto-compaction 
in longer sessions.

### Next steps

The first phase shows that most evaluated models can make useful choices about
what to keep, prune, or summarize, but none did so consistently throughout a long
session, including the frontier models. Better prompt and tool hints alone have not
made early curation reliable. The evaluation cannot establish whether model
post-training is the cause.

The practical answer so far is the curation skill: with one present, everyday
sessions stay focused across models. A bundled default skill, loaded only when
no user or project curation skill is found, is planned so that projects without
their own skill get the same baseline.

The next phase will replace **automatic** summarization-based compaction with a
hard, harness-led, multi-step cleanup. At the capacity boundary, the harness will
interrupt work, present the model with the current context blocks, and require it
to keep, prune, or summarize them for the work ahead before continuing. Manual
`/compact` remains available; the old automatic summary is not a fallback. If
cleanup cannot safely make room, the session must stop and ask for intervention
rather than silently discard task state.

Later directions, in planned order, are training a smaller model to initiate
curation at natural boundaries and exploring a separate monitoring model that can
notice when the working model needs to pause. Neither is committed implementation
work yet.

[PoC status](packages/coding-agent/docs/reflective-context-poc.md) and the
[phase-one evaluation archive](evaluations/reflective-context/phase-1/README.md)
explain the evidence and its limits. The fork's [roadmap](ROADMAP.md) sets priorities.


## Upstream attribution

rxpi is a fork of [Pi](https://github.com/earendil-works/pi), the agent harness
project by Mario Zechner / [Earendil Works](https://pi.dev). Most of this
codebase — the agent loop, the multi-provider LLM layer, the terminal UI, the
coding agent itself — is upstream Pi code, used under the MIT license. The fork
adds reflective context curation and diverges in a few deliberate directions
(see the [roadmap](ROADMAP.md)); it is not a replacement for or an official
distribution of Pi. For the upstream project, its documentation, and its npm
distribution, visit [pi.dev](https://pi.dev).

## Packages

| Package | Description |
|---------|-------------|
| **[chord](packages/chord)** | Standalone application-composition runtime for services, replicated state, RPC, and plugins |
| **[pi-telemetry](packages/telemetry)** | Vendor-neutral telemetry contracts, reference adapter, conformance tests, and typed schemas |
| **[pi-ai](packages/ai)** | Unified multi-provider LLM API (OpenAI, Anthropic, Google, etc.) |
| **[pi-agent-core](packages/agent)** | Agent runtime with tool calling and state management |
| **[pi-coding-agent](packages/coding-agent)** | Interactive coding agent CLI (the `rxpi` binary) |
| **[pi-tui](packages/tui)** | Terminal UI library with differential rendering |

Package names still carry the upstream `@earendil-works` scope; a rename is
planned but not done.

## Permissions & Containerization

rxpi does not include a built-in permission system for restricting filesystem, process, network, or credential access. By default, it runs with the permissions of the user and process that launched it.

If you need stronger boundaries, containerize or sandbox it. See [packages/coding-agent/docs/containerization.md](packages/coding-agent/docs/containerization.md) for three patterns:

- **Gondolin extension**: keep the agent and provider auth on the host while routing built-in tools and `!` commands into a local Linux micro-VM.
- **Plain Docker**: run the whole process in a local container for simple isolation.
- **OpenShell**: run the whole process in a policy-controlled sandbox.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [AGENTS.md](AGENTS.md) for project-specific rules (for both humans and agents).

## Development

```bash
npm install --ignore-scripts  # Install all dependencies without running lifecycle scripts
npm run build         # Refresh model data, then build all packages
npm run build:offline # Rebuild using existing model data without network access
npm run check         # Lint, format, and type check
./test.sh             # Run tests (skips LLM-dependent tests without API keys)
./pi-test.sh          # Run from sources (can be run from any directory)
```

To build and install the `rxpi` binary, use `make` and `make install` as
described above.

## Supply-chain hardening

We treat npm dependency changes as reviewed code changes.

- Direct external dependencies are pinned to exact versions. Internal workspace packages remain version-ranged.
- `.npmrc` sets `save-exact=true` and `min-release-age=2` to avoid same-day dependency releases during npm resolution.
- `package-lock.json` is the dependency ground truth. Pre-commit blocks accidental lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1` is set.
- `npm run check` verifies pinned direct deps, native TypeScript import compatibility, and the generated coding-agent shrinkwrap.
- Installs use `--ignore-scripts`; CI installs with `npm ci --ignore-scripts`, and a scheduled GitHub workflow runs `npm audit --omit=dev` plus `npm audit signatures --omit=dev`.
- Shrinkwrap generation has an explicit allowlist for dependency lifecycle scripts; new lifecycle-script deps fail checks until reviewed.

## License

MIT, as upstream. See [LICENSE](LICENSE).
                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         