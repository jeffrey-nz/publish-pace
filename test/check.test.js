// Every rule of check() against fixed cases. Pure: no policy, ledger or hold file is read or written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { check, known, countsByDay, ruleProblems, validatePolicy } from '../index.js';

const P = {
  defaults: { update: { perHour: 3, perDay: 12 } },
  platforms: {
    dist: { name: 'D', mode: 'paced', status: 'set', new: { firstLiveBeforeNext: true, maxPending: 1, minGapDays: 7, perMonth: 2, noRepeatDays: 30 }, update: { perHour: 1, perDay: 2 } },
    store: { name: 'S', mode: 'paced', status: 'set', new: { perDay: 1, perWeek: 2, noRepeatDays: 365 } },
    queue: { name: 'Q', mode: 'paced', status: 'set', new: { firstLiveBeforeNext: true, maxPending: 2 } },
    capped: { name: 'U', mode: 'paced', status: 'set', new: { perMonth: 2 }, totalPerMonth: 4 },
    video: { name: 'V', mode: 'record', status: 'set', note: 'fine', hold: 'never-read.json' },
    stock: { name: 'K', new: { perHour: 2, perDay: 3, noRepeatDays: 0 }, update: { perWeek: 2, perMonth: 3 } },
    monthly: { name: 'M', new: { perMonth: 1 } },
    bare: { name: 'B', new: { perDay: 5 } },
  },
};
const sent = (platform, item, at, kind = 'new', extra = {}) => ({ at, platform, item, kind, action: 'sent', ...extra });
const mark = (action, platform, item, at) => ({ at, platform, item, kind: 'new', action });
const live = (platform, item, at) => mark('live', platform, item, at);
const run = (platform, item, ledger, now, o = {}) => check(platform, item, { policy: P, ledger, hold: null, now, ...o });
const c = (...a) => run(...a).ok;

const L1 = [sent('dist', 'a', '2025-03-01'), live('dist', 'a', '2025-03-05')];
const four = (kind) => ['a', 'b', 'c', 'd'].map((x, i) => sent('capped', x, `2025-03-0${i + 1}`, kind));

