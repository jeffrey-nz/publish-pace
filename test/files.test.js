// The parts that touch disk: where files are looked for, the ledger, hold files, the shipped example. Each test has its own temp folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, record, markLive, markRejected, markCancelled, known, loadPolicy, readLedger, readAll, readLines, readHold, recordFile, paths, validatePolicy } from '../index.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const POLICY = {
  platforms: {
    shop: { name: 'Shop', new: { perDay: 1 }, reason: 'r' },
    held: { name: 'Held', hold: 'holds/held.json', new: { perDay: 5 }, reason: 'r' },
    feed: { name: 'Feed', mode: 'record', reason: 'r' },
  },
};
function setup(t, policy = POLICY) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-pace-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (policy) fs.writeFileSync(path.join(dir, 'publish-pace.json'), JSON.stringify(policy));
  return { dir, o: { home: dir, env: {} } };
}

test('paths: the defaults sit in the working directory', () => {
  const p = paths({ env: {} });
  assert.equal(p.policyFile, path.resolve('publish-pace.json'));
  assert.equal(p.home, path.resolve('.'));
  assert.equal(p.ledgerFile, path.resolve('publish-pace-ledger.jsonl'));
  assert.deepEqual(p.extraLedgers, []);
});

test('paths: environment variables move each file, and options win over them', () => {
  const env = { PUBLISH_PACE_POLICY: path.join('conf', 'pace.json'), PUBLISH_PACE_LEDGER: path.join('data', 'l.jsonl'), PUBLISH_PACE_EXTRA_LEDGERS: ['x.jsonl', 'y.jsonl'].join(path.delimiter) };
  const p = paths({ env });
  assert.equal(p.policyFile, path.resolve('conf', 'pace.json'));
  assert.equal(p.home, path.resolve('conf'));
  assert.equal(p.ledgerFile, path.resolve('data', 'l.jsonl'));
  assert.deepEqual(p.extraLedgers, [path.resolve('x.jsonl'), path.resolve('y.jsonl')]);
  const h = paths({ env: { PUBLISH_PACE_HOME: 'state' } });
  assert.equal(h.policyFile, path.resolve('state', 'publish-pace.json'));
  assert.equal(h.ledgerFile, path.resolve('state', 'publish-pace-ledger.jsonl'));
  assert.equal(paths({ env, policyFile: 'mine.json' }).policyFile, path.resolve('mine.json'));
  assert.equal(paths({ env: { PUBLISH_PACE_HOME: 'state' }, home: 'other' }).home, path.resolve('other'));
});

test('loadPolicy reads the file, and throws when it is missing or has no platforms', (t) => {
  const { dir, o } = setup(t);
  assert.deepEqual(loadPolicy(o), POLICY);
  assert.deepEqual(loadPolicy(path.join(dir, 'publish-pace.json')), POLICY);
  assert.throws(() => loadPolicy({ home: path.join(dir, 'nowhere'), env: {} }));
  fs.writeFileSync(path.join(dir, 'empty.json'), '{}');
  assert.throws(() => loadPolicy(path.join(dir, 'empty.json')), /no "platforms" object/);
});

test('check refuses, and does not throw, when there is no policy file', (t) => {
  const { o } = setup(t, null);
  const r = check('shop', 'a', o);
  assert.equal(r.ok, false);
  assert.match(r.why, /the policy cannot be read/);
});

test('check refuses when the policy file is not JSON', (t) => {
  const { dir, o } = setup(t, null);
  fs.writeFileSync(path.join(dir, 'publish-pace.json'), '{ "platforms": ');
  assert.equal(check('shop', 'a', o).ok, false);
});

test('an unknown platform is refused from the file, and the refusal names the file', (t) => {
  const { dir, o } = setup(t);
  const r = check('elsewhere', 'a', o);
  assert.equal(r.ok, false);
  assert.ok(r.why.includes(path.join(dir, 'publish-pace.json')));
});

test('record appends one line to the ledger, and check reads it back', (t) => {
  const { dir, o } = setup(t);
  assert.equal(check('shop', 'a', o).ok, true);
  const e = record('shop', 'a', { ...o, tool: 'test', note: 'first', channel: 'main' });
  assert.deepEqual(Object.keys(e), ['at', 'platform', 'item', 'kind', 'action', 'channel', 'tool', 'note']);
  assert.equal(e.kind, 'new');
  assert.equal(e.action, 'sent');
  const file = path.join(dir, 'publish-pace-ledger.jsonl');
  assert.equal(fs.readFileSync(file, 'utf8'), `${JSON.stringify(e)}\n`);
  assert.equal(check('shop', 'b', o).ok, false, 'one a day');
  assert.equal(check('shop', 'b', { ...o, channel: 'other' }).ok, true, 'another channel');
  assert.equal(known('shop', 'a', o), true);
  assert.equal(known('shop', 'b', o), false);
  record('shop', 'a', { ...o, kind: 'update' });
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2, 'appended, not rewritten');
  assert.equal(readLedger('shop', o).length, 2);
});

test('record takes a time, and refuses what it does not know', (t) => {
  const { o } = setup(t);
  assert.equal(record('shop', 'a', { ...o, at: '2025-03-01T10:00:00Z' }).at, '2025-03-01T10:00:00Z');
  assert.equal(record('shop', 'b', { ...o, at: '2025-03-02' }).at, '2025-03-02');
  assert.throws(() => record('elsewhere', 'a', o), /is not in the policy/);
  assert.throws(() => record('shop', 'a', { ...o, action: 'Live' }), /unknown action/);
  assert.throws(() => record('shop', 'a', { ...o, kind: 'bulk' }), /unknown kind/);
  assert.throws(() => record('shop', 'a', { ...o, at: 'yesterday' }), /not an ISO date/);
  assert.throws(() => record('shop', '', o), /needs an item/);
  assert.equal(readLedger('shop', o).length, 2, 'a refused record writes nothing');
});

