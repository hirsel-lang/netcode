# hirsel.ai/netcode

Netcode transports typed game input, authoritative owner state and per-recipient
entity updates. The game defines each payload and its bitstream codec. The server
schedules and packs only what the game exposes to a particular viewer.

- `hirsel.ai/netcode` (root) performs no effects. It builds and parses packets in
  caller-owned buffers, so its callers grant it no authority.
- `hirsel.ai/netcode_io` (`io/`) provides host bindings. `udp.udp_send_one`
  sends a caller-marked ECN/DSCP datagram over `host.udp_send`, and
  `udp.udp_send_batch`/`udp.udp_recv_batch` move `netcode.datagram` batches. A receive loop
  can drain queued packets with `host.udp_try_recv` without arming readiness.
  `fow_unit.spawn_fow_unit` starts a Fog of War worker in a separate unit that reads
  `Latest[FowWorldSnapshot]` and publishes `Latest[VisMatrix]`. The binding
  needs `Net`, `Clock` for receive timestamps, and `Tasks` for the worker.
- `hirsel.ai/netcode_session` (`session/`) imports directional packet keys
  and coordinates input barriers, relay and host transfer.
- `hirsel.ai/netcode_rollback` (`rollback/`) stores bounded history for replay.
- `web/fixture/` exercises the datagram contract in a freestanding Wasm module,
  driven from JavaScript by `drive.mjs`.

## Define the protocol