const cases = [
  ['an unknown platform is refused (fail closed)', check('nowhere', 'x', { policy: P, ledger: [], hold: null }).ok === false],
  ['a hold refuses everything', check('dist', 'b', { policy: P, ledger: [], hold: { since: 'd', why: 'w' }, now: '2025-04-01' }).ok === false],
  ['a hold refuses an update too', check('dist', 'a', { policy: P, ledger: [], hold: { since: 'd', why: 'w' }, kind: 'update' }).ok === false],
  ['a first item is allowed', c('dist', 'b', [], '2025-04-01')],
  ['firstLiveBeforeNext: the second waits for the first to be live', c('dist', 'b', [sent('dist', 'a', '2025-03-01')], '2025-03-20') === false],
  ['minGapDays: 3 days after the last is refused', c('dist', 'b', L1, '2025-03-04') === false],
  ['minGapDays: 8 days after the last is allowed', c('dist', 'b', L1, '2025-03-09')],
  ['noRepeatDays: no re-upload of the same item within 30 days', c('dist', 'a', L1, '2025-03-20') === false],
  ['noRepeatDays: the same item after 30 days is allowed', c('dist', 'a', L1, '2025-04-05')],
  ['noRepeatDays: 30 days is the default when the policy names none', c('bare', 'a', [sent('bare', 'a', '2025-03-01')], '2025-03-20') === false],
  ['noRepeatDays: the default lapses after 30 days', c('bare', 'a', [sent('bare', 'a', '2025-03-01')], '2025-04-05')],
  ['noRepeatDays 0 switches the repeat rule off', c('stock', 'a', [sent('stock', 'a', '2025-03-01T10:00:00Z')], '2025-03-01T10:30:00Z')],
  ['maxPending: one sent and not live blocks the next', c('dist', 'c', [...L1, sent('dist', 'b', '2025-03-09')], '2025-03-30') === false],
  ['perMonth: a third in 30 days is refused', c('dist', 'c', [...L1, sent('dist', 'b', '2025-03-09'), live('dist', 'b', '2025-03-10')], '2025-03-20') === false],
  ['perMonth: a second in 30 days is refused at limit 1', c('monthly', 'b', [sent('monthly', 'a', '2025-03-01')], '2025-03-30') === false],
  ['perMonth: allowed again 31 days later', c('monthly', 'b', [sent('monthly', 'a', '2025-03-01')], '2025-04-01')],
  ['a rejected item frees the pending slot but is not live', c('queue', 'b', [sent('queue', 'a', '2025-03-01'), mark('rejected', 'queue', 'a', '2025-03-02')], '2025-03-03') === false],
  ['a cancelled item frees the pending slot', c('queue', 'd', [sent('queue', 'a', '2025-03-01'), live('queue', 'a', '2025-03-02'), sent('queue', 'b', '2025-03-03'), sent('queue', 'c', '2025-03-04'), mark('cancelled', 'queue', 'c', '2025-03-05')], '2025-03-06')],
  ['perDay: a second new item in 24 h is refused', c('store', 'b', [sent('store', 'a', '2025-03-01T10:00:00Z')], '2025-03-01T20:00:00Z') === false],
  ['perDay: 25 h later is allowed', c('store', 'b', [sent('store', 'a', '2025-03-01T10:00:00Z')], '2025-03-02T11:00:00Z')],
  ['perWeek: a third in 7 days is refused', c('store', 'c', [sent('store', 'a', '2025-03-01'), sent('store', 'b', '2025-03-03')], '2025-03-05') === false],
  ['perWeek: allowed once the oldest is 7 days old', c('store', 'c', [sent('store', 'a', '2025-03-01'), sent('store', 'b', '2025-03-03')], '2025-03-08T01:00:00Z')],
  ['perHour: a third new item in one hour is refused', c('stock', 'c', [sent('stock', 'a', '2025-03-01T10:00:00Z'), sent('stock', 'b', '2025-03-01T10:10:00Z')], '2025-03-01T10:30:00Z') === false],
  ['perHour: allowed an hour after the first', c('stock', 'c', [sent('stock', 'a', '2025-03-01T10:00:00Z'), sent('stock', 'b', '2025-03-01T10:10:00Z')], '2025-03-01T11:05:00Z')],
  ['perHour passes but perDay still refuses', c('stock', 'd', ['a', 'b', 'c'].map((x, i) => sent('stock', x, `2025-03-01T0${i * 2}:00:00Z`)), '2025-03-01T12:00:00Z') === false],
  ['an item listed new once is never listed new again within a year', c('store', 'a', [sent('store', 'a', '2024-09-01')], '2025-03-05') === false],
  ['maxPending 2: two pending block a third even with one live', c('queue', 'd', [sent('queue', 'a', '2025-03-01'), live('queue', 'a', '2025-03-02'), sent('queue', 'b', '2025-03-03'), sent('queue', 'c', '2025-03-04')], '2025-03-05') === false],
  ['counts are per platform: another platform starts fresh', c('store', 'b', [sent('dist', 'a', '2025-03-01')], '2025-03-01T12:00:00Z')],
  ['counts are per channel when a channel is named', run('store', 'b', [sent('store', 'a', '2025-03-01T10:00:00Z', 'new', { channel: 'X' })], '2025-03-01T12:00:00Z', { channel: 'Y' }).ok],
  ['the same channel is counted', run('store', 'b', [sent('store', 'a', '2025-03-01T10:00:00Z', 'new', { channel: 'X' })], '2025-03-01T12:00:00Z', { channel: 'X' }).ok === false],
  ['updates: allowed, and not counted as new', c('store', 'a', [sent('store', 'a', '2025-03-01')], '2025-03-01T05:00:00Z', { kind: 'update' })],
  ['updates: a sweep in one hour is refused (default 3/h)', c('store', 'z', ['a', 'b', 'c'].map((x, i) => sent('store', x, `2025-03-01T10:0${i}:00Z`, 'update')), '2025-03-01T10:30:00Z', { kind: 'update' }) === false],
  ['updates: the platform\'s own update limit wins over the default', c('dist', 'a', [sent('dist', 'a', '2025-03-01T10:00:00Z', 'update')], '2025-03-01T10:30:00Z', { kind: 'update' }) === false],
  ['updates: perDay refuses when perHour has room', c('dist', 'a', [sent('dist', 'a', '2025-03-01T01:00:00Z', 'update'), sent('dist', 'a', '2025-03-01T05:00:00Z', 'update')], '2025-03-01T10:00:00Z', { kind: 'update' }) === false],
  ['updates: perWeek is enforced', c('stock', 'a', [sent('stock', 'a', '2025-03-01', 'update'), sent('stock', 'b', '2025-03-03', 'update')], '2025-03-06', { kind: 'update' }) === false],
  ['updates: perMonth is enforced', c('stock', 'a', ['2025-03-01', '2025-03-09', '2025-03-17'].map((d) => sent('stock', 'a', d, 'update')), '2025-03-28', { kind: 'update' }) === false],
  ['updates: new items do not count against update limits', c('dist', 'a', [sent('dist', 'a', '2025-03-01T10:00:00Z')], '2025-03-01T10:30:00Z', { kind: 'update' })],
  ['totalPerMonth counts updates and new together', c('capped', 'e', four('update'), '2025-03-10', { kind: 'update' }) === false],
  ['totalPerMonth: a new item is refused when updates filled the month', c('capped', 'e', four('update'), '2025-03-10') === false],
  ['totalPerMonth: room again after 30 days', c('capped', 'e', four('update'), '2025-04-05')],
  ['a record-only platform never refuses', c('video', 'v', Array.from({ length: 99 }, (_, i) => sent('video', `v${i}`, '2025-03-01')), '2025-03-01T12:00:00Z')],
  ['a record-only platform is not stopped by a hold', check('video', 'v', { policy: P, ledger: [], hold: { why: 'w' } }).ok],
  ['an unknown kind is refused', c('store', 'a', [], '2025-03-01', { kind: 'bulk' }) === false],
  ['no item named is refused', c('store', '', [], '2025-03-01') === false],
  ['a check time that is not a date is refused', c('store', 'a', [], 'next tuesday') === false],
  ['an entry dated after the check is not counted', c('store', 'b', [sent('store', 'a', '2025-03-02')], '2025-03-01')],
  ['a platform named like an object method is still unknown', check('constructor', 'x', { policy: P, ledger: [], hold: null }).ok === false],
  ['a policy without platforms refuses', check('store', 'x', { policy: {}, ledger: [], hold: null }).ok === false],
];
for (const [what, ok] of cases) test(what, () => assert.equal(ok, true));

