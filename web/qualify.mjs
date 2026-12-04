// Qualification of the netcode WebTransport carrier: local Chrome for Testing running the Wasm
// fixture and datagram_pump.mjs against the native qualify server (netcode_wt), through a
// seeded userspace UDP relay that drops, reorders, caps or rebinds traffic. Every check compares
// against an independent count: the relay's own tallies, the generators' sequence numbers and
// the fixed 1,200-byte layout. No tc/netem, no sysctls.
//
//   node web/qualify.mjs SERVER_BIN FIXTURE_WASM CHROME [scenario...]
//
// playwright-core is resolved from $PLAYWRIGHT_CORE (a module path) or the default resolver.
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? 'playwright-core');
const [serverBin, fixtureWasm, chromePath, ...only] = process.argv.slice(2);
const here = dirname(fileURLToPath(import.meta.url));
const pumpSource = readFileSync(join(here, 'datagram_pump.mjs'));
const wasmBytes = readFileSync(fixtureWasm);
const PAYLOAD = 1200;
const MTU_CLOSE = 0x4d54;

// Deterministic PRNG (mulberry32) so a failing run replays.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// UDP relay between the browser (one client address) and the server. `up` is browser→server.
async function relay(serverPort, seed) {
  const random = rng(seed);
  const front = createSocket('udp4');
  front.bind(0, '127.0.0.1');
  await once(front, 'listening');
  const cfg = { up: { loss: 0, reorder: 0 }, down: { loss: 0, reorder: 0 }, cap: Infinity };
  const blank = () => ({ forwarded: 0, dropped: 0, droppedLarge: 0, reordered: 0, capped: 0 });
  const stats = { up: blank(), down: blank(), rebinds: 0 };
  const held = { up: null, down: null };
  let client = null;
  let back = null;
  let target = serverPort;
  const backs = [];
  async function newBack() {
    const s = createSocket('udp4');
    s.bind(0, '127.0.0.1');
    await once(s, 'listening');
    s.on('message', (m) => pass('down', m));
    backs.push(s);
    back = s;
  }
  function emit(dir, m) {
    if (dir === 'up') back.send(m, target, '127.0.0.1');
    else if (client) front.send(m, client.port, client.address);
    stats[dir].forwarded += 1;
  }
  function pass(dir, m) {
    const c = cfg[dir];
    const st = stats[dir];
    if (m.length > cfg.cap) {
      st.capped += 1;
      return;
    }
    if (random() < c.loss) {
      st.dropped += 1;
      if (m.length >= PAYLOAD) st.droppedLarge += 1;
      return;
    }
    if (!held[dir] && random() < c.reorder) {
      const h = { m, timer: setTimeout(() => { if (held[dir] === h) { held[dir] = null; emit(dir, m); } }, 15) };
      held[dir] = h;
      return;
    }
    emit(dir, m);
    const h = held[dir];
    if (h) {
      held[dir] = null;
      clearTimeout(h.timer);
      emit(dir, h.m);
      st.reordered += 1;
    }
  }
  await newBack();
  front.on('message', (m, rinfo) => {
    client ??= { address: rinfo.address, port: rinfo.port };
    pass('up', m);
  });
  return {
    port: front.address().port,
    cfg,
    stats,
    retarget(p) { target = p; },
    async rebind() { stats.rebinds += 1; await newBack(); },
    close() { front.close(); for (const s of backs) s.close(); },
  };
}

function page(origin) {
  return createServer((q, r) => {
    if (q.url === '/pump.mjs') { r.writeHead(200, { 'Content-Type': 'text/javascript' }); r.end(pumpSource); return; }
    if (q.url === '/fixture.wasm') { r.writeHead(200, { 'Content-Type': 'application/wasm' }); r.end(wasmBytes); return; }
    r.writeHead(200, { 'Content-Type': 'text/html' });
    r.end('<!doctype html><title>netcode wt qualification</title>');
  });
}