Choose three `plain + send + cross` types. `I` carries one finalized input,
`O` carries the viewer's authoritative update, and `E` carries a public entity
value for a single viewer. Give both endpoints the same `generic.Codec[I, O, E]`.
See [the benchmark's schema](bench/netcode_bench.hirsel) for a complete example.

| Codec member | Contract |
| --- | --- |
| `empty_input`, `empty_entity` | Initial values for preallocated rings. Validity is tracked separately. |
| `write_input`, `read_input` | Encode one command. The first is full. Later commands can use the preceding, newer input as their base. |
| `write_owner`, `read_owner` | Encode one complete owner update. Netcode carries `ack_input_tick`. |
| `write_entity`, `read_entity` | `None` requests a full value. `Some(base)` supplies the exact projected value identified by the viewer's ACK. |
| `entity_bits` | Exact payload size for the same value and base, in bits. Exclude the record header. |

Use static functions with `bitpack.Writer` and `bitpack.Reader`. Map bitpack
errors through `wire.map_bp_err`. Quantize before projection returns so the
server records the canonical value the client will decode. Both endpoints must
agree on the schema, tick rate and entity capacity. Bound maximum record and
input sizes to the datagram budget. Use `bitpack` scalar deltas for fields that
usually change by a small amount. A record whose encoded size differs from
`entity_bits` fails the build with `InvalidValue`.

## Run a tick

Create `netcode.server(cfg, viewers, cookie_k0, cookie_k1, codec)` and
`netcode.client(cfg, client_id, conn_id, codec)`. A server allocates per-viewer
state only for the half-open `types.ViewerSlice` it owns. The same projection and
ACK stream produce identical snapshots across disjoint slices and a single
full-range server. A new connection calls `transport.activate_peer`.

1. Pass `payload: I` to `transport.client_step_and_build_input`. Its scoped
   prediction callback receives `generic.GameInput[I]` exactly once with the
   assigned tick. The game owns prediction, input latching and validation.
   The 64-slot input ring sends up to 16 contiguous commands newest first.
2. Open the datagram and call `transport.server_handle_input_payload`. On each
   server tick, call `transport.consume_peer_tick(mut peer, server_tick, fallback)`.
   It consumes the command from `peer.input_ring` and records the observed queue
   depth in `peer.queue_mon`, which `transport.server_build_snapshot_plain` packs
   into the snapshot header so the client's clock controller can track the server
   buffer margin instead of drifting forward. The scoped fallback chooses what to
   do with the last real payload during starvation. A buffered command retains
   the original bundle's end tick and view offset.
3. Set `srv.server_tick`. Call `transport.server_build_snapshot_plain` with
   `generic.owner_state(ack_input_tick, owner)` and a scoped
   `fn(u16, u16) -> Option[generic.Projection[E]]`. Seal the result before the
   next build. See the trailer and send timestamp rules below.
4. Open the snapshot and call `transport.client_handle_snapshot_payload`.
   Its scoped reconciliation callback receives `generic.OwnerState[O]` and
   `input.ClientInputRing[I]`. Count how many commands to replay with
   `input.unanswered_ticks(cli.client_tick, own.ack_input_tick)` (which returns
   `0` when equal or when the server is ahead, and wraps cleanly across `u32`),
   cap the count to your replay bound, and look up each command via
   `input.get_client_cmd`. Decode errors and insufficient control capacity leave
   committed history, ACKs and callbacks untouched. Drain accepted controls with
   `transport.client_next_control_event`.

## Recipient visibility and packing

Projection runs once for each slot, including the viewer's own, before any
selection, sent history or encoding. Return `None` for a hidden or absent entity.
Return `Some(generic.Projection(payload, priority, focus))` for a visible one.
Redact the payload and derive both scores from information that this recipient
may observe. Apply the same rule to owner updates, control events, fragments
and trailers, which the game supplies separately.

`fow.step_fow_slice` is an optional voxel visibility source. `fow.FowConfig`
sets geometry, cadence, velocity look-ahead and persistence. Slots start hidden.
Two active slots with equal `Some(group)` values in `shared_visibility` bypass
occlusion. `None` requests geometric testing. Use `fow.vis_get` in the game's
projection when that matrix applies.

Aged candidates go first, then pending removals, the highest `focus_set_max`
optional focus scores, and accumulated priorities. Higher scores win with ties
broken by ascending entity ID. The server measures each payload before writing
it and can fill the remaining space with smaller later candidates. Only written
records enter the sent history. A packet holds at most 255 records. Size the
downlink and `max_age_ticks` for the number and maximum size of visible records.

The server remembers the last 64 packets of each viewer until they are acknowledged.
All viewers of one server share one pool of entity values. Each sent record is a 4-byte
reference to a value, or a removal, so a packet takes memory only for the records it
carried. A new value is compared by `==` with the entity's most recently used values and
shares an equal one. `E` must therefore implement `key`. Viewers with equal projections share
one copy. A viewer never gets a value that differs from its own projection. An ACK releases its
packet and every older record that no later ACK could use.

The pool's capacity is fixed at creation. For `V` viewers, `N = max_entities`,
`P = min(255, N)` records per packet and `G = min(projections_per_entity, V)` it is

    values = min(N * 192 * G, V * (64 * P + N))

Set `projections_per_entity` to the most different values of one entity that the viewers are
sent in one tick: 1 when all see the same, 2 when an entity's owner or team sees more. Within
that setting, and with one snapshot per viewer and tick, no history is ever lost, even when
every entity changes every tick and ACKs arrive 64 packets late. No reference is useful for
longer than 192 ticks, and each tick adds at most `G` values per entity. The second
term is one value for every possible reference, so `projections_per_entity = V` covers viewers
that all differ.

When viewers differ more than the setting allows and the pool fills, the server first releases
baselines older than 192 ticks and records no ACK can use. It then forgets the values of the
oldest sent tick of any viewer, and repeats that until there is room. A viewer that lags or has
its own projections adds at most one value per entity and tick, so it shortens the common
history but cannot take it over. Values of the current tick and acknowledged baselines are
never evicted. If nothing older is left, the new value is not kept. A lost value acts like a
lost packet: the client still applies the record, and its ACK installs no baseline.
`srv.baselines.evicted_values` counts them and `srv.baselines.held_values` is the number now
held. A rising count means the setting is too low.

With `e = sizeof(E)` the server reserves these bytes for history:

    values * (e + 8)                 values, reference counts and owners
    V * 64 * (20 + 128 * ceil(P / 31))   packet headers and records
    V * (21 * N + 8)                 acknowledged baselines and lifetimes
    4 * N * D                        recent values, D = G, or 1 at the second term

The first line and the records are touched only as they are first used, so resident memory
follows the most history ever held at once, not the reservation.

A 32-packet ACK window promotes acknowledged values to delta bases. The client
keeps up to 32 tick references per entity. Delta payloads carry a bit length so
a missing base can request a targeted full update and still decode later
records. References expire before their low-byte tick tag can alias. A removal
repeats until ACKed. Reentry starts a new lifetime even if the removal was lost.
A full update for the same lifetime preserves interpolation samples.

Late join starts with full records. For live resync call
`transport.server_checkpoint(mut srv, viewer)`. This clears that viewer's
replication references while keeping connection counters and pacing. Every
subsequent snapshot carries the new epoch, so the first successfully decoded
packet clears old client history even if earlier packets were lost. Older
epochs are refused. Large views can take several packets to repopulate.

### Datagram batches

`netcode.datagram` is the carrier contract shared by native UDP, WebTransport and
local queues. The caller selects a carrier statically through the module it calls. A `Batch` is caller-owned scratch of
datagrams of at most `payload` bytes (1,200 for a game packet), each with its arrival
or enqueue stamp and source/session generation. No carrier splits, joins or
truncates datagrams. Carriers refuse oversize datagrams before enqueue or send
and count truncated arrivals without delivering partial data. Operations report
`Moved(n)`, `Blocked` or `Closed(reason)`, where `Path(room, need)` means the
carrier can no longer hold one full datagram. `Queue` preallocates bounded receive slots,
displaces the oldest item when full and supports expiry, close, cancel and
generation renewal. `offer_packed`/`pack` are the browser pump's Wasm boundary
encoding (little-endian u32 length, then bytes). The web fixture builds them for
`wasm32-unknown-unknown`.

`udp_send_batch` sends a batch's items as slices of its bytes with the caller's
ECN, DSCP and transmit scratch. Equal-length runs leave as GSO trains. The host
refuses a send marked with a DSCP outside `host.net.udp_dscp`, which allows only 0
by default, with `Denied`.
`udp_recv_batch` receives straight into the batch from the connected peer and
counts stranger, oversize and truncated arrivals instead of delivering them.

### Packet keys

Use `netcode_session.keys.import_packet_keys` once at each native endpoint
after authenticated key establishment. It consumes a local send secret and receive secret for
TLS 1.3 AES-128-GCM/SHA-256. Grant Secret authority to the optional
`hirsel.ai/netcode_session` package. The issuer provides independent, fresh 32-byte
traffic secrets for each direction and session. The client send secret
matches the server receive secret, and the server send secret matches the
client receive secret. Give each handle its sole `traffic_import(send)` or
`traffic_import(receive)` use. Bind delivery to the authenticated peers,
session, direction, protocol version and suite.

Keep the one local sealer, its increasing counter and the receive replay
window for the life of the session. A retransmitted handshake uses the
existing session. A reconnect or a counter reset requires fresh keys.
If import fails, obtain a fresh set of secrets before retrying.

`wire.make_token_crypto_pair` uses public QUIC Initial derivation. Anyone who
knows the token can derive both traffic keys, decrypt packets and forge them.
A token calculated from a nonce, a cookie or a ticket sent in cleartext is
public. The helper is for fixtures or public Initial traffic.

### Benchmark

Build `bench` with `hirsel build bench --release -o /tmp/netcode-bench`. Run the
binary to time input handling and snapshot packing plus sealing for 128 viewers
of 128 moving entities at 60 Hz. It checks every retained entity against the
authoritative value for its tick and enforces the configured age bound.

### Long stalls and tick wraparound

Server and client ticks are `u32` and wrap. Baselines, removals, inputs, prediction
and priority ages compare ticks within half the range, so a session continues across
the wrap. `lagcomp` still clamps for the few ticks around it.

An input bundle that arrives after its newest tick was consumed sets
`ServerInputRing.late_ticks` to how far behind it was. `contiguous_depth` then reports
that distance as a negative depth.

### After a client hitch

A late input is lost and an early one only waits, so the client clock treats them
differently. It dates the last seven acknowledged inputs by their arrival at the server.
When most of them say that the client's inputs now arrive less than half a tick before their
turn, `client_handle_snapshot_payload` returns `HitchSnap(tick)` and the client goes on from
that later tick, with the slowest of the seven 1.5 ticks early. It skips the ticks between and never
goes back or repeats one. Smaller errors, a clock that runs early and single delayed
packets only change the clock speed, by at most 2%.

- If the caller drops the lost time, the snapshot after the next input corrects it, and inputs
  are in time about one uplink delay later.
- If the client's clock stopped too, the correction waits for four new inputs to be
  acknowledged. That takes a round trip and four ticks, then one uplink delay.
- If the caller steps all the lost ticks at once, nothing is corrected. Step them all before
  handling the next snapshot, or drop them. The clock skips outstanding ticks.
  Stepping them later puts the client early.

Callers that use `clock.on_snapshot` directly pass the acknowledged input and the client's
current tick as `clock.SentInput` values.

A snapshot payload that is refused is not acknowledged.

### Unauthenticated datagram admission

Create one `admission.Admission` for the server's unauthenticated receive
path with a private hash key and caller-chosen source and aggregate rates.
Call `admission.admit` with the transport source IP before decoding an
unauthenticated handshake, checking a ticket, creating peer state or sending
a response. Drop a refused datagram. Continue to authenticate established
traffic and maintain its own replay window.

The limiter charges one token from both budgets per admission. It refills
from the caller's monotonic clock. IPv4 and IPv4-mapped IPv6 share one source
budget independent of the source port. A full source set refuses new sources
until an existing entry refills. Each call checks at most four source slots
and performs no allocation. For conditional-charge limiters that only spend
budget on a rejected request or miss, call `admission.check` before doing work
to get the same refusal as `admission.admit` without spending tokens, claiming
a source slot, or advancing the limiter clock, then call `admission.admit`
when charging.

### Application snapshot trailers

Use `server_build_snapshot_plain_with_trailer` to reserve the application
trailer before entity selection. The reservation reduces the space available
under both the datagram cap and the viewer's refilled token bucket. The
returned plaintext length covers the encoded snapshot. The byte counter and
token debit for a built datagram include the trailer exactly once.

Supply the application bytes to `server_seal_snapshot_with_trailer` before
the next build attempt. It checks the reserved length, appends the trailer
and authenticates it together with the snapshot. The receiver opens the
datagram, then separates the application bytes using its trailer format.
The original build and seal entry points use a zero-byte trailer.

Inactive or out-of-slice viewers and budgets below the 96-byte snapshot
admission floor after reservation return `(0, 0, 0)`. A reservation larger
than the configured cap or a mandatory payload that exceeds the remaining
budget returns `Oversize`. Neither outcome spends tokens, increments the
sent counters, or consumes queued fragments or control events.

### Server RTT and explicit rewind

Both snapshot seal functions return `(wire_len, send)`. Keep `send` with the
datagram until its carrier accepts it. Then call
`transport.server_note_snapshot_sent(mut srv, send, sent_ns)` on the same
server. Use the local monotonic acceptance time. For UDP, report the accepted
datagram after `udp_send_one` returns 1, or only the first `k` records after
`udp_send_batch` returns `Moved(k)`. A carrier that queues a packet before
submission must carry its send record through to acceptance. Report accepted
sends before dispatching their ACKs to the owning viewer slice.

Open input with the peer's own opener and replay window, then pass the
authenticated outer header to
`transport.server_handle_input_payload(mut srv, client_id, header, peer_addr, now_ns, plain)`.
Use the local receive timestamp from the same clock as `sent_ns`. Netcode
samples an advancing ACK head with bit 0 set only if it matches an accepted
snapshot within the last 64 built sequence numbers for that peer. The
remaining ACK bits continue to drive delta baselines. Duplicate, reordered
older, stale, future and untracked ACK heads leave the estimate unchanged.
The history uses full counters across the 32-bit wire wrap, and reactivating a
peer invalidates its old send records.

The first RTT sample replaces the initial value and later samples move the
estimate one eighth of the way toward the new elapsed time. The server
ignores client ACK hold time. A client can delay sending its ACK, so the
elapsed time includes that delay and the configured hard rewind cap still
applies. `ServerPeer.srtt_ns` is `None` until the first sample.
`transport.server_rewind_rtt_ns(srv, viewer_id)` returns the usable value
for an active viewer, using 60 ms while the estimate is absent.

Across viewer slices, call
`lagcomp.explicit_rewind_policy(cfg, server_tick, target_id, viewer_end_tick, interp_tick_offset, interp_frac, viewer_srtt_ns, target_interp_delay_ticks)`.
Use the authoritative server tick and config, the input's end tick and view
offset/fraction, the viewer's RTT from the owning slice, and a finite
nonnegative interpolation delay in ticks selected by the server for this
viewer and target. A caller with a scheduler can get the delay from
`priority.viewer_target_interp_delay_ticks`. Use the policy's `base_tick`,
`subtick_alpha`, and `max_rewind_ticks` for the pose query. The policy limits
rewind by both the configured cap and half RTT plus interpolation delay and
40 ms of jitter slack. Callers using `lagcomp.scheduled_rewind_policy` still
derive rewind from the viewer's send schedule and the caller-supplied subtick.

### Interpolation

`predict.sample_remote(buffer, estimated_server_tick)` returns the lower and
upper public values and ticks, `alpha`, `base_tick` and `interp_frac` for a
single delayed render time. The game interpolates its fields. At an endpoint
the two values coincide. `predict.sample_remote_bounded` takes optional bounds
in ticks for holding before and after the retained range.
`predict.remote_sample_at_tick` looks up one exact tick. Removals retire stale
samples even under packet reordering.
