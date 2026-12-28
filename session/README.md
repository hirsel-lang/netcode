# hirsel.ai/netcode_session

The `session` module coordinates a fixed roster over authenticated datagrams.
The `keys` module imports directional packet keys. The application supplies the
deterministic simulation, canonical input and state encodings, peer identities
and carrier. The package opens no sockets and runs no service.

## Choose the authority boundary

Use `Shared` only when every participant can simulate the entire world,
including random state and pending decisions. All peers must agree on initial
state, rules, content, tick rate and roster. Assign a unique room and epoch
to this run. Each authenticated peer must send the same single input to every
participant for a tick. Conflicting submissions are an error. A participant
that equivocates can fork the simulation. Compare checkpoints and stop on
divergence. This protocol provides deterministic lockstep among cooperating peers.

Use `ServerOnly` for hidden state, per-recipient projections or server-owned
decisions. Pass empty initial bytes. Only opaque relay between the server
and a member is available. The shared input, recovery, commit and handoff
operations return `AuthorityDenied`. Keep hidden simulation state on the server.

## Advance the shared simulation

1. Call `session.start(Shared, room, epoch, host, peers, tick, window, initial)`
   on each participant. Use the last completed tick and the canonical state
   bytes at that tick. Supply 1–256 distinct `u16` IDs including the host.
   The recovery window is 1–64 ticks. Room, epoch and ticks are `u64`.
2. Construct `session.Input(slot: session.Slot(room, epoch, tick, peer), data)`
   for a future tick with up to 1024 bytes of application input. Submit it
   locally and send `Submit(input)` to the other members. Use the same
   application codec at every endpoint. Bind the sender in
   `session.submit(mut s, sender, input)` to the channel that opened the packet.
3. `session.inputs(s)` returns exactly one input per peer for the next tick,
   sorted by numeric peer ID, or `Incomplete`. Apply that batch once, in
   order, and call `session.commit(mut s, state)` with the resulting canonical
   state bytes. Save the returned checkpoint with that state. Commit checks
   completeness again and advances exactly one tick.
4. Send `Request(slot)` for entries in `session.missing(s)` to each original
   owner. On that owner verify that the request names its own input, then
   send `Submit(session.recover(s, slot)?)` with a fresh packet sequence.
   Repeat requests within the application's retry budget. Never fill gaps
   with predicted commands. The ring holds the last `window` completed
   ticks plus the next `window` ticks. Outside that interval recovery returns
   `OutsideWindow`. An unfilled slot returns `Unavailable`. If the owner
   cannot recover, pause or agree on a new session from a common state.

## Relay a packet

Use `session.encode` before `netcode.wire.seal_packet`. Keep one increasing
counter per directional key. After authenticated key establishment,
`keys.import_packet_keys` consumes the two traffic secrets as before.
Use distinct keys for each peer pair and direction. Keep the replay window
with its opener across host changes. A sequence reset requires new keys.

A relay binds an authenticated ingress to `sender` and a destination link to
`destination` and its output batch. Authenticate `session.Route` on ingress.
`session.relay(s, sender, destination, route, sealed, mut out, now_ns, generation)`
checks the room, epoch, membership and both endpoints before appending the
unchanged packet to a `netcode.datagram.Batch`. The caller supplies the
outbound carrier generation separately from the session epoch. A refused
packet leaves the batch unchanged. Drain it using the existing UDP, WebTransport
or local queue carrier. The relay never needs the endpoint traffic keys.
At the receiver call `netcode.wire.open_packet`, verify the session packet
type and connection, and then `session.decode` on the entire plaintext.

## Transfer the host

Pause at a committed tick. The current host sends `Transfer(at, successor)`
over its authenticated links, where `at = session.checkpoint(s)`. Each replica,
including the old host, calls
`session.handoff(mut s, sender, at, successor, state)` with its local bytes.
The new host must be another roster member. The local checkpoint must agree
on the room, epoch, host, tick, SHA-256 state digest and history. The history
binds the initial sorted roster and state, each ordered batch with its
resulting state, and each host change. Matching only the current state is
insufficient. A refusal leaves the whole session unchanged.

The returned checkpoint keeps the tick and state, changes the host and
increments the epoch. Clear queued old traffic and resubmit future inputs
under the new epoch. Resume once all participants acknowledge the same
checkpoint. Tick and epoch exhaustion are explicit. This is a coordinated
transfer with a fixed roster. It requires the old host and provides no
election or recovery of an absent peer's hidden state.

## Deterministic law

Run `hirsel test session --exact hirsel.ai/netcode_session@1/laws/law_session_consensus_relay_and_handoff`
from the workspace root. The law explores two ticks of reordered and repeated
deliveries with `std.model`, sends sealed messages through bounded local
datagram queues in both directions, and verifies loss recovery, handoff,
divergence detection and authority refusals. It requires no network grants.
