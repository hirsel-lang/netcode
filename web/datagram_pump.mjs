// Browser binding of the netcode datagram carrier: moves WebTransport datagrams between a
// WebTransport session and the game's Wasm compute module, whose side is a
// `netcode.datagram.Queue` fed by `netcode.datagram.offer_packed` and drained by
// `netcode.datagram.pack`. The boundary encoding is a sequence of records, each a little-endian
// u32 length followed by that many bytes.
//
// One application datagram travels as exactly one WebTransport datagram; none is split, joined
// or truncated. Arrivals wait in a preallocated ring of `slots` datagrams of `payload` bytes
// until the next `drain`; a full ring displaces its oldest datagram, and an arrival longer than
// `payload` is refused. Every datagram not handed on is counted once under one reason.
//
// A resolved write only means the browser accepted the datagram; it says nothing about
// delivery. When the session's datagram room is below `payload`, `send` sends nothing for up to
// `graceMs`, then closes the session with MTU_CLOSE and rejects `closed` with an MtuError.

/** WebTransport close code (`MT`) for a path that can no longer carry one full datagram. */
export const MTU_CLOSE = 0x4d54;

export class MtuError extends Error {
  constructor(room, need, side) {
    super(`datagram room ${room} B is below the required ${need} B (${side})`);
    this.name = 'MtuError';
    this.room = room;
    this.need = need;
    this.side = side;
  }
}

/** Parse the server's MTU close reason `mtu room=<room> need=<need>`. */
function mtuFromReason(reason) {
  const m = /^mtu room=(\d+) need=(\d+)$/.exec(reason ?? '');
  return m ? new MtuError(Number(m[1]), Number(m[2]), 'server') : new MtuError(NaN, NaN, 'server');
}

/**
 * Start pumping datagrams for a ready WebTransport session.
 * @param {WebTransport} wt a session whose `ready` has resolved
 * @param {{payload?: number, slots?: number, graceMs?: number, outgoingMaxAgeMs?: number,
 *   outgoingHighWaterMark?: number, now?: () => number}} options
 */
export function datagramPump(wt, options = {}) {
  const payload = options.payload ?? 1200;
  const slots = options.slots ?? 64;
  const graceMs = options.graceMs ?? 1500;
  const now = options.now ?? (() => performance.now());
  const ring = new Uint8Array(slots * payload);
  const lens = new Uint32Array(slots);
  const stamps = new Float64Array(slots);
  const packed = new Uint8Array(slots * (payload + 4));
  const packedView = new DataView(packed.buffer);
  let head = 0;
  let queued = 0;
  let shortSince = null;
  let ended = null;
  const counters = {
    received: 0, displaced: 0, oversize: 0, delivered: 0,
    written: 0, refused: 0, blocked: 0, rejected: 0,
  };
  const knobs = {};
  for (const [key, value] of [['outgoingMaxAge', options.outgoingMaxAgeMs],
    ['outgoingHighWaterMark', options.outgoingHighWaterMark]]) {
    if (value === undefined) continue;
    try { wt.datagrams[key] = value; } catch { /* not settable in this browser */ }
    knobs[key] = wt.datagrams[key] ?? null;
  }
  const reader = wt.datagrams.readable.getReader();
  const writer = wt.datagrams.writable.getWriter();
  void writer.closed.catch(() => {});

  function arrive(v) {
    if (v.length > payload) {
      counters.oversize += 1;
      return;
    }
    if (queued === slots) {
      head = (head + 1) % slots;
      queued -= 1;
      counters.displaced += 1;
    }
    const slot = (head + queued) % slots;
    ring.set(v, slot * payload);
    lens[slot] = v.length;
    stamps[slot] = now();
    queued += 1;
    counters.received += 1;
  }
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      arrive(value);
    }
  })().catch(() => {});

  const closed = wt.closed.then(
    (info) => {
      if (ended) throw ended;
      if (info?.closeCode === MTU_CLOSE) throw mtuFromReason(info.reason);
      return info;
    },
    (error) => { throw ended ?? error; },
  );
  void closed.catch(() => {});

  function fail(error) {
    ended = error;
    wt.close({ closeCode: MTU_CLOSE, reason: `mtu room=${error.room} need=${error.need}` });
    return error;
  }

  return {
    counters,
    knobs,
    closed,
    /** Application bytes one datagram can carry now, as the browser reports it. */
    room: () => wt.datagrams.maxDatagramSize,
    /** The capacity check before play; closes the session and throws MtuError when short. */
    ready() {
      const room = wt.datagrams.maxDatagramSize;
      if (room < payload) throw fail(new MtuError(room, payload, 'browser'));
    },
    /**
     * Move every queued arrival into the packed boundary encoding, oldest first. The returned
     * view is valid until the next drain.
     */
    drain() {
      let at = 0;
      while (queued > 0) {
        const len = lens[head];
        packedView.setUint32(at, len, true);
        packed.set(ring.subarray(head * payload, head * payload + len), at + 4);
        at += 4 + len;
        head = (head + 1) % slots;
        queued -= 1;
        counters.delivered += 1;
      }
      return packed.subarray(0, at);
    },
    /**
     * Write each record of `records` as one datagram. Returns the number written; the rest of a
     * call that met a full outgoing queue are counted `blocked`, oversize ones `refused`.
     */
    send(records) {
      if (ended) return 0;
      const room = wt.datagrams.maxDatagramSize;
      const view = new DataView(records.buffer, records.byteOffset, records.byteLength);
      let total = 0;
      for (let at = 0; at + 4 <= records.length; at += 4 + view.getUint32(at, true)) total += 1;
      if (room < payload) {
        shortSince ??= now();
        if (now() - shortSince > graceMs) fail(new MtuError(room, payload, 'browser'));
        counters.blocked += total;
        return 0;
      }
      shortSince = null;
      let written = 0;
      let at = 0;
      for (let i = 0; i < total; i += 1) {
        const len = view.getUint32(at, true);
        const start = at + 4;
        at = start + len;
        if (len > payload || start + len > records.length) {
          counters.refused += 1;
          continue;
        }
        if (writer.desiredSize !== null && writer.desiredSize <= 0) {
          counters.blocked += total - i;
          break;
        }
        writer.write(records.slice(start, start + len)).catch(() => { counters.rejected += 1; });
        written += 1;
      }
      counters.written += written;
      return written;
    },
    close(code, reason) {
      wt.close({ closeCode: code, reason });
    },
  };
}
