# publish-pace

**A script that uploads should be able to stop itself.**

Stores and platforms close accounts for bulk publishing. A dozen releases in a weekend,
or a run of near-identical listings, reads as spam whatever the content is, and the
penalty usually lands on the whole account, not on the one upload. Few platforms publish
a number, and a loop that uploads has no idea it has gone too far.

`publish-pace` is a throttle that sits in front of every upload. A publisher asks
`check()` before it touches a browser or an API, and calls `record()` after the platform
confirms. The limits are in one JSON file, one entry per platform, each with its reason.
It fails closed: a platform that is not in the file is refused, and so is a policy or a
ledger that cannot be read.

No dependencies. Node 18+.

## Quick start

```
npm install publish-pace
npx publish-pace init          # writes ./publish-pace.json from the example
npx publish-pace               # the table: one line per platform
```

```js
import { check, record, markLive } from 'publish-pace';

const r = check('asset-store', 'forest-pack');      // { ok, why, platform, mode, status }
if (!r.ok) {
  console.log(`REFUSED: ${r.platform}: ${r.why}`);
  process.exit(2);
}

await upload('forest-pack');                         // your code
record('asset-store', 'forest-pack', { tool: 'my-uploader' });

// later, when the store approves it:
markLive('asset-store', 'forest-pack');
```

The same from a shell script:

```
publish-pace check asset-store forest-pack || exit 2
./upload.sh forest-pack
publish-pace record asset-store forest-pack
```

## The policy

`publish-pace.json` is yours to write. [`policy.example.json`](policy.example.json) has
four invented platforms that between them use every limit.

```json
{
  "defaults": { "update": { "perHour": 3, "perDay": 12 } },
  "platforms": {
    "asset-store": {
      "name": "Example Asset Store",
      "mode": "paced",
      "new": { "firstLiveBeforeNext": true, "maxPending": 2, "perDay": 1, "perWeek": 2, "noRepeatDays": 365 },
      "update": { "perHour": 2, "perDay": 6 },
      "reason": "Listings are reviewed by hand. One a day, two a week, two in review at once.",
      "sources": ["https://example.com/asset-store/submission-guidelines"]
    }
  }
}
```

An item is either **new** (a new listing, album, app, page) or an **update** (a new
version of one that exists). New items are paced by `new`, updates by `update`.

| Field | Applies to | Meaning |
|---|---|---|
| `mode` | platform | `"paced"` (the default): `check()` refuses past a limit. `"record"`: `check()` never refuses, and `record()` keeps the count. |
| `new.perHour` | new items | At most this many in a rolling hour. |
| `new.perDay` | new items | At most this many in a rolling 24 hours. |
| `new.perWeek` | new items | At most this many in a rolling 7 days. |
| `new.perMonth` | new items | At most this many in a rolling 30 days. |
| `new.firstLiveBeforeNext` | new items | Once one item has been sent, nothing else goes until some item on the platform is marked live. |
| `new.maxPending` | new items | At most this many sent and not yet marked live, rejected or cancelled. |
| `new.minGapDays` | new items | At least this many days between two new items. |
| `new.noRepeatDays` | new items | The same item is not sent as new again within this many days (no cancel-and-re-upload). Defaults to 30; `0` turns it off. |
| `update.perHour`, `perDay`, `perWeek`, `perMonth` | updates | The same rolling windows, counted over updates only. |
| `defaults.update` | every platform | Update limits for a platform that names none of its own. A platform's own value wins, key by key. |
| `totalPerMonth` | new and updates | At most this many submissions of either kind in 30 days, for a store that counts every submission. |
| `hold` | platform | A file path, relative to the home folder. While the file exists, everything to this platform is refused. |
| `name` | platform | The name used in messages. Defaults to the key. |
| `status` | platform | `"set"` or `"proposed"`. Both are enforced; it only records whether the limit is settled. |
| `reason` | platform | Why these limits. Required by `validate`. |
| `sources` | platform | Where you read the platform's rules. A list. |
| `note` | platform | Shown by `check()` for a record-only platform. |

Windows are rolling, not calendar: `perDay: 1` means 24 hours after the last one.

A limit the tool does not recognise is a refusal, not a limit that is quietly ignored:
`"perWeak": 2` stops that platform until it is fixed. `publish-pace validate` lists
every problem in the file.

### Holds

A hold is a file. Create it and the platform stops; delete it and it resumes.

```json
{ "since": "2025-03-01", "why": "account under review" }
```

The contents are optional and only used in the message. An empty or broken file is
still a hold. Record-only platforms are not held.

### Marking items live

`firstLiveBeforeNext` and `maxPending` depend on you telling the ledger what the
platform decided: `markLive()` or `publish-pace live` when it approves an item,
`rejected` or `cancelled` when it will not go live. A rejected item frees its pending
slot but does not count as the first live item.

### Channels

Pass `channel` to count separately within one platform: one policy entry for "any
distributor", counted per distributor, or one for a video site, counted per account.

## Where the files are

