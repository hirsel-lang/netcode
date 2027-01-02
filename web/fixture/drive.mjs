// Drives the built fixture as a browser pump would and checks its datagrams against a JavaScript
// model of the contract: node drive.mjs SDK_DIR, where SDK_DIR is the output of
// `hirsel sdk ts web/fixture --target wasm32-unknown-unknown --output SDK_DIR`.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const sdk = resolve(process.argv[2]);
const {load} = await import(pathToFileURL(`${sdk}/index.js`));
const {digest} = await import(pathToFileURL(`${sdk}/artifact.js`));
const binding = await load(await readFile(`${sdk}/compute.wasm`), {digest});
const limits = {bytes: 8n << 20n, steps: 1n << 32n};
const value = (outcome) => {
  assert.equal(outcome.tag, 'Returned', JSON.stringify(outcome, (_, v) => typeof v === 'bigint' ? `${v}` : v));
  return outcome.value;
};

const PAYLOAD = 1200, SLOTS = 64, MAX_AGE_US = 250_000n, TO_BROWSER = 2, TO_NATIVE = 1;
const datagram = (sequence, direction, length = PAYLOAD) => {
  const bytes = Uint8Array.from({length}, (_, j) => (sequence * 31 + j * 7) & 255);
  new DataView(bytes.buffer).setUint32(0, sequence, true);
  bytes[4] = direction;
  return bytes;
};
const pack = (datagrams) => Buffer.concat(datagrams.flatMap((bytes) => {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  return [length, bytes];
}));

const machine = value(binding.open.modules.fixture.entries.init(limits));
const {inbound} = machine.step.modules.fixture.entries;
const {tick} = machine.step.modules.fixture.entries;
const {report} = machine.view.modules.fixture.entries;
const offer = (now, datagrams, tail = []) =>
  value(inbound(now, new Uint8Array(Buffer.concat([pack(datagrams), Buffer.from(tail)])), limits));
const expected = {corrupt: 0, short: 0, expired: 0, displaced: 0, oversize: 0, truncated: 0, sent: 0, seen: []};
const step = (now, send = 0) => {
  const want = Array.from({length: send}, (_, i) => datagram(expected.sent + i, TO_NATIVE));
  assert.deepEqual(Buffer.from(value(tick(now, send, limits))), pack(want));
  expected.sent += send;
  const {seen, ...counters} = expected;
  assert.deepEqual(Array.from(value(report(limits))), [...Object.values(counters), ...seen]);
};

// A full queue drops its oldest datagrams and keeps the rest in order.
const burst = Array.from({length: SLOTS + 6}, (_, i) => 0x01020300 + i);
assert.equal(offer(0n, burst.map((sequence) => datagram(sequence, TO_BROWSER))), BigInt(burst.length));
expected.displaced = 6;
expected.seen.push(...burst.slice(6));
step(1_000n, 3);

// An oversize datagram is refused alone, and a cut record is counted and never delivered in part.
const cut = pack([datagram(8, TO_BROWSER)]).subarray(0, 700);
assert.equal(offer(2_000n, [datagram(6, TO_BROWSER, PAYLOAD + 1), datagram(7, TO_BROWSER)], cut), 1n);
expected.oversize = 1;
expected.truncated = 1;
expected.seen.push(7);
step(3_000n, SLOTS);

// The pattern check notices a changed byte, and a datagram keeps its own length.
const changed = datagram(9, TO_BROWSER);
changed[PAYLOAD - 1] ^= 1;
offer(4_000n, [changed, datagram(10, TO_BROWSER, 40)]);
expected.corrupt = 1;
expected.short = 1;
step(5_000n);

// Datagrams past the maximum age expire; younger ones are delivered.
offer(10_000n, [datagram(11, TO_BROWSER)]);
offer(12_000n, [datagram(12, TO_BROWSER)]);
expected.expired = 1;
expected.seen.push(12);
step(11_000n + MAX_AGE_US);

machine.close();