// Runs inside the page: one session of the fixture over the pump.
async function browserRun({ port, hashes, plan }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const { datagramPump, MTU_CLOSE } = await import('/pump.mjs');
  const response = await fetch('/fixture.wasm');
  const { module, instance } = await WebAssembly.instantiateStreaming(response, {});
  const desc = JSON.parse(new TextDecoder().decode(WebAssembly.Module.customSections(module, 'hirsel.compute.v2')[0])).descriptor;
  const ids = new Map(desc.entries.map((row) => [row.path.at(-1), row.id]));
  const e = instance.exports;
  function call(name, input = new Uint8Array(0)) {
    let s = e.hc_begin(ids.get(name), input.length, 120000000n, 24000000000n, 0n, 0n);
    if (s) throw Error(`${name} begin ${s}`);
    try {
      const control = new Uint32Array(e.memory.buffer, e.hc_control(), 10);
      new Uint8Array(e.memory.buffer, control[2], input.length).set(input);
      s = e.hc_run();
      if (s) throw Error(`${name} failed ${s}`);
      const c = new Uint32Array(e.memory.buffer, e.hc_control(), 10);
      return new Uint8Array(e.memory.buffer, c[4], c[5]).slice();
    } finally { e.hc_release(); }
  }
  call('init');
  const nowUs = () => BigInt(Math.round(performance.now() * 1000));
  const serverCertificateHashes = hashes.map((hex) => ({ algorithm: 'sha-256', value: Uint8Array.from(hex.match(/../g), (o) => parseInt(o, 16)) }));
  const wt = new WebTransport(`https://127.0.0.1:${port}/q`, { serverCertificateHashes, requireUnreliable: true });
  const res = { plan };
  try { await wt.ready; } catch (err) { return { ...res, connectError: String(err) }; }
  const pump = datagramPump(wt, { payload: 1200, slots: 64, graceMs: 1500, outgoingMaxAgeMs: 200, outgoingHighWaterMark: 64 });
  let closed = null;
  pump.closed.then((info) => { closed = { closeCode: info.closeCode, reason: info.reason }; },
    (err) => { closed = { error: err.name, room: err.room, need: err.need, side: err.side, message: err.message }; });
  res.roomAtReady = pump.room();
  try { pump.ready(); res.ready = true; } catch (err) { res.ready = err.name; }
  const record = (bytes) => { const r = new Uint8Array(4 + bytes.length); new DataView(r.buffer).setUint32(0, bytes.length, true); r.set(bytes, 4); return r; };
  const control = (bytes) => pump.send(record(Uint8Array.from(bytes)));
  function tick(send) {
    const inb = pump.drain();
    const a = new Uint8Array(12 + inb.length);
    const av = new DataView(a.buffer);
    av.setBigUint64(0, nowUs(), true);
    av.setUint32(8, inb.length, true);
    a.set(inb, 12);
    call('inbound', a);
    const t = new Uint8Array(12);
    const tv = new DataView(t.buffer);
    tv.setBigUint64(0, nowUs(), true);
    tv.setUint32(8, send, true);
    const out = call('tick', t);
    pump.send(out.subarray(4));
  }
  const rooms = new Set([pump.room()]);
  await sleep(100);
  control([0xfe, plan.serverRate]);
  const t0 = performance.now();
  while (performance.now() - t0 < plan.durationMs && !closed) {
    tick(plan.browserRate);
    rooms.add(pump.room());
    await sleep(5);
  }
  if (plan.end === 'path') {
    // A game keeps sending while the path is short; the session must end with an MTU error.
    while (performance.now() - t0 < plan.pathWaitMs && !closed) { tick(plan.browserRate); await sleep(5); }
    res.closedAtMs = Math.round(performance.now() - t0);
  }
  if (!closed) control([0xfe, 0]);
  const t1 = performance.now();
  while (performance.now() - t1 < 400 && !closed) { tick(0); await sleep(5); }
  const words = call('report');
  const wv = new DataView(words.buffer);
  const n = wv.getUint32(0, true);
  const list = Array.from({ length: n }, (_, i) => wv.getUint32(4 + 4 * i, true));
  res.fixture = { corrupt: list[0], short: list[1], expired: list[2], displaced: list[3], oversize: list[4], truncated: list[5], sent: list[6], seqs: list.slice(7) };
  if (!closed) {
    if (plan.end === 'browser') wt.close({ closeCode: 7, reason: 'bye' });
    else if (plan.end === 'server') control([0xfd]);
  }
  const deadline = performance.now() + 4000;
  while (!closed && performance.now() < deadline) await sleep(20);
  res.closed = closed;
  res.pump = pump.counters;
  res.knobs = pump.knobs;
  res.browserRooms = [...rooms];
  res.mtuClose = MTU_CLOSE;
  return res;
}

