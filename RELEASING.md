# Releasing NanoClaw

Starting with v2.0.63, the goal is to publish a GitHub Release for every `package.json` version bump that lands on `main`. A maintainer prepares the release in a pull request, then runs the explicit Release workflow after it merges. The intent is _timeliness_, not strict 1:1 correlation with every bump.

Each release ships:

- A tagged commit on `main` (`vX.Y.Z`).
- A `CHANGELOG.md` entry under `## [<version>] - <YYYY-MM-DD>`.
- A GitHub Release whose body mirrors the CHANGELOG entry plus a contributors section.

Versions are calendar-based, `YYYY.M.PATCH`, starting with 2026.10.0 (after 2.4.0): the year, the month of the release without a leading zero (`2026.9.0`, never `2026.09.0`), and a patch number that starts at 0 each month. A version says how old an install is, and it still sorts after every 2.x release.

## When to cut a release

A release is cut by a maintainer publishing it. The trigger is a release PR that bumps `package.json` and adds its `CHANGELOG.md` entry. There is no fixed schedule, and back-to-back changes may be rolled into one release. Cutting at least weekly is preferable to batching: smaller releases are easier to read, pin, and revert.

## What goes in a release

`CHANGELOG.md` is the canonical record of user-visible change. The release body on GitHub mirrors it. Aim for:

- **A short opening.** One paragraph starting `NanoClaw X.Y.Z adds …` that names what matters for the person running NanoClaw, then the categories below.
- **`### ⚠️ Before you update` first** whenever an entry needs action or changes cost. Every `[BREAKING]` item lives here with its migration inline on the same bullet line: keep the tag at the start of the line (the update controller and `scripts/release.mjs` look for it), say who is affected, the exact command or edit, and how to check success. A link to a longer detect/fix/verify/rollback guide may follow the inline action, never replace it.
- **Then `### ✨ New`, `### 🛠️ Fixes`, `### 🔒 Security`, and `### 🔧 For custom installations`**, in that order, skipping empty ones. One emoji per heading, always with the text label.
- **One outcome per bullet.** A bold lead that states the operator-facing result, then one or two sentences of detail. Fold small related fixes into one bullet rather than adding a plain-bullet tail.
- **Inline commands and repo-relative doc links**, e.g. `[gateway migration](docs/gateway-seam.md#migrating-an-existing-installation)`. Distinguish new installations, existing installations, and customized forks when the action differs.
- **No PR numbers** in the user-facing prose. PR references can live in the GitHub Release's `## Contributors` section.

Keep `## [Unreleased]` and dated `## [X.Y.Z] - YYYY-MM-DD` headings unchanged; categories are level-three headings inside the version section and `scripts/release.mjs extract` carries them into the release body. Published release bodies are immutable; improve the next entry rather than rewriting history. [CHANGELOG.md](CHANGELOG.md) `[2.4.0]` is the reference entry.

## Harvesting release notes from merged pull requests

The v2 pull request template (`<!-- nanoclaw-pr-template:v2 -->`) carries a fenced
```release-note``` block: one user-facing line, written by the contributor who knows what changed.
The comment above that block gives contributors the tone rules from "What goes in a release":
a bold operator-facing lead, at most one sentence of detail, no internals or PR numbers.
`scripts/release-notes.mjs` collects those blocks across a merge range and prints a draft for you
to edit:

```bash
node scripts/release-notes.mjs draft                      # since the last tag reachable from HEAD
node scripts/release-notes.mjs draft --since v2.3.0        # explicit range start
node scripts/release-notes.mjs draft --until <sha> --json  # machine-readable
```

It reads pull request bodies and labels through `gh api graphql`, so an authenticated `gh` is
required. Harvested notes are grouped by the PR's `kind/*` label — the same managed vocabulary
`.github/workflows/label-pr.yml` applies — and each bullet carries its PR link and author so you can
go back to the source. Pull requests whose block is absent or still holds the template prompt are
listed under **Needs a line** instead of being dropped silently; write a line for the user-visible
ones and ignore the rest. A PR that ticked the breaking-change box keeps its `[BREAKING]` warning
there too, so an unwritten migration cannot disappear from the draft.

The draft is a starting point, not the entry. Curate it into the shape described above, then paste
what you keep under `## [Unreleased]`. The tool prints to stdout and never writes `CHANGELOG.md`.

### The release-note check

