# rxpi

> **Upstream attribution:** rxpi is a fork of [Pi](https://github.com/earendil-works/pi)
> by Mario Zechner / Earendil Works ([pi.dev](https://pi.dev)). Most of this
> package is upstream Pi code, used under the MIT license. This fork builds the
> coding agent as the `rxpi` binary and adds model-led context curation; it is
> not an official Pi distribution. For upstream Pi and its npm package, visit
> [pi.dev](https://pi.dev).

rxpi is a minimal, extensible AI agent for the terminal. Adapt it to your
workflow, not the other way around.

Ask rxpi to create the prompt templates, skills, extensions, and themes you
need, or install a package. Use it directly, automate it in print, JSON, or RPC
mode, or build applications with the TypeScript SDK.

## Getting started

rxpi is built from source in the [reflective-pi](https://github.com/bendelec/reflective-pi)
monorepo. Prerequisites: Git, GNU Make, Node.js 22.19 or newer with npm, and Bun.

```bash
git clone https://github.com/bendelec/reflective-pi.git
cd reflective-pi
make
make install
```

`make install` defaults to `~/.local` (put `~/.local/bin` on your `PATH`); use
`sudo make install` for `/usr/local`, or set `PREFIX`. Then start rxpi in the
directory where you want it to work:

```bash
cd /path/to/project
rxpi
```

For a built-in AI provider, run `/login` inside rxpi to connect a subscription
or API key. Then give it a task.

See the [documentation](docs/index.md) for full setup and usage instructions.

## Reflective context management

This fork adds model-led context curation: the agent lists, excludes, or
summarizes its own context blocks with `list_context`, `prune_context`, and
`summarize_context`, `[context-status]` messages report current capacity, and
`/prune` reviews and restores individual blocks. Curation changes only the
context sent to later model requests; session history is never deleted. See
[Reflective context management](docs/reflective-context.md) for behavior and
settings, [Context curation internals](docs/prune.md) for the session
projection, and [Reflective-context PoC status](docs/reflective-context-poc.md)
for phase-one evidence and next experiments.

## Development

Clone the repository, install its dependencies, and run from source:

```bash
git clone https://github.com/bendelec/reflective-pi
cd reflective-pi
npm install --ignore-scripts
./pi-test.sh
```

`pi-test.sh` can be called from any directory and preserves the caller's
working directory.

Before submitting changes, run:

```bash
npm run check
./test.sh
```

Read [CONTRIBUTING.md](../../CONTRIBUTING.md) before opening an issue or pull
request, and [AGENTS.md](../../AGENTS.md) for repository-specific
implementation, testing, and dependency rules.

## License

MIT, as upstream.
