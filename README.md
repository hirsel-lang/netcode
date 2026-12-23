# hirsel.ai/netcode

Realtime multiplayer packet transport, priority-accumulated delta replication,
duel-set scheduling, lag-compensation policy, and visibility gating over
`packet.Sealer`/`packet.Opener`, `hirsel.ai/bitpack`, and `hirsel.ai/voxel`.

The workspace contains:

- `hirsel.ai/netcode` (root) performs no effects. It builds and parses packets in
  caller-owned buffers, so its callers grant it no authority.
- `hirsel.ai/netcode_io` (`io/`) holds the effectful glue: `udp.udp_send_one`
  sends a caller-marked ECN/DSCP datagram over `host.udp_send`, and
  `udp.udp_send_batch`/`udp.udp_recv_batch` move `netcode.datagram` batches. A receive loop
  can drain queued packets with `host.udp_try_recv` without arming readiness.
  `fow_unit.spawn_fow_unit` starts a Fog of War worker in a separate unit that reads
  `Latest[FowWorldSnapshot]` and publishes `Latest[VisMatrix]`. The binding
  needs `Net`, `Clock` for receive timestamps, and `Tasks` for the worker.
- `hirsel.ai/netcode_session` (`session/`) imports directional traffic secrets
  for native sessions. Its binding needs `Secret`.
- `web/fixture/` exercises the datagram contract in a freestanding Wasm module,
  driven from JavaScript by `drive.mjs`.

## Architecture

All scale and budget parameters — entity capacity, tick rate, maximum UDP
datagram size, per-client downlink rate and burst cap, per-channel budgets,
duel-set size, maximum lag-compensation rewind window, maximum entity age,
Ch1 queue and client control-event ring capacities, and Fog of War cadence and
persistence — are supplied by the caller via `types.NetConfig`.

A server owns a `types.ViewerSlice` `start..end` of the viewers and allocates
per-viewer state only for that range; `0..max_entities` serves every viewer.
Several servers with disjoint slices, each fed the same world ring, produce the
same per-viewer snapshots as one full-range server.

- **Wire & Security (`wire`)**: cleartext 7-byte AAD header + AEAD sealing via
  `packet.Sealer`/`packet.Opener`, stateless SipHash-2-4 anti-spoof challenge
  cookies with padded request frames, overflow-safe 256-slot replay protection,
  prefix-compressed 32-bit ACK bitfields with 32 µs hold-time telemetry,
  preallocated Ch0/Ch1 reliable framing, and per-field `bitpack.write_symbol` /
  `bitpack.read_symbol` coding with dedicated static `bitpack.Model` IDs.
- **Clock & Input Buffer (`clock`)**: server-side input-queue depth telemetry,
  outlier-clamped EWMA RTT/jitter + 3-bucket min-RTT tracking, adaptive target
  input buffer depth, a forward jump when inputs would arrive late, and a discrete
  PI+D clock-slew controller with asymmetric deadband and hysteresis otherwise.
- **Redundant Inputs (`input`)**: ACK-driven adaptive redundant input bundles
  (4–16 ticks), tap-edge button latching, fixed-tick movement with sub-tick
  fire timestamps, and server lookahead/past-window DoS bounds.
- **Priority Accumulator & Duel Set (`priority`)**: caller-sized per-viewer
  duel set sent every tick ahead of a priority accumulator with piecewise-linear
  distance weighting, aim-cone and velocity multipliers, combat/event boosts,
  quadratic anti-starvation escalation, a hard age bound (an entity at
  `max_age_ticks` since its last send, or since it entered scope, is sent ahead
  of every boosted, duel and full-state candidate), schedule-derived per-entity
  interpolation delay with smooth class slewing, and a token-bucket pacer.