| What | Option | Environment variable | Default |
|---|---|---|---|
| Policy | `policyFile` / `--policy` | `PUBLISH_PACE_POLICY` | `./publish-pace.json` |
| Home folder | `home` / `--home` | `PUBLISH_PACE_HOME` | the policy's folder |
| Ledger | `ledgerFile` / `--ledger` | `PUBLISH_PACE_LEDGER` | `<home>/publish-pace-ledger.jsonl` |
| Extra ledgers, read only | `extraLedgers` | `PUBLISH_PACE_EXTRA_LEDGERS` | none |

With only a home folder given, the policy is `<home>/publish-pace.json`. Hold paths are
relative to home. Record-only platforms are written to
`<home>/.publish-pace/<platform>.jsonl`, so a busy feed does not fill the main ledger.

The ledger is the memory. If your publishers run from more than one checkout or machine,
point them all at one ledger, or commit it with your work, so each sees what the others
sent. It is one JSON object a line and append-only:

```json
{"at":"2025-03-01T10:00:00.000Z","platform":"asset-store","item":"forest-pack","kind":"new","action":"sent","tool":"my-uploader"}
```

## API

Every function that reads files takes the location options above in its options object.

- `check(platform, item, opts?)` returns `{ ok, why, platform, mode, status }`. Options:
  `kind` (`'new'` or `'update'`, default `'new'`), `channel`, `now` (a timestamp or ISO
  string). It does not throw for something it cannot read; that is `ok: false`. Pass
  `policy`, `ledger` (an array of entries) and `hold` (`null` for none) and it reads
  nothing from disk, which is how to test your own policy.
- `record(platform, item, opts?)` appends one entry and returns it. Options: `kind`
  (`'new'`, `'update'`, or `'publish'` for a record-only event), `action` (`'sent'` by
  default), `channel`, `tool`, `note`, `at`. Throws for an unknown platform, kind or action.
- `markLive`, `markRejected`, `markCancelled(platform, item, opts?)` record that action.
- `known(platform, item, opts?)` says whether the item was already sent there as new.
- `gate(platform, item, opts?)` is `check()` for a script: prints `REFUSED: ...` and exits
  2 when refused, prints one `ok` line and returns the result when allowed.
- `refuse(result, code = 2)` prints the refusal and exits.
- `loadPolicy(opts?)`, `validatePolicy(policy)`, `ruleProblems(rule)`: read a policy and
  list what is wrong with it.
- `readLedger(platform, opts?)`, `readAll(opts?)`, `readLines(file)`, `readHold(rule, opts?)`,
  `countsByDay(entries, { days, now })`, `paths(opts?)`, `recordFile(platform, opts?)`.

## CLI

```
publish-pace [table]                       the policy: one line per platform
publish-pace status [--days 14]            counts per platform/channel per day, and each hold
publish-pace check <platform> <item> [--update] [--channel <c>] [--known-ok]
publish-pace record <platform> <item> [--update | --kind <k>] [--channel <c>]
                    [--note "..."] [--tool <name>] [--at <iso>] [--live]
publish-pace live <platform> <item>        the platform approved it
publish-pace rejected <platform> <item>    it will not go live
publish-pace cancelled <platform> <item>   you withdrew it
publish-pace validate                      check the policy file itself
publish-pace init                          write a starter publish-pace.json (never overwrites)
```

`--policy`, `--home` and `--ledger` work with every command. `--help` prints the usage
and does nothing else, wherever it appears on the line. An option the CLI does not know
is an error, never ignored.

`check --known-ok` is for a tool that is run again on something it already published: an
item already in the ledger as new exits 3 ("not a new item") without being counted as a
second upload.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Allowed, or the command did what it was asked. |
| 1 | Usage or configuration error: unknown command or option, no policy file, a policy with problems. |
| 2 | REFUSED: do not publish. |
| 3 | `check --known-ok` only: the item is already published there. |

Every line that ends a command starts with `PASSED:`, `REFUSED:` or `FAILED:`.

## How to wire it into a publisher

1. **Give the platform an entry first.** Read its rules, pick limits well inside them,
   and write the reason and the source into the policy. Until then every check for it is
   refused.
2. **Check before the first side effect.** Before the browser opens, before the API
   client is built, before a file is uploaded. A check after the upload has started
   protects nothing.
3. **Stop on a refusal.** Exit non-zero and print the reason. Do not retry in a loop: the
   message says when the next one may go.
4. **Record only what the platform confirmed.** Call `record()` after the upload
   succeeded, not before. A failed upload that was recorded uses up the allowance; a
   successful one that was not recorded lets the next run through.
5. **Report the outcome.** When the platform approves, rejects, or you withdraw an item,
   mark it. Without that, `firstLiveBeforeNext` and `maxPending` never release.
6. **Use `update` for changes.** A new version of an existing listing is an update, with
   its own looser limits, so a fix can go out but a sweep across every listing cannot.
7. **Do not add a way round it.** No `--force` in the publisher. If a limit is wrong,
   change the policy, where the change and its reason are visible.

```js
import { gate, record } from 'publish-pace';

const item = process.argv[2];
gate('music-distributor', item, { channel: 'main-account' });   // exits 2 when refused
const release = await distributor.upload(item);
record('music-distributor', item, { channel: 'main-account', tool: 'release.mjs', note: release.id });
```

## Licence

MIT: see [LICENSE](LICENSE).