test('the result names the platform, its mode and status', () => {
  assert.deepEqual(run('dist', 'b', [], '2025-04-01'), { ok: true, why: "D's first item", platform: 'dist', mode: 'paced', status: 'set' });
  assert.equal(run('video', 'v', [], '2025-04-01').mode, 'record');
  assert.equal(run('bare', 'v', [], '2025-04-01').mode, 'paced');
});

test('a refusal says when the next one may go', () => {
  const r = run('store', 'b', [sent('store', 'a', '2025-03-01T10:00:00Z')], '2025-03-01T20:00:00Z');
  assert.match(r.why, /1 new items on S in 24 h already \(limit 1\); the next after 2025-03-02 10:00Z/);
  assert.match(run('dist', 'b', L1, '2025-03-04').why, /at least 7 days apart \(next on 2025-03-08\)/);
});

test('a hold refusal gives the reason and how to lift it', () => {
  const r = check('dist', 'b', { policy: P, ledger: [], hold: { since: '2025-03-01', why: 'account under review', file: 'holds/dist.json' } });
  assert.match(r.why, /D is on HOLD since 2025-03-01: account under review \(to lift it, delete holds\/dist\.json\)/);
});

test('a limit of 0 always refuses', () => {
  const policy = { platforms: { shut: { new: { perDay: 0 } } } };
  const r = check('shut', 'a', { policy, ledger: [], hold: null, now: '2025-03-01' });
  assert.equal(r.ok, false);
  assert.match(r.why, /limit .* is 0/);
});