const SCENARIOS = {
  clean: { maxMtu: 1452, durationMs: 2000, browserRate: 1, serverRate: 1, end: 'browser' },
  lossy: { maxMtu: 1452, durationMs: 3000, browserRate: 1, serverRate: 1, end: 'browser', loss: 0.05, reorder: 0.1 },
  rebind: { maxMtu: 1452, durationMs: 2500, browserRate: 1, serverRate: 1, end: 'browser', rebindAtMs: 800 },
  shrink: { maxMtu: 1452, durationMs: 1500, pathWaitMs: 20000, browserRate: 1, serverRate: 1, end: 'path', capAtMs: 800, cap: 1210 },
  refuse: { maxMtu: 1200, durationMs: 1000, pathWaitMs: 2000, browserRate: 1, serverRate: 1, end: 'path' },
  serverclose: { maxMtu: 1452, durationMs: 1000, browserRate: 1, serverRate: 1, end: 'server' },
};

function parseReport(line) {
  return Object.fromEntries(line.slice('report '.length).split(' ').map((kv) => {
    const [k, v] = kv.split('=');
    return [k, /^\d+$/.test(v) ? Number(v) : v];
  }));
}

function inOrderUnique(seqs, limit) {
  const seen = new Set();
  let inversions = 0;
  for (let i = 0; i < seqs.length; i += 1) {
    if (seen.has(seqs[i]) || seqs[i] >= limit) return { ok: false, inversions };
    seen.add(seqs[i]);
    if (i > 0 && seqs[i] < seqs[i - 1]) inversions += 1;
  }
  return { ok: true, inversions };
}

async function run(browser, origin, name, plan, relayed, child) {
  const lines = [];
  let onReady;
  let onCarrier;
  const readiness = new Promise((res) => { onReady = res; });
  const carrier = new Promise((res) => { onCarrier = res; });
  createInterface({ input: child.stdout }).on('line', (l) => {
    lines.push(l);
    if (l.startsWith('ready ')) onReady(l);
    if (l.startsWith('carrier ')) onCarrier(l);
  });
  const exited = once(child, 'exit');
  const [, serverPort, ...hashes] = (await readiness).split(' ');
  relayed.retarget(Number(serverPort));
  if (plan.loss) Object.assign(relayed.cfg.up, { loss: plan.loss, reorder: plan.reorder }), Object.assign(relayed.cfg.down, { loss: plan.loss, reorder: plan.reorder });
  carrier.then(() => {
    if (plan.rebindAtMs) setTimeout(() => relayed.rebind(), plan.rebindAtMs);
    if (plan.capAtMs) setTimeout(() => { relayed.cfg.cap = plan.cap; }, plan.capAtMs);
  });
  const p = await browser.newPage();
  await p.goto(origin);
  const out = await p.evaluate(browserRun, { port: relayed.port, hashes, plan });
  await p.close();
  const timer = setTimeout(() => child.kill(), 8000);
  await exited;
  clearTimeout(timer);
  relayed.close();
  const reportLine = lines.find((l) => l.startsWith('report ')) ?? '';
  const seqLine = lines.find((l) => l.startsWith('seqs ')) ?? 'seqs ';
  const server = reportLine ? parseReport(reportLine) : null;
  const serverSeqs = seqLine.length > 5 ? seqLine.slice(5).split(',').map(Number) : [];
  if (process.env.QUALIFY_DEBUG) for (const l of lines) if (!l.startsWith('seqs ')) console.log(`server ${name}: ${l}`);
  return judge(name, plan, out, server, serverSeqs, relayed.stats, lines);
}

