# hirsel.ai/netcode_rollback

Use one `rollback.History[S, I, D, E]` per interacting group. Put all participants, shared mutable terrain, timers and random state that can affect one another in **one** `S`. Keep independent groups in separate histories. If groups start interacting, start a joint history at a common authoritative tick. Changing the rules, content, rate or seed also starts a new run.

With dependency alias `rb`, the module is `rb.rollback`. The library needs no capabilities. It owns a bounded ring of whole-group snapshots and calls an ordinary function chosen at startup. `start(run, window, max_effects_per_tick, tick, initial, step)` reserves the rings and effect-change scratch once. The configured effect limit is part of the history contract. The following example uses two coupled counters, accepted impulses, ordered transfer decisions and a numeric effect payload.

```hirsel
type Group: key { left: u64, right: u64 }

fn simulate(
    run: rb.rollback.Run,
    before: View[Group],
    batch: View[rb.rollback.Batch[u64, u64]],
) -> rb.rollback.Output[Group, u64] {
    let mut left = before.left
    let mut right = before.right
    for impulse in batch.inputs {
        left += impulse
    }
    for requested in batch.decisions {
        let amount = order.min(requested, left)
        left -= amount
        right += amount
    }
    rb.rollback.Output(
        state: Group(left, right),
        effects: [rb.rollback.Effect(cause: 1, value: right)],
    )
}

fn example() -> Result[Group, rb.rollback.Refusal] {
    let run = rb.rollback.Run(group: 7, seed: 12, rules_revision: 4, content_revision: 8, tick_hz: 60)
    let mut h = rb.rollback.start(run, 32, 2, 0, Group(left: 2, right: 3), simulate)?
    let predicted = rb.rollback.advance(mut h, rb.rollback.Batch(tick: 1, inputs: [1], decisions: [4]))?
    let late = rb.rollback.Batch(tick: 1u64, inputs: [3u64], decisions: [4u64])
    let budget = rb.rollback.Budget(max_steps: 1000000, max_bytes: 4194304)
    let revised = rb.rollback.correct(mut h, take late, budget)?
    let final = rb.rollback.confirm(mut h, 1)?
    Ok(clone(rb.rollback.state(h)))
}
```

Here the first effect predicts 6, the correction reverts 6 and predicts 7, and confirmation commits 7. The final group has 1 on the left and 7 on the right. `advance`, `confirm`, `correct` and `reconcile` return a view of preallocated change scratch. Dispatch it before the next history operation. The step borrows the previous state and batch, so the library does not clone them during replay. The step owns its returned `Output` and may allocate state-owned lists. Never perform presentation or external I/O inside the step.

## Tick and effect rules

* Start at the last completed tick with a positive rate and history window. Each `advance` accepts exactly the next `u64` tick. Supply empty lists for idle ticks. Ticks never wrap. Convert wrapping wire counters before admission.
* A batch is the complete, ordered set of accepted inputs and decisions for that tick. Include external choices such as spawn assignments. The step reads the run, the previous state and the batch. Keep it deterministic. State, input, decision and effect values must be inert. Effect values also require `key` equality.
* `correct(mut h, batch, budget)` restores the preceding whole state, replaces one batch and runs the stored step through the head. `reconcile(mut h, batch, output, budget)` installs an authoritative **post-tick** group state and its complete effect list, confirms through that tick and runs the same step on the remaining batches.
* Identify a cause by `(group, tick, cause)`. Use a stable cause ID, independent of list position. Duplicates within a tick refuse the operation. Present `Predicted` once, undo `Reverted`, and commit `Confirmed` without playing an existing prediction twice. An authoritative cause that was never predicted arrives directly as `Confirmed`. Replay keeps equal causes with equal values silent. Within a tick it emits reversions in old order before additions in new order.
* `confirm` is cumulative and idempotent. Corrections of retained confirmed ticks return `Finalized`. Advancing a full ring retires the oldest batch and retains its state as the next restore point. Unconfirmed effects of that tick revert on retirement. Older corrections return `Expired`. A future correction returns `Future`. For an unavailable correction, obtain a new complete group anchor from the caller.

## Budgets and recordings

A replay stages its replacement suffix and effect changes under one `bound steps` and one `bound bytes`. `Budget` covers the whole replay: every step it runs, the comparison of effects, and everything it allocates until it is installed. One slow tick may use what the others leave. These are logical step and allocation limits, independent of tick rate and game rules. `StepLimit`, `ByteLimit`, `StepFailed` and duplicate causes leave the retained tape and delivery frontier untouched. Retry with a larger allowance or resynchronize.

`start` and `resume` reserve two rings of `window` batches and outputs, and change scratch for `2 * (window + 1) * max_effects_per_tick` entries. The formula covers up to `max_effects_per_tick` old and new effects for every retained tick plus one confirmation or eviction edge. After that `advance`, `confirm` and `with_state_at` allocate nothing themselves; [a law](laws.hirsel) runs them under `bound bytes 0`. The step still allocates the lists its `Output` owns, and an effect whose value owns storage is copied into the scratch. A correction allocates the suffix it stages, within its budget. The window bounds the number of retained batches and outputs plus one anchor. Size the caller’s state, batches, live steps and checkpoints separately.

`checkpoint(h)` copies the retained recording in memory, including the anchor and confirmation frontier. `resume(take saved, simulate)` consumes it with the same step and emits nothing. Read `run`, `tick`, `state` and `recorded` to inspect the trace. Use `with_state_at(h, tick, scoped fn(View[S]) -> T)` for lag compensation. It lends a retained world only during the callback and returns `None` for expired or future ticks. There is no escaping state view and there is no separate `state_at` API. `correct` and `reconcile` take ownership of the replacement batch and, for reconciliation, the authoritative output. Persist batches before eviction if a longer recording is needed.

`first_divergence(a, b, same_state)` compares retained runs, anchor states, ordered inputs and decisions, post-states and effect lists. It requires `key` on inputs and decisions and a caller-supplied state comparison, so states may contain floats. A metadata mismatch reports the anchor tick. Different ranges report the first missing tick. Confirmation timing is excluded. See [the differential law](laws.hirsel) for checkpoint, budget and replay examples.

## State checksums

`new_frame_history(frame, block_size, window, tick)` keeps a fixed-size digest ring for a serialized group state. The initial frame is hashed once with XXH3-64, one digest per block. Call `push_frame` with the complete current byte view and the indexes of blocks changed since the preceding tick. The ring copies unchanged block digests, re-hashes only the supplied indexes, and updates the frame digest by XORing the indexed block contributions. The operation is `noalloc` after startup. The caller owns the serialized state and must list every changed block.

`checksum_at` and `checksum_block_at` inspect a retained tick. `frame_equal_at` compares frame metadata and the combined digest in constant time. `first_diverging_block_at` scans the retained block tables only after a frame mismatch and returns the first block index. `rewind_frame` cuts the head back to a retained tick without changing its digest table. `rehash` is the full-state oracle used by differential checks. The checksum ring is independent of `clock` and has no transport or lobby policy.

`desync_at` packages the compared tick, both combined digests and the localized block index for a report. `make_frame`, `frame_equal` and `first_diverging_block` provide the same operations for two standalone frames.
