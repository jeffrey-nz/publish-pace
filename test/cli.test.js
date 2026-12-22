// The CLI, spawned against a temp folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(ROOT, 'bin', 'publish-pace.js');
const POLICY = {
  defaults: { update: { perHour: 1 } },
  platforms: {
    shop: { name: 'Shop', new: { firstLiveBeforeNext: true, maxPending: 2, perDay: 2 }, reason: 'r' },
    held: { name: 'Held', hold: 'held.json', new: { perDay: 5 }, reason: 'r' },
    feed: { name: 'Feed', mode: 'record', reason: 'r' },
  },
};
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PUBLISH_PACE_')));
function setup(t, policy = POLICY) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-pace-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (policy) fs.writeFileSync(path.join(dir, 'publish-pace.json'), JSON.stringify(policy));
  const run = (args, env = {}) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { cwd: dir, env: { ...cleanEnv(), ...env }, encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const ledger = () => { try { return fs.readFileSync(path.join(dir, 'publish-pace-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  return { dir, run, ledger };
}

test('--help prints usage and does nothing else', (t) => {
  const { dir, run, ledger } = setup(t);
  for (const args of [['--help'], ['-h'], ['record', 'shop', 'a', '--help'], ['init', '-h'], ['live', 'shop', 'a', '--help', '--bogus']]) {
    const r = run(args);
    assert.equal(r.code, 0, args.join(' '));
    assert.match(r.out, /^publish-pace: a fail-closed throttle/);
    assert.match(r.out, /Exit codes/);
  }
  assert.deepEqual(ledger(), []);
  assert.deepEqual(fs.readdirSync(dir), ['publish-pace.json']);
});

test('--help works with no policy at all, and writes none', (t) => {
  const { dir, run } = setup(t, null);
  assert.equal(run(['init', '--help']).code, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('--version prints the package version', (t) => {
  const { run } = setup(t);
  const r = run(['--version']);
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
});

test('table: one line per platform, with its limits', (t) => {
  const { run } = setup(t);
  for (const args of [[], ['table']]) {
    const r = run(args);
    assert.equal(r.code, 0);
    assert.match(r.out, /shop\s+paced\s+set\s+first live before next, max 2 pending, 2\/day, no re-upload 30d, updates 1\/h/);
    assert.match(r.out, /feed\s+record\s+set\s+record-only/);
    assert.match(r.out, /PASSED: 3 platform\(s\)/);
  }
});

test('check, record, live: the whole round', (t) => {
  const { run, ledger } = setup(t);
  let r = run(['check', 'shop', 'pack-one']);
  assert.equal(r.code, 0);
  assert.match(r.out, /^PASSED: pack-one may go to shop \(new\): Shop's first item/);
  assert.deepEqual(ledger(), [], 'check writes nothing');

  r = run(['record', 'shop', 'pack-one', '--note', 'first upload', '--channel=main']);
  assert.equal(r.code, 0);
  assert.match(r.out, /^PASSED: recorded /);
  assert.deepEqual(ledger().map((e) => [e.platform, e.item, e.kind, e.action, e.channel, e.note, e.tool]), [['shop', 'pack-one', 'new', 'sent', 'main', 'first upload', 'publish-pace cli']]);

  r = run(['check', 'shop', 'pack-two']);
  assert.equal(r.code, 2);
  assert.match(r.out, /^REFUSED: shop: nothing on Shop is live yet/);

  r = run(['check', 'shop', 'pack-one']);
  assert.equal(r.code, 2);
  assert.match(r.out, /no re-upload within 30 days/);
  r = run(['check', 'shop', 'pack-one', '--known-ok']);
  assert.equal(r.code, 3);
  assert.match(r.out, /already published on shop: not a new item/);
  assert.equal(run(['check', 'shop', 'pack-two', '--known-ok']).code, 2, '--known-ok does not excuse a new item');

  assert.equal(run(['live', 'shop', 'pack-one']).code, 0);
  assert.equal(run(['check', 'shop', 'pack-two']).code, 0);
  assert.equal(run(['record', 'shop', 'pack-two', '--tool', 'uploader']).code, 0);
  r = run(['check', 'shop', 'pack-three']);
  assert.equal(r.code, 2);
  assert.match(r.out, /2 new items on Shop in 24 h already \(limit 2\)/);

  assert.equal(run(['check', 'shop', 'pack-one', '--update']).code, 0);
  assert.equal(run(['record', 'shop', 'pack-one', '--update']).code, 0);
  r = run(['check', 'shop', 'pack-two', '--update']);
  assert.equal(r.code, 2);
  assert.match(r.out, /spread updates out/);
  assert.deepEqual(ledger().map((e) => `${e.item} ${e.kind} ${e.action}`), ['pack-one new sent', 'pack-one new live', 'pack-two new sent', 'pack-one update sent']);
});

test('rejected and cancelled free the pending count', (t) => {
  const policy = { platforms: { q: { new: { maxPending: 1 }, reason: 'r' } } };
  const { run, ledger } = setup(t, policy);
  run(['record', 'q', 'a']);
  assert.equal(run(['check', 'q', 'b']).code, 2);
  assert.equal(run(['rejected', 'q', 'a']).code, 0);
  assert.equal(run(['check', 'q', 'b']).code, 0);
  run(['record', 'q', 'b']);
  assert.equal(run(['cancelled', 'q', 'b']).code, 0);
  assert.equal(run(['check', 'q', 'c']).code, 0);
  assert.deepEqual(ledger().map((e) => e.action), ['sent', 'rejected', 'sent', 'cancelled']);
});

test('record --live and --at', (t) => {
  const { run, ledger } = setup(t);
  const r = run(['record', 'shop', 'a', '--live', '--at', '2025-03-01T10:00:00Z']);
  assert.equal(r.code, 0);
  assert.match(r.out, /\(and live\)/);
  assert.deepEqual(ledger().map((e) => [e.action, e.at]), [['sent', '2025-03-01T10:00:00Z'], ['live', '2025-03-01T10:00:00Z']]);
  assert.equal(run(['record', 'shop', 'b', '--at', 'yesterday']).code, 1);
  assert.equal(ledger().length, 2);
});

test('an unknown platform is REFUSED, exit 2, for check and for record', (t) => {
  const { run, ledger } = setup(t);
  for (const cmd of ['check', 'record', 'live']) {
    const r = run([cmd, 'elsewhere', 'a']);
    assert.equal(r.code, 2, cmd);
    assert.match(r.out, /^REFUSED: "elsewhere" is not in .*\(shop, held, feed\)/);
  }
  assert.deepEqual(ledger(), []);
});

test('check is REFUSED when there is no policy; other commands fail with exit 1', (t) => {
  const { run } = setup(t, null);
  let r = run(['check', 'shop', 'a']);
  assert.equal(r.code, 2);
  assert.match(r.out, /^REFUSED: shop: the policy cannot be read/);
  r = run(['table']);
  assert.equal(r.code, 1);
  assert.match(r.out, /^FAILED: the policy cannot be read/);
  assert.equal(run(['record', 'shop', 'a']).code, 1);
});

test('usage errors exit 1 and write nothing', (t) => {
  const { run, ledger } = setup(t);
  for (const args of [['frobnicate'], ['check'], ['check', 'shop'], ['record', 'shop', 'a', '--bogus'], ['record', 'shop', 'a', '--note'], ['record', 'shop', 'a', 'b'], ['record', 'shop', 'a', '--kind', 'bulk'], ['record', 'shop', 'a', '--update', '--kind', 'new'], ['status', '--days', 'many'], ['table', 'extra']]) {
    const r = run(args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.out, /^FAILED: /, args.join(' '));
  }
  assert.deepEqual(ledger(), []);
});

test('a hold file: check is REFUSED and the table and status show it', (t) => {
  const { dir, run } = setup(t);
  assert.equal(run(['check', 'held', 'a']).code, 0);
  fs.writeFileSync(path.join(dir, 'held.json'), JSON.stringify({ since: '2025-03-01', why: 'account under review' }));
  const r = run(['check', 'held', 'a']);
  assert.equal(r.code, 2);
  assert.match(r.out, /^REFUSED: held: Held is on HOLD since 2025-03-01: account under review/);
  assert.match(run(['table']).out, /held .*HOLD since 2025-03-01/);
  assert.match(run(['status']).out, /HOLD held: since 2025-03-01: account under review/);
});

test('record-only: never refused, counted in its own file, shown by status', (t) => {
  const { dir, run, ledger } = setup(t);
  for (const item of ['v1', 'v2', 'v3']) {
    assert.equal(run(['check', 'feed', item]).code, 0);
    assert.equal(run(['record', 'feed', item, '--kind', 'publish', '--channel', 'main']).code, 0);
  }
  run(['record', 'shop', 'a']);
  assert.equal(ledger().length, 1);
  assert.equal(fs.readFileSync(path.join(dir, '.publish-pace', 'feed.jsonl'), 'utf8').trim().split('\n').length, 3);
  const r = run(['status', '--days', '7']);
  assert.equal(r.code, 0);
  assert.match(r.out, /feed\/main publish\s+\d\d-\d\d:3/);
  assert.match(r.out, /shop new\s+\d\d-\d\d:1/);
  assert.match(r.out, /PASSED: 4 ledger entries read .* last 7 days shown/);
});

test('--policy, --home and --ledger, and the environment variables, say where the files are', (t) => {
  const { dir, run } = setup(t, null);
  const policy = path.join(dir, 'conf', 'pace.json');
  fs.mkdirSync(path.dirname(policy));
  fs.writeFileSync(policy, JSON.stringify(POLICY));
  assert.equal(run(['record', 'shop', 'a', '--policy', policy]).code, 0);
  assert.ok(fs.existsSync(path.join(dir, 'conf', 'publish-pace-ledger.jsonl')), 'the ledger sits beside the policy');
  assert.equal(run(['record', 'shop', 'a', '--policy', policy, '--ledger', path.join(dir, 'l.jsonl')]).code, 0);
  assert.ok(fs.existsSync(path.join(dir, 'l.jsonl')));
  assert.equal(run(['record', 'shop', 'a', '--policy', policy, '--home', path.join(dir, 'state')]).code, 0);
  assert.ok(fs.existsSync(path.join(dir, 'state', 'publish-pace-ledger.jsonl')));
  assert.equal(run(['record', 'shop', 'a'], { PUBLISH_PACE_POLICY: policy, PUBLISH_PACE_LEDGER: path.join(dir, 'env.jsonl') }).code, 0);
  assert.ok(fs.existsSync(path.join(dir, 'env.jsonl')));
  assert.equal(run(['table'], { PUBLISH_PACE_HOME: path.join(dir, 'conf') }).code, 1, 'home alone looks for <home>/publish-pace.json');
  assert.equal(run(['table'], { PUBLISH_PACE_POLICY: policy }).code, 0);
});

test('validate: a sound policy passes, a broken one lists its problems', (t) => {
  const { dir, run } = setup(t);
  assert.equal(run(['validate']).code, 0);
  fs.writeFileSync(path.join(dir, 'publish-pace.json'), JSON.stringify({ platforms: { a: { new: { perWeak: 2 }, reason: 'r' }, b: { new: { perDay: 1 } } } }));
  const r = run(['validate']);
  assert.equal(r.code, 1);
  assert.match(r.out, /PROBLEM a: new\.perWeak is not a limit/);
  assert.match(r.out, /PROBLEM b: needs a reason/);
  assert.match(r.out, /FAILED: 2 problem\(s\)/);
  assert.equal(run(['table']).code, 1);
  assert.equal(run(['check', 'a', 'x']).code, 2, 'a misspelt limit refuses');
});

test('init writes the example policy once, and it validates', (t) => {
  const { dir, run } = setup(t, null);
  assert.equal(run(['init']).code, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'publish-pace.json'), 'utf8'), fs.readFileSync(path.join(ROOT, 'policy.example.json'), 'utf8'));
  assert.equal(run(['validate']).code, 0);
  assert.equal(run(['check', 'asset-store', 'forest-pack']).code, 0);
  fs.writeFileSync(path.join(dir, 'publish-pace.json'), JSON.stringify(POLICY));
  const r = run(['init']);
  assert.equal(r.code, 1);
  assert.match(r.out, /already exists: not overwritten/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'publish-pace.json'), 'utf8')), POLICY);
});

test('gate() exits 2 with REFUSED when refused, and prints one line when allowed', (t) => {
  const { dir } = setup(t);
  const script = `import { gate, record } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'index.js')).href)};
    const [item] = process.argv.slice(2);
    gate('held', item); record('held', item); console.log('published ' + item);`;
  const file = path.join(dir, 'publisher.mjs');
  fs.writeFileSync(file, script);
  const go = (item) => { const r = spawnSync(process.execPath, [file, item], { cwd: dir, env: cleanEnv(), encoding: 'utf8' }); return { code: r.status, out: r.stdout }; };
  let r = go('a');
  assert.equal(r.code, 0);
  assert.match(r.out, /^ {2}ok {3}publishing pace \(held\): Held's first item\npublished a\n$/);
  fs.writeFileSync(path.join(dir, 'held.json'), JSON.stringify({ why: 'paused' }));
  r = go('b');
  assert.equal(r.code, 2);
  assert.match(r.out, /^REFUSED: held: Held is on HOLD: paused/);
  assert.doesNotMatch(r.out, /published/);
});