function judge(name, plan, b, s, serverSeqs, relay, lines) {
  const checks = [];
  const check = (label, ok, detail) => checks.push({ label, ok: Boolean(ok), detail });
  const rooms = lines.filter((l) => l.startsWith('room ')).map((l) => Number(l.split(' ')[1]));
  const carrierLine = lines.find((l) => l.startsWith('carrier ')) ?? '';
  if (name === 'refuse') {
    const line = lines.find((l) => l.startsWith('carrier refused path:')) ?? '';
    const [, room] = /path:(\d+):1200$/.exec(line) ?? [];
    check('native refuses play before any datagram: Path(room < 1,200)', room && Number(room) < PAYLOAD && s?.queued === 0 && s?.intact === 0, line);
    check('browser refuses play: ready throws MtuError, room < 1,200', b.ready === 'MtuError' && b.roomAtReady < PAYLOAD, { ready: b.ready, room: b.roomAtReady });
    check('browser closed rejects with MtuError (need 1,200, room < 1,200)', b.closed?.error === 'MtuError' && b.closed.need === PAYLOAD && b.closed.room < PAYLOAD, b.closed);
    check('no application datagram moved either way', b.pump.written === 0 && b.pump.received === 0, b.pump);
    return { name, checks, server: s, browser: { ...b, fixture: { ...b.fixture, seqs: b.fixture.seqs.length } }, relay, rooms, carrierLine };
  }
  check('browser room ≥ 1,200 at ready', b.roomAtReady >= PAYLOAD, b.roomAtReady);
  if (plan.end === 'path') {
    const pathLine = lines.find((l) => /^carrier (refused|closed) path:/.test(l)) ?? '';
    const [, room, need] = /path:(\d+):(\d+)/.exec(pathLine) ?? [];
    check('server ends with Path(room < need, need 1,200)', pathLine && Number(room) < PAYLOAD && Number(need) === PAYLOAD, pathLine);
    check('browser closed with the server MtuError carrying its room/need', b.closed?.error === 'MtuError' && b.closed.side === 'server' && b.closed.room === Number(room) && b.closed.need === PAYLOAD, b.closed);
    check('server report end=path', s?.end === `path:${room}:${need}`, s?.end);
    if (name === 'shrink') check('relay capped packets above the path limit', relay.up.capped + relay.down.capped > 0, relay);
    return { name, checks, server: s, browser: { ...b, fixture: { ...b.fixture, seqs: b.fixture.seqs.length } }, relay, rooms, carrierLine };
  }
  check('server carrier ok with room ≥ 1,200', /^carrier ok room (\d+)/.test(carrierLine) && Number(carrierLine.split(' ')[3]) >= PAYLOAD, carrierLine);
  // Browser → native.
  const up = inOrderUnique(serverSeqs, b.fixture.sent);
  check('native received only intact 1,200 B datagrams', s && s.corrupt === 0 && s.short === 0, s && { corrupt: s.corrupt, short: s.short });
  check('native seqs unique and generated', up.ok, up);
  check('native intact count = seqs listed', s && s.intact === serverSeqs.length, s?.intact);
  // pump.written also counts the browser's control datagrams, which the server tallies apart.
  const upAccount = s ? b.pump.written - s.controls - relay.up.droppedLarge - relay.up.capped : NaN;
  check('browser→native accounted: written − controls − relay-dropped = received', s && s.intact === upAccount, { written: b.pump.written, controls: s?.controls, relayDropped: relay.up.droppedLarge, received: s?.intact });
  check('fixture frames all written or counted blocked', b.pump.written - (s?.controls ?? 0) + b.pump.blocked >= b.fixture.sent, { sent: b.fixture.sent, written: b.pump.written, blocked: b.pump.blocked });
  // Native → browser.
  const down = inOrderUnique(b.fixture.seqs, s ? s.sent : 0);
  check('browser received only intact 1,200 B datagrams', b.fixture.corrupt === 0 && b.fixture.short === 0 && b.pump.oversize === 0, b.fixture);
  check('browser seqs unique and generated', down.ok, down);
  const downAccount = s ? s.queued - s.late - relay.down.droppedLarge - b.pump.displaced - b.fixture.expired - b.fixture.displaced : NaN;
  check('native→browser accounted: queued − late − relay-dropped − displaced − expired = received', b.fixture.seqs.length === downAccount, { queued: s?.queued, late: s?.late, relayDropped: relay.down.droppedLarge, pumpDisplaced: b.pump.displaced, received: b.fixture.seqs.length });
  if (plan.loss) {
    check('relay dropped and reordered both ways', relay.up.dropped > 0 && relay.down.dropped > 0 && relay.up.reordered > 0 && relay.down.reordered > 0, relay);
    check('reordering visible to the application both ways', up.inversions > 0 && down.inversions > 0, { up: up.inversions, down: down.inversions });
  } else if (!plan.rebindAtMs) {
    check('clean path: no loss and arrival order kept', up.inversions === 0 && down.inversions === 0 && s.intact === upAccount && b.fixture.seqs.length === s.queued, { up: up.inversions, down: down.inversions });
  }
  if (plan.rebindAtMs) {
    check('relay rebound the browser path', relay.rebinds === 1, relay.rebinds);
    check('session survived the path change', s?.end === 'peer:7', s?.end);
  }
  if (plan.end === 'browser') {
    check('native sees Peer(7)', s?.end === 'peer:7', s?.end);
    check('browser close resolves with its code', b.closed?.closeCode === 7, b.closed);
  }
  if (plan.end === 'server') {
    check('native ends Local', s?.end === 'local', s?.end);
    check('browser sees the server close 8 "server bye"', b.closed?.closeCode === 8 && b.closed.reason === 'server bye', b.closed);
  }
  return { name, checks, server: s, browser: { ...b, fixture: { ...b.fixture, seqs: b.fixture.seqs.length } }, relay, rooms, carrierLine };
}