The `release-note` check in `.github/workflows/release-note.yml` runs `scripts/check-release-note.mjs`
whenever a pull request is opened, reopened, pushed to, or has its description edited. It passes when
the description checks **No user-visible behavior change** or its `release-note` block holds a
line. Otherwise it fails and points the contributor at the template's "User and release impact"
section. It reads the block with the harvest's own parser, so an untouched template prompt counts as
empty in both places: every passing pull request either declared no user-visible change or left a
line for the draft.

Editing the description re-runs the check without a new commit, so a maintainer can also fix a
contributor's description directly. A pull request that merged after the check and still appears
under **Needs a line** normally ticked **No user-visible behavior change**; confirm that claim rather
than writing a line for it.

## Publishing the release

Before any release run, a repository administrator must configure and re-check its external safety controls:

- Create a `release` environment with `amit-shafnir`, `gavrielc`, `glifocat`, `omri-maya` and `zvi-fried` as its only required reviewers, allow self-review, prevent administrator bypass, and add a deployment branch policy that permits only `main`. The publish job, not the environment, refuses stable self-approvals by anyone not on its allowlist (see below). Create a `prerelease` environment the same way, but with `glifocat` as its only required reviewer (see [Pre-releases](#pre-releases)). Merely naming a missing environment in a workflow is not protection: GitHub creates it without protection rules on first use.
- In a branch ruleset that targets `main`, add a required-reviewers rule: a team must approve (at least 1) every pull request that changes `.github/**`, with no negated patterns. The stable self-approval allowlist lives in `release.yml`, so stable `verify` fails without this rule.
- Enable immutable releases under **Settings → General → Releases**. This locks the tag and assets after publication and applies only to releases published after the setting is enabled.

Also create an active tag ruleset for `refs/tags/v*` that restricts updates and deletions, with no bypass. It closes the gap between the workflow pushing a tag and publishing the immutable release while still allowing a new tag to be created.

The workflow's `GITHUB_TOKEN` cannot read the immutable-release setting because GitHub's endpoint requires repository Administration-read permission. An administrator must therefore perform this preflight before the maintainer dispatches `verify`:

```bash
gh api -H 'X-GitHub-Api-Version: 2026-03-10' \
  repos/nanocoai/nanoclaw/immutable-releases

gh api repos/nanocoai/nanoclaw/rulesets \
  --jq '.[] | select(.target == "tag" and .enforcement == "active") | {id, name}'
```

The first command must return `{"enabled":true,...}`; a 404 is a hard stop. Use the returned tag-ruleset ID to read its full configuration and confirm that it targets `refs/tags/v*`, restricts updates and deletions, and has no bypass actors. Record the administrator, timestamp, immutable-setting response, and ruleset ID in the release tracker. Do not dispatch based only on a “done” message.

The Release workflow independently checks the protected environment for the requested version (`release`, or `prerelease` for `x.y.z-beta.N` and `x.y.z-rc.N`) in both `verify` and `publish` modes. Each roster is an exact authorization boundary, not a minimum: roster changes require a reviewed workflow and runbook update. Dispatching from any ref other than `main` fails before verification starts.

A stable release needs a second person. Before it checks out the target, the stable publish job reads its run's approval history and fails if the person who started or re-ran the run approved it (matched by account ID), unless that login is on `SELF_APPROVAL_ALLOWLIST` in `release.yml` (today only `glifocat`). It also fails if it finds no approval at all, or if an app or bot started or re-ran the run. The history covers every attempt of the run, so a re-run is refused when its re-runner or the original dispatcher approved any earlier attempt. Dispatch a fresh run instead; publish resumes from an existing tag. Re-running only the `publish` job reuses that run's own workflow file and skips `verify`, so a run started before a `release.yml` change keeps its old checks. It can only publish its own version; once that version is published, a re-run changes nothing.

1. Open one release PR that:
   - bumps `package.json` to the exact version being released;
   - moves the curated user-facing notes from `Unreleased` to `## [X.Y.Z] - <YYYY-MM-DD>` in `CHANGELOG.md`;
   - keeps every breaking change's migration path inline;
   - leaves `## [Unreleased]` in place for the next cycle.
2. Merge the release PR only after normal CI passes.
3. After an administrator records the safety-control preflight, copy the full 40-character SHA of the merged release commit. In **Actions → Release**, select `main`, enter that SHA and the exact version without a `v` prefix, choose `verify`, and run the workflow. It checks the protected release environment and release metadata, then reruns the format check, typechecks and host and container tests on that exact commit. It makes no repository changes. Lint and the other `ci.yml` jobs are not rerun here; they ran on the release PR (step 2).
4. Read the verification summary. Confirm the target SHA, previous tag, extracted notes, and absence (or safe recovery state) of the new tag and release.
5. Run the same workflow again with the same version, the same full SHA, and `publish`. The publish job re-verifies the immutable inputs, creates an annotated `vX.Y.Z` tag on that exact commit, assembles the curated notes plus contributor sections, and publishes the GitHub Release.
6. Read back the tag target and release body from GitHub. Confirm `package.json`, the tag, the release title, and the changelog all name the same version.

The workflow never commits or pushes to `main`. After creating the Release, it retries the read-back six times with bounded exponential backoff while GitHub propagates either the new Release listing or its immutable state. Exact title, body, tag, and SHA mismatches still fail immediately, and the workflow fails closed after the retry deadline.

If publication fails after the tag push, rerun `publish`: it accepts an existing annotated tag only when that tag resolves to the exact workflow SHA, then resumes release creation. If the release was already published, the rerun succeeds without writing only after the tag target, release tag, title, published state, non-prerelease state, immutable state, and body all exactly match the requested publication. A release that remains mutable never becomes a successful retry; any mismatch fails closed.

## Rollup releases

If multiple `package.json` bumps land between two GitHub Releases (as happened between v2.0.54 and v2.0.63), the next release is a rollup: its CHANGELOG entry covers everything merged since the last released tag, and the body opens with a one-line "Rollup release covering vX.Y.Z through vX.Y.W." note. The recovery release receives a fresh version so its package bump and changelog entry can still be reviewed together. After catch-up, return to one release per bump.

## Pre-releases

A pre-release lets people test the next version early. It uses the same workflow and the same steps as above, with these differences:

- **Version** is `X.Y.Z-beta.N` or `X.Y.Z-rc.N` (N starts at 1), where `X.Y.Z` is the next stable version. Use `beta` for early builds that are not release quality yet. Switch to `rc` only for the last build or two, when the release is close. Other suffixes are rejected.
- **Order**: within one version, every `beta.N` comes before every `rc.N`, and both come before `X.Y.Z`. Verification refuses a new tag that does not sort above every existing tag of `X.Y.Z`, because the beta channel would never offer it: a beta after an rc, `beta.2` after `beta.3`, or any pre-release once `vX.Y.Z` exists. A publish rerun for a tag that already exists is not refused. The workflow runs this check from its own commit against the tag list from `git ls-remote`, so it also covers older target commits; a failed or empty tag lookup fails the run.
- **The release PR** bumps `package.json` to the pre-release version and leaves `CHANGELOG.md` alone. The notes are the `## [Unreleased]` section as it stands, which must hold at least one bullet. Verification fails if `## [X.Y.Z]` is already in the changelog.
- **Approval** comes from the `prerelease` environment: `glifocat` is its only reviewer and may approve his own run, so a pre-release needs no second person. The `release` environment and its reviewers still gate every stable version, and only allowlisted maintainers may approve their own stable run.
- **Publication** creates an annotated, immutable `vX.Y.Z-beta.N` or `vX.Y.Z-rc.N` tag and a GitHub Release marked Pre-release and never latest. On the first pre-release, confirm GitHub reports it as immutable; the read-back step fails closed until it does.

Contributor lists and the compare link always start from the previous stable tag, so the stable `X.Y.Z` release covers everything its pre-releases covered. To promote, open the normal stable release PR: bump `package.json` to `X.Y.Z` and move `Unreleased` to the dated `X.Y.Z` section.

## Channels and stability

- **Stable** — the newest non-prerelease release, shown as "Latest release" on the GitHub Releases page. Consumers that want auto-bump follow GitHub's `/releases/latest` pointer, which never returns a pre-release.
- **Beta** — the newest `vX.Y.Z-beta.N` or `vX.Y.Z-rc.N` release marked Pre-release, when it is newer than stable. Optional; there may be none between stable releases.
- **Pinned** — any tagged release. Reproducible and the recommended choice for packagers and forks; published tags are not moved or retracted.

The tag is the source of truth — a GitHub Release's `target_commitish` always points to a tagged commit.