test('a misspelt limit refuses instead of being ignored', () => {
  const policy = { platforms: { typo: { new: { perWeak: 2 } }, mode: { mode: 'recrod' }, text: { new: { perDay: '1' } }, upd: { update: { maxPending: 1 } } } };
  for (const k of Object.keys(policy.platforms)) {
    const r = check(k, 'a', { policy, ledger: [], hold: null, now: '2025-03-01' });
    assert.equal(r.ok, false, k);
    assert.match(r.why, /cannot be enforced as written/);
  }
  const bad = { defaults: { update: { perMinute: 1 } }, platforms: { ok: { new: { perDay: 1 } } } };
  assert.equal(check('ok', 'a', { policy: bad, ledger: [], hold: null }).ok, false);
});

test('ruleProblems: a sound rule has none', () => {
  for (const r of Object.values(P.platforms)) assert.deepEqual(ruleProblems(r), []);
  assert.equal(ruleProblems('paced').length, 1);
});

test('validatePolicy: reasons and a real limit are required', () => {
  assert.deepEqual(validatePolicy({ platforms: { a: { reason: 'r', new: { perDay: 1 } }, b: { mode: 'record', reason: 'r' }, c: { reason: 'r', totalPerMonth: 3 } } }), []);
  const problems = validatePolicy({ platforms: { a: { new: { perDay: 1 } }, b: { reason: 'r', new: { noRepeatDays: 9 } }, c: { reason: 'r', sources: 'x', new: { perDay: 1 } } } });
  assert.equal(problems.length, 3);
  assert.match(problems[0], /^a: needs a reason/);
  assert.match(problems[1], /^b: a paced platform needs at least one limit/);
  assert.match(problems[2], /^c: sources must be a list/);
  assert.equal(validatePolicy({}).length, 1);
});

test('known: only an item sent as new, on that channel', () => {
  const ledger = [sent('store', 'a', '2025-03-01', 'new', { channel: 'X' }), sent('store', 'u', '2025-03-01', 'update'), live('store', 'l', '2025-03-01')];
  assert.equal(known('store', 'a', { ledger }), true);
  assert.equal(known('store', 'a', { ledger, channel: 'X' }), true);
  assert.equal(known('store', 'a', { ledger, channel: 'Y' }), false);
  assert.equal(known('dist', 'a', { ledger }), false);
  assert.equal(known('store', 'u', { ledger }), false);
  assert.equal(known('store', 'l', { ledger }), false);
});

test('countsByDay: sent events per platform, channel and kind, inside the window', () => {
  const now = Date.parse('2025-03-10T00:00:00Z');
  const entries = [
    sent('store', 'a', '2025-03-08T01:00:00Z'), sent('store', 'b', '2025-03-08T09:00:00Z'), sent('store', 'c', '2025-03-09'),
    sent('store', 'a', '2025-03-09', 'update', { channel: 'X' }), live('store', 'a', '2025-03-09'), sent('store', 'old', '2025-01-01'),
  ];
  assert.deepEqual(countsByDay(entries, { days: 14, now }), { 'store new': { '2025-03-08': 2, '2025-03-09': 1 }, 'store/X update': { '2025-03-09': 1 } });
});