const originServer = page();
originServer.listen(0, '127.0.0.1');
await once(originServer, 'listening');
const origin = `http://127.0.0.1:${originServer.address().port}`;
const browser = await chromium.launch({ executablePath: chromePath });
console.log(`chrome ${browser.version()}`);
let failed = 0;
try {
  for (const [name, plan] of Object.entries(SCENARIOS)) {
    if (only.length && !only.includes(name)) continue;
    const relayed = await relay(0, 0x4380 + name.length);
    const child = spawn(serverBin, [origin, String(plan.maxMtu), '1500', '200', String(relayed.port)], { stdio: ['ignore', 'pipe', 'inherit'] });
    const result = await run(browser, origin, name, plan, relayed, child);
    for (const c of result.checks) {
      if (!c.ok) failed += 1;
      console.log(`${c.ok ? 'pass' : 'FAIL'} ${name}: ${c.label} ${c.ok ? '' : JSON.stringify(c.detail)}`);
    }
    console.log(`detail ${name} ${JSON.stringify({ server: result.server, browser: result.browser, relay: result.relay, rooms: result.rooms, carrier: result.carrierLine })}`);
  }
} finally {
  await browser.close();
  originServer.close();
}
console.log(failed ? `qualification: ${failed} failed checks` : 'qualification: all checks passed');
process.exit(failed ? 1 : 0);