- **Per-Entity Baselines (`baseline`)**: shared 64-tick world ring,
  per-(viewer, entity) acknowledged baselines, 64-packet sent manifests with
  eviction guards, and client 32-slot baseline rings with targeted NACK
  `FullState` recovery (no whole-world keyframe storms). An entity
  sent every tick decodes from deltas while its acknowledgements return within
  32 ticks. A baseline older than 192 ticks is dropped and the entity is sent as
  a full state, because a delta names its baseline by the low 8 bits of the tick. Netcode owns removal:
  when an entity the client may still hold is despawned or leaves the viewer's
  scope, the snapshot writer sends `DELTA_REMOVE` for it after the aged tier and
  ahead of the other records, and keeps resending it until the client
  acknowledges a snapshot carrying it. A stale state acknowledgement never
  reinstalls the baseline. On receipt the client deletes the entity's baselines
  and interpolation samples (`baseline.remove_client_entity` with the snapshot
  tick, so a newer reappearance survives). A returning entity is sent as a full
  state. Every full state carries the entity's life generation, one wrapping
  byte the server advances for each viewer when the entity first enters that
  viewer's scope and each time it re-enters after a removal was sent, whether
  or not the removal arrived. A full state with a new generation starts a new
  lifetime on the client: it drops the entity's interpolation samples from
  before the record's tick, so the sampler never blends a returning entity with
  its old pose, even when the removal was lost. A full state with the held
  generation (a NACK resync, or one sent before the first ACK) keeps the
  samples, so interpolation continues across it. Game code only despawns or
  de-scopes the entity; nothing hides by age.
- **Prediction & Rollback (`predict`)**: deterministic fixed-tick entity and
  vehicle simulation, 64-tick rollback history, camera-safe exponential visual
  correction, 3-role vehicle seat/turret reconciliation with timeline switch
  blending, and per-entity schedule-derived remote interpolation. The client
  runs no predictor of its own: `client_step_and_build_input` and
  `client_handle_snapshot_payload` take the caller's predict and reconcile
  hooks, which may drive this built-in `ClientPredictor`, the caller's own
  physics, or nothing.
- **Lag-Compensation Policy (`lagcomp`)**: per-target rewind tick calculation
  from each viewer's send schedule, configurable maximum rewind ceiling,
  server-measured RTT plausibility clamping, and hybrid ballistic catch-up
  bounds (delegating hitbox pose storage and ray queries to `hirsel.ai/physics`).
- **Transport (`transport`)**: preallocated zero-allocation hot-loop server and
  client replication engines. A snapshot is encoded in one pass: each chosen
  entity is written straight into the payload and rolled back when it overflows
  the datagram or token-bucket budget, and the scan stops once the remaining
  bits cannot hold the smallest entity record. Ch1 fragments wait in a
  per-viewer FIFO of `ch1_queue_capacity` that refuses a fragment when full.
  Decoded Ch0 control events go to a client ring of `control_ring_capacity`
  that the caller drains with `client_next_control_event`; a payload whose
  events do not fit is refused whole with `CapacityRefused`, to be retried
  after a drain.
- **Fog of War (`fow`)**: staggered-schedule symmetric enemy-only visibility
  engine over a `FlatVoxelWorld` (`hirsel.ai/voxel` OR/AND pyramids and
  15-bit face-pair air connectivity), using 16 independent rays per pair
  with air-safe velocity look-ahead and configurable visibility persistence,
  producing the `VisMatrix` that gates replication. `step_fow_slice` reuses
  scratch held on the engine and allocates nothing per call; the worker unit
  lives in `netcode_io`.

### Datagram batches

`netcode.datagram` is the carrier contract shared by native UDP, WebTransport and
local queues. The caller selects a carrier statically by the module it calls; there
is no carrier sum type or callable dispatch. A `Batch` is caller-owned scratch of
datagrams of at most `payload` bytes (1,200 for a game packet), each with its arrival
or enqueue stamp and source/session generation. No carrier splits, joins or
truncates a datagram: an oversize one is refused before it is queued or sent, and
a truncated arrival is counted, never delivered in part. Operations report
`Moved(n)`, `Blocked` or `Closed(reason)`, where `Path(room, need)` means the
carrier can no longer hold one full datagram. `Queue` is the bounded receive side:
preallocated slots, displace-oldest when full, age expiry, close, cancel and
generation renewal. `offer_packed`/`pack` are the browser pump's Wasm boundary
encoding (little-endian u32 length, then bytes); `web/fixture` builds them for
`wasm32-unknown-unknown`.

