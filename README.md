# hirsel.ai/netcode

Pure-Hirsel realtime multiplayer UDP transport, priority-accumulated delta
replication, duel-set scheduling, lag-compensation policy, and visibility
gating over `host.udp_*`, `packet.Sealer`/`packet.Opener`, `hirsel.ai/bitpack`,
and `hirsel.ai/voxel`.

## Architecture

All scale and budget parameters — entity capacity, tick rate, maximum UDP
datagram size, per-client downlink rate and burst cap, per-channel budgets,
duel-set size, maximum lag-compensation rewind window, and Fog of War cadence
and persistence — are supplied by the caller via `types.NetConfig`.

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
  quadratic anti-starvation escalation, schedule-derived per-entity
  interpolation delay with smooth class slewing, and a token-bucket pacer.
- **Per-Entity Baselines (`baseline`)**: shared 64-tick world ring,
  per-(viewer, entity) acknowledged baselines, 64-packet sent manifests with
  eviction guards, and client 4-slot baseline rings with targeted NACK
  `FullState` recovery (no whole-world keyframe storms).
- **Prediction & Rollback (`predict`)**: deterministic fixed-tick entity and
  vehicle simulation, 64-tick rollback history, camera-safe exponential visual
  correction, 3-role vehicle seat/turret reconciliation with timeline switch
  blending, and per-entity schedule-derived remote interpolation.
- **Lag-Compensation Policy (`lagcomp`)**: per-target rewind tick calculation
  from each viewer's send schedule, configurable maximum rewind ceiling,
  server-measured RTT plausibility clamping, and hybrid ballistic catch-up
  bounds (delegating hitbox pose storage and ray queries to `hirsel.ai/physics`).
- **Transport (`transport`)**: preallocated zero-allocation hot-loop server and
  client replication engines over batched `host.udp_send` / `host.udp_recv`.
- **Fog of War (`fow`)**: separate-unit (`task.spawn_unit`) staggered-schedule
  symmetric enemy-only visibility engine reading `Latest[FowWorldSnapshot]`
  (`Shared[FlatVoxelWorld]` over `hirsel.ai/voxel` A1 OR/AND pyramids and A3
  15-bit face-pair air connectivity), using 16 independent A1+A3 rays per pair
  with air-safe velocity look-ahead and configurable visibility persistence,
  publishing `Latest[VisMatrix]` to gate replication.
