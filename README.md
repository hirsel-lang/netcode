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
- `hirsel.ai/netcode_wt` (`wt/`) carries `netcode.datagram` batches over one WebTransport
  session (`hirsel.ai/webtransport` over `hirsel.ai/quic`): one application datagram of up to
  1,200 bytes per WebTransport datagram, never split, joined or truncated. The carrier reads
  the room after HTTP/3 framing at `Ready` and follows quic's `DatagramRoomChanged` events
  (`session.take_quic_event`). `session.ready` refuses play when the room is short. When the
  room stays short past the grace period, `session.poll` or `session.send` closes the session
  with `MTU_CLOSE` (`0x4D54`, reason `mtu room=<r> need=<n>`), even when nothing is waiting to
  be sent. The caller owns the endpoints, so the package itself performs no effects.
- `web/datagram_pump.mjs` is the browser half: it moves WebTransport datagrams through a
  preallocated ring to and from the game's Wasm queue as length-prefixed records, applies
  backpressure from `desiredSize`, and rejects `closed` with an `MtuError` on a short path.
  A resolved datagram write only means the browser accepted it.
- `web/fixture/` exercises the datagram contract in a freestanding Wasm module.
- `web/server/` and `web/qualify.mjs` qualify both halves against a local Chrome for Testing:
  the fixture's 1,200-byte frames travel both ways through a seeded userspace UDP relay that
  drops, reorders, rebinds or caps packets. Each run is checked against the relay's counts.
  Run `node web/qualify.mjs SERVER_BIN FIXTURE_WASM CHROME [scenario...]` with
  `PLAYWRIGHT_CORE` pointing at a playwright-core module.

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
  input buffer depth, and a discrete PI+D clock-slew controller with asymmetric
  deadband, hysteresis, and legal hard-snap guards.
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
  eviction guards, and client 4-slot baseline rings with targeted NACK
  `FullState` recovery (no whole-world keyframe storms).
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
  engine over a `FlatVoxelWorld` (`hirsel.ai/voxel` A1 OR/AND pyramids and A3
  15-bit face-pair air connectivity), using 16 independent A1+A3 rays per pair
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
ECN, DSCP and transmit scratch; equal-length runs leave as GSO trains.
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
and performs no allocation.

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
