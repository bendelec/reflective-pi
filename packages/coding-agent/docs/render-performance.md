# Streaming render CPU investigation

## Problem and scope

After the footer/TUI render-cost cherry-pick (`8dd6f6de1`), the user still observed
7–15% of one CPU core during tool activity and approximately 30% while visible
reasoning or answer text streamed. This work targets rendering, not memory,
providers, session persistence or context curation.

A live eight-second sample of vectorwalker measured 14.98% process CPU, including
10.86% on the main thread and 2.37% on the allocator scavenger. Its exact streaming
phase was not captured, so this is not a visible-text-streaming baseline.

## Upstream check

Checked `earendil-works/pi-mono` changes after `v0.87.1` on 2026-10-04. No matching
streamed-component/incremental Markdown CPU fix was found. The earlier render-cost
fix is already present. Later upstream memory changes `54c19a25` and `e792ba13` were
not adopted: neither addresses these CPU paths, and one uses V8-specific string
flattening. The installed fork uses Bun.

### Follow-up survey (2026-11-23)

Checked the changes from our last integrated release, `v0.87.1`, through
`upstream/main` at `d91ac96a4` (latest release: `v1.6.0`). No upstream change
removes the full-history work from ordinary redraws during streaming.

- **`b7bb7ca90` (fullscreen scrolling):** Reuses the previous frame's layout on
  scroll-only requests, so they scale with visible rows rather than transcript
  length. Content changes, focused input, and resizes still do a full render.
  The bundled container caching cuts copies but still visits every child, and
  changes the extension render contract to return read-only arrays. Port the
  scroll-only path separately if fullscreen scroll latency matters; the whole
  patch does not apply to this fork.
- **`0f21a3319` (highlighting and Markdown caching):** Overlaps with the retained
  assistant components and incremental Markdown in `78c14cdbf`. Consider the
  isolated highlighter improvements only if profiles show that cost remains high.
- **`8a2ebd385` (nested blockquotes):** Applied the renderer fix and its
  regression test. It prevents runaway rendering at narrow widths; it does not
  change transcript scaling.

Two separate resume failures are worth fixing before a TUI redesign: `5b5be2c31`
replaces an unbounded spread when rendering large tool results, and `cb1205e46`
removes the same argument-limit failure when building context from a long
post-compaction path. The latter needs a small hand-port because the fork writes
branch-local context edits into that path. Neither fixes routine redraw time.
(Both applied 2026-12-01 as `48fd73ade` and `5ea20e0c3`.)

The next performance pass should measure startup/resume separately from per-frame
work. Replay a fixed active response against increasing amounts of distinct
history in regular and fullscreen modes, separating spinner, streaming, scroll,
resize, and branch navigation. Then target ordinary frames: retain stable history
separately from the changing tail, so the latter doesn't require walking and
copying the former on every update. Keep full history available for navigation
and rebuild it on explicit invalidation, not on each frame.

A regular-mode replay using the benchmark below with distinct prose and only the
history count varied confirms the growth on the current fork. Mean render time
per frame (single run, no PTY):

| Prior assistant messages | Unchanged frame | Streaming frame |
| ---: | ---: | ---: |
| 300 | 2.6 ms | 3.9 ms |
| 3,000 | 21.5 ms | 27.6 ms |

Unchanged frames wrote zero bytes in both runs: the cost grew even when there was
nothing new to send to the terminal.

## Behavior and changes

Previously, each assistant delta created fresh Markdown components for all its
text/thinking blocks. Each frame parsed and laid out the growing text again and
normalized every transcript line, including unchanged history.

The changes are deliberately separate:

- Assistant messages retain their text/thinking Markdown components while their
  streaming, padding and transformer configuration remains compatible. Changed
  text updates the retained component. Explicit invalidation drops this cache,
  including hidden thinking components that are not mounted in the render tree.
- TUI line normalization reuses results by exact raw string value across frames.
  The cache retains only current-frame non-image values; the previous lookup stays
  intact while the next frame is processed. This avoids eviction thrashing on
  long distinct transcripts. Invalidation, render reset and stop clear it. Image
  sequences still follow the existing byte-preserving path.
- Append-only Markdown retains completed top-level tokens and rendered lines,
  reparsing the last block and its predecessor. Width/next-token spacing are part
  of the rendered-block cache key. Explicit invalidation refreshes styling;
  same-text `setText()` retains its force-invalidation behavior.

The mutable tail must also begin before any ambiguous reference-label or dollar
block opener, even one merged into an earlier paragraph. Reference labels can
initially be parsed as setext headings or tables, so those tokens are not frozen
either. Such an opener can absorb
arbitrarily many later paragraphs. Newly discovered reference definitions trigger
full lexing, since they can resolve earlier links. HTML lexer state, existing
reference definitions, edits, and sources not exactly covered by token raw strings
use conservative full-lex fallbacks. Transforms run before deciding whether the
normalized source is append-only.

## Reproduction

No builds or provider credentials are needed. From the repository root:

```sh
bun scripts/benchmark-streaming-render.mjs
bun scripts/benchmark-streaming-render.mjs --static
bun scripts/benchmark-streaming-render.mjs --distinct
```

The replay uses a 120-column, 40-row discarded-output terminal, 300 previous
assistant messages, and an initially 20,000-character response. It schedules 150
frames over six seconds, adding eight characters per frame: a target of 200
characters/second and 25 frames/second. `--static` requests the same frames without
text updates. `--distinct` varies historical prose to avoid relying on repeated
line values. Source/dist Markdown mixing is checked explicitly.

For the baseline, run the same script in a temporary archive of `581407b43` with
unchanged dependency versions. No branch switch or worktree reset is required.

Single-run source comparisons on this machine (percent of one core, summed over
process threads):

| Replay | `581407b43` | Patched |
| --- | ---: | ---: |
| Streaming, repeated historical prose | 33.13% | 12.58% |
| Unchanged redraws, repeated historical prose | 13.82% | 7.98% |
| Streaming, distinct historical prose | 49.03% | 22.17% |

These are synthetic examples, not promised live CPU figures. JIT, garbage
collection, CPU clock and concurrent system activity affect them. The discarded
terminal excludes HTTP, footer, extensions and PTY parsing, so the high baseline
cost can be reproduced in rendering alone.

## Correctness coverage and remaining costs

Differential tests compare streamed Markdown against a fresh full parse/render at
every character, at chunk boundaries, and over deterministic mixed fragment
streams. They include late/multiline definitions, delayed math recognition,
fences, tables, lists, HTML, transforms, width/style invalidation and completed
code-highlighting reuse. Component tests cover streaming transitions, thinking
visibility, hidden-cache invalidation, padding and transformers. TUI tests cover
line reuse/removal/reordering, resets, images and resize behavior.

This is not full virtualization or a streaming parser within each Markdown block.
A very long unfinished paragraph, list or code fence can still require substantial
reprocessing. Root tree traversal, transcript concatenation, cursor/image checks
and screen diff remain proportional to mounted history. Live deployment/smoke
measurements are still required; the performance changes have not been installed.