`udp_send_batch` sends a batch's items as slices of its bytes with the caller's
ECN, DSCP and transmit scratch; equal-length runs leave as GSO trains. The host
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

### Bench

`bench/run.sh` times one server tick for 128 viewers of 128 moving entities at 60 Hz in release
mode: opening and applying every input, then building and sealing every snapshot. It checks
every state each client holds against the world of that tick and the age bound.

### Long stalls and tick wraparound

Server and client ticks are `u32` and wrap. Baselines, removals, inputs, prediction
and priority ages compare ticks within half the range, so a session continues across
the wrap. `lagcomp` and `input.subtick_fire_time` still clamp for the few ticks around it.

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
  acknowledged: a round trip and four ticks, then one uplink delay.
- If the caller steps all the lost ticks at once, nothing is corrected. Step them all before
  handling the next snapshot, or drop them: ticks still owed at that point are jumped over, and
  stepping them later puts the client early.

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
`transport.server_rewind_rtt_ns(srv, shooter_id)` returns the usable value
for an active shooter, using 60 ms while the estimate is absent.

For a sharded lead, call
`lagcomp.explicit_rewind_policy(cfg, server_tick, target_id, shooter_end_tick, interp_tick_offset, interp_frac, shooter_srtt_ns, target_interp_delay_ticks)`.
Use the authoritative server tick and config, the input's end tick and view
offset/fraction, the shooter's RTT from the owning slice, and a finite
nonnegative interpolation delay in ticks selected by the server for this
viewer and target. A caller with a scheduler can get the delay from
`priority.viewer_target_interp_delay_ticks`. Use the policy's `base_tick`,
`subtick_alpha`, and `max_rewind_ticks` for the pose query. The policy limits
rewind by both the configured cap and half RTT plus interpolation delay and
40 ms of jitter slack. Callers using `lagcomp.scheduled_rewind_policy` still
derive rewind from the viewer's send schedule and the fire subtick.

### Remote poses

Call `predict.sample_remote_pose(buffer, estimated_server_tick)` for a remote
entity's delayed position and velocity in SI units, yaw and pitch in radians,
and packed animation/stance/health, vehicle/seat, and event sequence/type words.
Position, velocity and pitch lerp. Yaw follows the shortest arc, with a negative
arc for an exact half turn. The packed words hold the lower sample until the
upper tick. Before or after the retained range, all fields hold one endpoint.
`lower_tick`, `upper_tick`, and `alpha` identify that bracket or held endpoint.
`base_tick` and `interp_frac` still identify the delayed render clock for rewind.
`predict.sample_remote_pose_bounded(buffer, estimated_server_tick, max_before_ticks, max_after_ticks)`
limits endpoint holding before the oldest retained sample or past the newest
retained sample (`Some(0.0)` refuses holding on that side, `None` holds without
limit). `predict.remote_sample_at_tick(buffer, server_tick)` fetches a retained
sample by exact wire tick, and `predict.rad_to_pitch_q16` is the inverse of
`predict.pitch_q16_to_rad`. `predict.sample_remote_entity` projects
`sample_remote_pose` to position and timestamp.

Each buffer keeps the eight newest distinct server ticks. The first accepted
sample at a tick wins. A late sample can fill a retained slot while the newest
sample continues to set its cadence and priority class. Ordering accounts for
u32 wrap within a half-range of the newest applicable tick. A snapshot removal
drops samples through its tick and rejects late samples from before that boundary.
Applications that track generations in their trailers can apply the same
boundary with `predict.retire_remote_samples` when they know the last retired
tick. Keep a fresh buffer for each session.
