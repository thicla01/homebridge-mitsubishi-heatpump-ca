# Contributing

This is `homebridge-mitsubishi-heatpump-ca`, a fork of
[ukaratay/homebridge-mitsubishi-heatpump](https://github.com/ukaratay/homebridge-mitsubishi-heatpump)
carrying Canadian-account (v2 cloud + LAN-only) support. Orientation lives in
`CLAUDE.md`; the vendor protocol in `docs/protocol.md`; every config option in
`docs/configuration.md`. **Security vulnerabilities:** see [SECURITY.md](SECURITY.md) —
do not open a public issue for those.

## Build and test

```bash
npm install
npm run build   # src/ → dist/
npm test        # builds src/ AND test/, then node --test dist-test/*.test.js
```

**The two-tsconfig trap, bluntly:** `tsc --noEmit` type-checks `src/` only. The root
`tsconfig.json` includes `src/**/*` and nothing else; the all-TypeScript test suite
compiles only through `npm test`, whose `pretest` runs `tsc -p tsconfig.test.json`
(`test/` → `dist-test/`). So "tsc passes" does **not** mean the tests build — a type
error in `test/` is invisible until `npm test`. The split is deliberate (test code must
never reach a published tarball, and compiled tests must sit next to `dist/` so their
`require('../dist/...')` resolves — see the comment in `tsconfig.test.json`), so do not
"fix" it; just never trust a bare `tsc` as proof the repo compiles.

Tests run against `dist/`, not `src/` — running `node --test` by hand after editing
`src/` tests the previous build. Always go through `npm test`.

## Regression discipline

Every behavioural fix in this repo ships with a test that was **verified RED by
re-applying the exact mutation the fix removes** (see the per-release records in
`CHANGELOG.md`). A test that has only ever been seen green proves nothing — several of
this repo's bugs were found precisely because mutation testing showed the suite blind to
them. So: write the test, re-introduce the bug, watch the test fail, restore the fix,
watch it pass. Keep only tests that completed that loop.

One trap in the loop: **a mutation that does not compile produces misleading silence.**
If the re-applied bug breaks the build, `pretest` fails and `node --test` never runs —
grepping the output for your test's name finds no failure, which reads exactly like "my
test passed". Read the full `npm test` tail every time — either the node:test summary
(`pass N` / `fail N`) or a compiler error — never a grep.

## Testing without hardware — the adapter simulator

`tools/kumo-adapter-sim.mjs` stands in for a real indoor unit, so the paths that need
*more than one* unit — or a unit that misbehaves on cue — can be exercised by anyone,
including maintainers who own exactly one heat pump.

```bash
npm run sim -- --units 3
```

It prints a ready-to-paste `localOnly` platform block and then serves the units,
logging every request it answers. Credentials are derived from the unit index, so the
printed block survives a restart of the simulator. Add the block to `config.json` with
its own `_bridge` so the fake units stay off the child bridge carrying the real ones;
the simulated serials cannot collide with a real one.

`--config-only` prints the block and exits without binding anything, for scripting the
config edit. Useful flags: `--humidity` (declares a paired sensor, which is what makes the client
spend a request on the sensor leaves), `--strict` (rejects two overlapping requests to
one unit, the way an adapter that tolerates a single connection does), `--bind` (listen
on the LAN address to drive a Homebridge on another machine), and `--fault i=KIND` with
KIND in `mute` / `authfail` / `busy` / `slow:MS` / `locked:C`. The last reports control `C`
(`power`, `mode` or `setpoint`) as locked in `indoorUnit.prohibits` and **still applies
writes**: what a real adapter does with a locked write is unmeasured, and a simulator
that guessed would agree with whatever we guessed — it exists to show the warning, nothing
more. Every port in the range has to be free;
a collision exits with the port named, because a simulator that half-starts produces
results that read like a bug in the plugin (it did, once — see below).

**What it can prove.** Discovery matching each device to the adapter that authenticates
its token; per-unit command routing; `localControlIps` pinning; an address nothing
answers at; the auth-failure streak warning; the per-device request mutex; `localOnly`
bootstrapping; several accessories in the Home app at once. Each of those is either
impossible or destructive to arrange on real hardware.

**What it cannot prove.** That the protocol is right. The simulator signs with this
repo's own `computeLocalToken` and answers the shapes this repo expects, so it agrees
with us by construction — *including anywhere we are both wrong*. Only real firmware
settles that, and one real unit settles it fine. Keep the division clean: hardware
answers "does the adapter accept this?", the simulator answers "do we do the right
thing with N of them?". A green simulator run is never grounds for a protocol claim in
`CHANGELOG.md`; those stay reserved for live-verified behaviour.

The same mutation discipline applies to the simulator's own fault modes: a fault that
silently does nothing would make a test pass for the wrong reason. `--strict` was
checked by firing two raw concurrent `PUT`s (detector fires) and then two concurrent
`LocalKumoClient` calls (detector stays quiet — the mutex holds).

## Asking a real unit what it reports — the probe

`tools/kumo-probe.mjs` is the other half of that division: where the simulator answers
"do we handle N units correctly", the probe answers "what does this adapter actually
say". `mapLocalStatus` keeps the dozen fields the plugin uses and drops the rest, so a
raw read is the only way to see the whole tree — which is how the undocumented fields in
`docs/protocol.md` were found.

```bash
npm run build
node tools/kumo-probe.mjs --creds-file unit.json
```

`unit.json` is one entry of the `localDevices` block `exportLocalSecrets` prints, so a
copy kept in a password manager feeds it unedited. `KUMO_IP` / `KUMO_PASSWORD` /
`KUMO_CRYPTO_SERIAL` work too; the flags also work and warn, since a command line lands
in shell history and the process list.

**Read-only structurally, not by promise.** A read in this protocol is a body of nested
empty objects that the adapter fills in, and `body()` puts `{}` at the leaf with no
parameter — there is no code path that puts a value there. That matters because some
writes on this adapter change real state: `tempSource`, `roomTempOffset`, and
`runState: "reboot"`. It is also deliberately gentle — one request at a time, a fresh
connection each, a pause between (default 1s), and no node scanning or fuzzing. These
adapters hold roughly one connection and degrade under back-to-back traffic.

Two ways to use it beyond the default list. `--node .` asks for the root, `{"c":{}}` — a
read is an empty leaf the adapter completes, so a *parent* asked empty may enumerate its
children, which beats guessing node names; worth trying at every level (`.`, `adapter`,
`adapter.status`). And bracket a run of unknown nodes with one that works —
`indoorUnit.status` first and last — because that turns the ambiguity below into a
decision: an adapter that answered before and after the unknowns was not busy in between,
so the summary says to read them as absent.

One finding from building it, because it shapes how to read the output: `serializer_error`
is returned both for "busy" and for a node the adapter cannot produce. The plugin maps it
to *busy* and is right to — it only ever asks for nodes it knows exist — but a probe
exploring unknown nodes sees both. The probe says so, and leans on whether anything else
answered in the same run. Verified against the simulator, whose fall-through for an
unimplemented node is that same code; whether real firmware agrees is exactly the kind of
thing the probe is for.

## Asking the cloud what it records about a zone — `kumo-v2-zones`

`tools/kumo-v2-zones.mjs` is the probe's counterpart on the cloud side, for one question
the adapter cannot answer: what the kumo cloud's own record of each zone says about its
wireless sensor and Dry Mode Automation. It signs in once, exactly as the plugin does at
startup (credentials from the Homebridge config, redirects refused, a refused sign-in
not retried), walks the zone tree and prints, per zone, the label, `kumoSensorSettings`,
`autoDrySettings` and `mhk2Settings` — nothing else.

```bash
sudo /opt/homebridge/bin/node kumo-v2-zones.mjs            # on the Homebridge host
```

The v2 reply also carries every unit's LAN secrets, a session token and the account
holder's personal data, so the guarantees were tested rather than assumed: against a
local fake server serving the test fixture, the output carried none of its seven secrets,
eleven personal-data sentinels, the configured credentials or the serial numbers; an
error body planted with a sentinel was never read; and a filter trap — a password, a
token, an e-mail, an address and a name planted *inside* `kumoSensorSettings` — was
withheld while `_uuid` and `lastUpdated` stayed visible. `KUMO_V2_URL_OVERRIDE` exists for that fake server and is
refused for any host but `127.0.0.1` and `localhost`.

## The `@types/node` floor

`engines.node` promises `>=22.20.0`, but `devDependencies` pins `@types/node` to `^26` —
deliberately, and against the usual convention of typing to the oldest supported Node.
The reason is upstream's, in commit `9e799e4`: the definitions had drifted to `^15`
while the plugin ran on 24, so the compiler was checking against a toolchain nobody
used, and an invalid Fanv2 characteristic compiled cleanly and only surfaced as a
runtime warning on the deployed box. Typing to what actually runs catches that class of
error; typing to the floor catches the opposite one.

The cost of that choice is that the compiler will NOT reject an API added after Node 22,
which a user on Node 22 would then hit at runtime. So the floor has to be checked by
hand whenever new platform API is introduced:

```bash
git archive HEAD | tar -x -C /tmp/types22 && cd /tmp/types22
npm install && npm install --save-dev "@types/node@^22"
npm test          # builds src, compiles the tests, runs them
```

Green means nothing in the tree needs a Node newer than the floor `engines` promises.
Note `npm test`, not `tsc --noEmit`: the tests import from `dist/`, so a bare type-check
in a fresh clone fails on missing modules rather than on anything real.

The floor was `>=20.0.0` until 2.3.13. It moved to 22.12 when the suite moved to
Homebridge 2.5.0, whose own floor that was (`^22.12.0 || ^24 || ^26`), six months after
Node 20 reached end of life. Nothing in `src/` needed the move; the last check against
the old floor was 512/512 on `@types/node@20.19.43` at `2.3.0-ca.13`. It moved again,
to 22.20, after 2.3.14, when the suite moved to Homebridge 2.6.0 and hap-nodejs 2.4.0
(`^22.20.0 || ^24 || ^26`). Nothing in `src/` needed that move either.

**Last verified 2026-12-29, after `2.3.14`:** clean compile, 738/738 tests against
`@types/node@22.20.8`, with Homebridge 2.6.0. The platform surface is small and old —
`fetch` (Node 18), `AbortSignal.timeout` (17.3), and `crypto`/`http`/`net`/`os` — and `tsconfig.json`
targets ES2018, which holds the language side well below the floor. Re-run the check if
that inventory grows. The pin follows the Node the Homebridge hosts this targets
actually run: it was `^24` until 2026-12-30, when they moved to Node 26. Bumping it past
what they run has no upside.

## Cutting a release

The fork versions as plain `X.Y.Z` from **2.3.1** onward and is published to npm as
`homebridge-mitsubishi-heatpump-ca`. The `2.3.0-ca.N` numbering was private to the
period when Canadian support was being driven on real hardware; it ended at
`2.3.0-ca.15`, and there is no plain 2.3.0 (see the CHANGELOG preamble).

1. `npm version X.Y.Z --no-git-tag-version`, update `CHANGELOG.md`, commit, push.
2. Create a GitHub Release on the `vX.Y.Z` tag. `.github/workflows/publish.yml` does
   the rest — see [Publishing to npm](#publishing-to-npm).

**Never publish a plain version lower than one already on `latest`.** `npm publish`
takes `latest` by default regardless of ordering, so backfilling a 2.3.0 after 2.3.1
exists would drag `latest` *backwards* and every Homebridge UI would offer the older
build as the current one. If an old version ever has to go up, publish it under a
different dist-tag.

To install a build that is not released — a fix under test, say — skip the registry:

```bash
npm pack   # -> homebridge-mitsubishi-heatpump-ca-X.Y.Z.tgz
```

Copy the tarball to the Homebridge host and install it from the Homebridge storage
directory. On the official Raspberry Pi image the bundled Node is **not on `PATH`**, so
name it explicitly:

```bash
sudo env PATH=/opt/homebridge/bin:/usr/bin:/bin /opt/homebridge/bin/npm install ./homebridge-mitsubishi-heatpump-ca-X.Y.Z.tgz
```

Then restart the right thing: plugin **code** changes need only a child-bridge restart;
plugin **config** changes need a **full Homebridge restart**, because a child bridge
receives its configuration from the parent process.

One-time note: a host that still has the pre-rename package must
`npm uninstall homebridge-mitsubishi-heatpump` first — both packages register the
`KumoV3` platform, and Homebridge cannot tell which one a `KumoV3` config block means.

## Publishing to npm

Publishing is: bump the version, update `CHANGELOG.md`, push, and create a GitHub
Release on the `vX.Y.Z` tag. The workflow builds, runs the suite, checks that the tag
matches `package.json`, and publishes with provenance.

**Setup, already done, do not undo it.** npm's Trusted Publishing (OIDC) is what
`.github/workflows/publish.yml` uses — there is no `NPM_TOKEN` secret anywhere. A
trusted publisher can only be configured for a package that already exists, which is
why `2.3.0-ca.13` went up by hand from a logged-in machine before the publisher was
configured on npmjs.com (Settings → Access): GitHub user `thicla01`, repository
`homebridge-mitsubishi-heatpump-ca`, workflow `publish.yml`, environment blank.
`package.json`'s `repository.url` must keep matching that repo, or OIDC refuses. Do not
add `registry-url` or `NODE_AUTH_TOKEN` to `setup-node` — they make npm expect a token
and break OIDC.

**Dist-tags.** The workflow routes by version string: anything containing `-` goes to
`beta`, a plain version takes `latest`. That rule is what keeps a prerelease out of the
Homebridge UI, which installs `latest`. The tags are not managed by any workflow beyond
that, so after a release that changes the situation, check them by hand:

```bash
npm view homebridge-mitsubishi-heatpump-ca dist-tags
```

A `beta` left pointing at something older than `latest` is worse than no `beta` at all —
it hands a tester an older build than a plain install would. Retire or repoint it:

```bash
npm dist-tag rm homebridge-mitsubishi-heatpump-ca beta
```

**Be honest about scope in the release notes.** This plugin has been verified hard, but
on one unit in one home. Multi-unit behaviour is exercised by `tools/kumo-adapter-sim.mjs`
and by tests; US/v3 accounts are exercised by neither hardware nor a real account here.

## Merging upstream

The fork tracks ukaratay's repo from v2.2.1. Before a merge, know where the fork's
weight sits — `git diff --stat v2.2.1..HEAD` (run it fresh; as of `ca.13` it reports
35 files, 8740 insertions, 179 deletions), with the changed lines concentrated in:

| File | Changed lines | What lives there |
|---|---|---|
| `src/platform.ts` | 1021 | v2 bootstrap, `reconcileImpliedConfig`, ca kill switch, local-only mode |
| `src/kumo-v2.ts` | 578 (new) | the entire v2 cloud client — no upstream counterpart |
| `src/accessory.ts` | 355 | scene-race guards, setpoint hold windows, redundant-command skips |
| `src/kumo-api.ts` | 264 | `cloudDisabled` guards, redaction, redirect guards |
| `src/local-api.ts` | 202 | auth-retry/streak policy, `isLocalHost`, 64KB reply cap, sensor/MHK2 reads |

Everything upstream touches in those files is suspect in a merge. `CLAUDE.md`'s
hard-won invariants section is the list of things a merge must not break — several are
timing- or ordering-sensitive and pinned by tests that a plausible-looking merge
resolution can silently defeat, so after any merge, run the full suite and read the
tail (see the discipline above).

## Everything else

Match the neighbours: node:test with no framework, HAP enums read off
`@homebridge/hap-nodejs` at runtime (never hand-rolled — `CLAUDE.md` records why),
design rationale in a comment next to the code it justifies, and vendor-API facts
stated once, in `docs/protocol.md`.
