# Peer channels

Peer channels let two rxpi sessions on the same machine exchange messages while both stay interactive. Each session keeps its own context; a channel only delivers short, explicit messages — it does not share history or files.

Channels are human-gated: opening one asks the receiving session's user to accept, with a message budget and expiry. Agents then use the `send_to_session` tool to talk over the armed channel.

## Opening a channel

In each session, `/channel` manages channels:

| Command | Description |
|---|---|
| `/channel id` | Show this session's id (and copy it to the clipboard) |
| `/channel status` | Show open channels, budgets, and expiry |
| `/channel open` | Pick a running session from a list and open a channel to it |
| `/channel open <peer-id> [--ttl min] [--budget n]` | Open directly by session id |
| `/channel close [peer-id]` | Close one channel, or all when omitted |

The picker lists live sessions with their names and working directories. Opening copies the peer's session id to the clipboard and shows it, so you can tell the agent who to talk to.

The receiving session gets an accept dialog with timeout and message-budget inputs. Accepting arms the return channel automatically, so both directions work without a second manual open. Declining (or letting the dialog time out) leaves the opener waiting; it can retry.

Defaults: 30 minutes expiry, 20 messages budget per direction. Channels are per-run: restarting or reloading a session closes them.

## Messaging

Agents send with the `send_to_session` tool:

- `peer` must be the peer's **session id** (a UUID), never the session name. Ids are shown by `/channel open` and `/channel status`.
- Messages arrive labeled `[peer-channel from <name> (<cwd>), session id <id>]` after the receiver's current turn. They are not user input.
- Replies are explicit: the receiving agent answers by calling its own `send_to_session`. Nothing is automatic.
- Each accepted delivery consumes one unit of the receiver-side budget. At zero, sends fail until the channel is re-armed.

Keep exchanges short and goal-directed. If delivery fails (channel closed, expired, budget exhausted), report it to the user instead of retrying in a loop.

## Subagent channels

Running [subagents](prompt-templates.md#run-templates-as-subagents) get an automatic channel to their parent, opened without an accept prompt. It is an emergency fallback for genuinely blocking ambiguity, not a coordination tool: instructions should be self-contained, and the child is told to prefer stating a reasonable assumption in its final result over asking. The child's task text carries the parent's session id and these rules. A shared budget (`subagents.channelBudget`, default 10) covers **both** directions combined and is enforced by the parent; when it runs out, the child finishes and puts open questions in its final result. The channel closes when the job ends.

## RPC mode

In [RPC mode](rpc.md) the accept gate is forwarded to the client as a `confirm` extension-UI request, and channel state is available through events (`peer_channels_changed`, `peer_channel_notice`) and commands (`get_peer_channels`, `list_peer_sessions`, `open_peer_channel`, `close_peer_channel`). See [RPC commands](rpc-commands.md#peer-channels).

## Transport

Sessions listen on Unix domain sockets at `<agent-dir>/ipc/<session-id>.sock` (directory `0700`, socket `0600`). The wire protocol is newline-delimited JSON with `hello` (arm announcement), `info` (identity probe), and `send` (message delivery) requests. A stale socket from a crashed session is replaced on startup; a socket owned by a live process is never taken over.