test('markLive, markRejected and markCancelled write their action', (t) => {
  const policy = { platforms: { q: { new: { firstLiveBeforeNext: true, maxPending: 1 }, reason: 'r' } } };
  const { o } = setup(t, policy);
  record('q', 'a', o);
  assert.match(check('q', 'b', o).why, /nothing on q is live yet/);
  assert.equal(markRejected('q', 'a', o).action, 'rejected');
  assert.equal(check('q', 'b', o).ok, false, 'rejected is not live');
  assert.equal(markLive('q', 'a', o).action, 'live');
  assert.equal(check('q', 'b', o).ok, true);
  record('q', 'b', o);
  assert.match(check('q', 'c', o).why, /still pending review/);
  assert.equal(markCancelled('q', 'b', o).action, 'cancelled');
  assert.equal(check('q', 'c', o).ok, true);
});

test('a record-only platform is counted in its own file and never refused', (t) => {
  const { dir, o } = setup(t);
  for (let i = 0; i < 5; i++) record('feed', `post-${i}`, { ...o, kind: 'publish' });
  assert.equal(check('feed', 'post-9', o).ok, true);
  assert.equal(recordFile('feed', o), path.join(dir, '.publish-pace', 'feed.jsonl'));
  assert.equal(readLines(recordFile('feed', o)).length, 5);
  assert.equal(fs.existsSync(path.join(dir, 'publish-pace-ledger.jsonl')), false, 'not in the paced ledger');
  assert.equal(readLedger('feed', o).length, 5);
  record('shop', 'a', o);
  assert.equal(readAll(o).length, 6);
  assert.equal(path.basename(recordFile('a/b c', o)), 'a_b_c.jsonl');
});

test('a hold file stops the platform until it is deleted', (t) => {
  const { dir, o } = setup(t);
  const file = path.join(dir, 'holds', 'held.json');
  assert.equal(readHold(POLICY.platforms.held, o), null);
  assert.equal(check('held', 'a', o).ok, true);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ since: '2025-03-01', why: 'account under review' }));
  assert.deepEqual(readHold(POLICY.platforms.held, o), { since: '2025-03-01', why: 'account under review', file: 'holds/held.json' });
  const r = check('held', 'a', o);
  assert.equal(r.ok, false);
  assert.match(r.why, /Held is on HOLD since 2025-03-01: account under review/);
  assert.equal(check('held', 'a', { ...o, kind: 'update' }).ok, false, 'updates too');
  assert.equal(check('shop', 'a', o).ok, true, 'other platforms carry on');
  fs.writeFileSync(file, '');
  assert.match(check('held', 'a', o).why, /unreadable hold file \(still a hold\)/);
  fs.rmSync(file);
  assert.equal(check('held', 'a', o).ok, true);
});

test('a hold path may be absolute', (t) => {
  const { dir } = setup(t, null);
  const file = path.join(dir, 'stop.json');
  fs.writeFileSync(file, '{}');
  const policy = { platforms: { p: { hold: file, new: { perDay: 1 } } } };
  assert.equal(check('p', 'a', { policy, ledger: [], home: path.join(dir, 'elsewhere') }).ok, false);
});

test('extra ledgers are read too, each line once', (t) => {
  const { dir, o } = setup(t);
  const e = record('shop', 'a', { ...o, at: '2025-03-01T10:00:00Z' });
  const other = path.join(dir, 'copy.jsonl');
  fs.writeFileSync(other, `${JSON.stringify(e)}\n${JSON.stringify({ ...e, item: 'b', at: '2025-03-03T10:00:00Z' })}\n`);
  const both = { ...o, extraLedgers: [other] };
  assert.deepEqual(readLedger('shop', both).map((x) => x.item), ['a', 'b']);
  assert.equal(check('shop', 'c', { ...o, now: '2025-03-03T12:00:00Z' }).ok, true);
  assert.equal(check('shop', 'c', { ...both, now: '2025-03-03T12:00:00Z' }).ok, false);
});

test('readLines skips blank and broken lines; a missing file is empty', (t) => {
  const { dir } = setup(t, null);
  const file = path.join(dir, 'l.jsonl');
  fs.writeFileSync(file, '{"a":1}\n\nnot json\n"text"\n{"b":2}\r\n');
  assert.deepEqual(readLines(file), [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(readLines(path.join(dir, 'none.jsonl')), []);
});

test('a ledger that cannot be read is a refusal', (t) => {
  const { dir, o } = setup(t);
  fs.mkdirSync(path.join(dir, 'publish-pace-ledger.jsonl'));
  const r = check('shop', 'a', o);
  assert.equal(r.ok, false);
  assert.match(r.why, /the ledger cannot be read/);
});

test('the shipped example policy is valid and shows every limit kind', () => {
  const example = loadPolicy(path.join(ROOT, 'policy.example.json'));
  assert.deepEqual(validatePolicy(example), []);
  const rules = Object.values(example.platforms);
  assert.ok(rules.length >= 3 && rules.length <= 4);
  const used = new Set(rules.flatMap((r) => [...Object.keys(r.new || {}), ...Object.keys(r), ...Object.keys(r.update || {})]));
  for (const k of ['perHour', 'perDay', 'perWeek', 'perMonth', 'firstLiveBeforeNext', 'maxPending', 'minGapDays', 'noRepeatDays', 'totalPerMonth', 'hold', 'update']) assert.ok(used.has(k), k);
  assert.ok(rules.some((r) => r.mode === 'record'));
  for (const k of Object.keys(example.platforms)) assert.equal(check(k, 'first-item', { policy: example, ledger: [], hold: null }).ok, true);
});
