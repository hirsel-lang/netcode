# Kickback

Two players contest one ball on a straight court. Left strikes first. If Right
retreats, Left scores. If Right steps in, the return can win the point. The
example plays both outcomes in one native process and checks the result.

Run from the Netcode repository root with Hirsel on your path.

```sh
hirsel run examples --locked
```

To keep a native executable, build it and run it directly.

```sh
hirsel build examples --locked -o kickback
./kickback
```

The program prints the packet order, winner and final position, then the
hosted match result. A failed assertion stops the run. The only process
grants are `Stdout` and `Tasks`. The UDP sockets and clock come from
`std.sim.udp` and `std.sim.world`. Public fixture tokens make packet keys
reproducible. For live sessions, establish peer identities and import fresh
directional secrets as described in the [session guide](../session/README.md).

## Follow the point

1. [The court](court.hirsel) places two paddles and a ball, all dynamic,
   in a zero-gravity world. At 60 Hz, player commands set paddle velocities
   and `physics.step_world` resolves the contacts. Crossing either goal at
   1,150 mm ends play. Positions and ball speed are rounded to millimetres
   and millimetres per second. The step rebuilds three spheres from these
   values, with sleeping and warm starting disabled. This makes the small
   court plus the winner the entire replay state.
2. [The peers](peers.hirsel) seal each player's input, open it at the
   server, ingest its redundant bundle and consume the command for that
   tick. [The codec](messages.hirsel) gives Netcode an input byte, a whole
   court update and a player record. Changing Right's queued move changes
   Right's snapshot. Left's plaintext and sent history must stay identical.
   Only completed moves appear in the shared court update.
3. [The link](flight.hirsel) cuts the first snapshot and delays the
   second until 200 ms. The tick 5 resync passes through a server-only
   relay and arrives first at 170 ms. Netcode rejects tick 2 because
   it belongs to the old checkpoint. A spectator connects at tick 5 with
   its own transport, keys and empty history.
4. [The prediction](rally.hirsel) assumes Right retreats. Left sees a goal
   before learning about the return. The client keeps 12 ticks for the
   entire interacting group. A one-step budget must refuse the correction
   without losing that goal. The retry allows 50 million Hirsel steps and
   64 MiB, installs the post-tick 5 court and replays ticks 6 through 10.
   [The driver](main.hirsel) checks every retained state from tick 5 against
   the spectator's run, compares that run with the server, and checks that
   Left's goal was reverted and Right's goal confirmed once.

## Host the same game locally

[The hosted example](hosted.hirsel) runs the same point with two `Shared`
replicas. Each peer sends a sealed input through `session.relay`. A missing
tick 2 input stalls the host until it requests the slot and the other player
resends the command. The peers compare committed checkpoints, transfer the
host role at tick 5 and finish in the new epoch. Their final court must match
the server simulation.

For the hidden-move game, `ServerOnly` starts with empty state. A relay may
forward a sealed server snapshot unchanged. Shared input submission,
peer-to-peer forwarding and host transfer must all return `AuthorityDenied`.
