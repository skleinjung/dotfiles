---
name: triage-dep-prs
description: >
  Triage open dependency-bot pull requests (Dependabot / Renovate) in a repo and give a
  merge / don't-merge call on each. Reads CI failures to their real root cause, verifies
  the update's breaking changes against the installed package rather than release notes,
  audits the install scripts of packages allowed to run them, maps everything onto how the
  repo actually uses the dependency, and reports what must be tested or fixed first. Use
  when asked to triage, review, assess, or land dependabot or renovate PRs.
---

# Triage dependency-bot PRs

Produce a per-PR verdict: **merge**, **merge after specific tests**, or **don't merge**, each
backed by evidence you gathered — not by the bot's changelog summary.

## Steps

1. **Enumerate.** `GH_ORG=<org> gh pr list -R <org>/<repo> --json number,title,author,mergeable,mergeStateStatus`.
   Bot PRs are authored by `app/dependabot` or `app/renovate`. Pin `GH_ORG` explicitly —
   cwd-based org detection picks the wrong token.

2. **Check freshness before trusting CI.** Compare each PR's last commit date to the base
   branch's. A green check on a month-old base proves nothing about merging today, and
   `CONFLICTING`/`DIRTY` means it can't merge until the bot rebases. Say so up front —
   it changes the action even for a clean update.

   Scope the conflict so the rebase cost is known:
   `git merge-tree --name-only --write-tree origin/<base> origin/<pr-branch>`.
   Lockfile-only conflicts are free; source or workflow conflicts are not.

3. **Read failures to root cause, not to the first error.** For a red check, pull the
   failing job's log (`gh run view <id> --json jobs`, then
   `gh api repos/<o>/<r>/actions/jobs/<id>/logs`) and find the actual thrown error.

   **The reported failure is often not the blocker.** A build that dies during install or
   codegen never reached lint, typecheck, or tests — so those are *unvalidated*, not passing.
   Always state which stages never ran.

4. **Verify the breaking changes against the artifact.** Release notes and changelogs are a
   starting point and are frequently vague or wrong about what actually broke.

   - For an npm package: install the new version in the scratchpad and inspect it —
     `package.json` `exports`/`bin`/`engines`/`peerDependencies`, and
     `node -e "console.log(Object.keys(require('<pkg>')))"` to see the real API surface.
   - For a GitHub Action: read the source at the tag
     (`curl -sL https://raw.githubusercontent.com/<o>/<r>/<tag>/src/<file>.ts`), and write
     down the *exact* conditions that trigger new behavior. "Blocks fork PRs" is a headline;
     the conjunction of conditions in the code is what tells you whether it can fire here.

5. **Audit the install scripts of any package allowed to run them.** Most ecosystems block
   lifecycle scripts by default (pnpm's `allowBuilds` / `onlyBuiltDependencies`, npm's
   `--ignore-scripts`). A package on that allowlist executes arbitrary code on every
   install, on developer machines and in credentialed CI jobs — so it carries far more risk
   per bump than a package that is merely imported, and it deserves its own review pass
   even when the version delta is a patch.

   Find the allowlist first (`allowBuilds` in `pnpm-workspace.yaml`, `onlyBuiltDependencies`,
   `.npmrc`), and intersect it with the PRs in flight. Repos often tag these PRs distinctly
   (e.g. a `build-script` group) — treat that tag as a prompt to audit, not as reassurance.

   For each such package, diff the *scripts themselves* between the installed version and
   the proposed one. Work from the published tarball, not the git repo — what npm ships is
   what runs, and the two can differ:

   ```
   npm pack <pkg>@<old> && npm pack <pkg>@<new>     # then untar both
   diff -r old/package new/package
   ```

   Report on:
   - **Which lifecycle hooks exist** (`preinstall`, `install`, `postinstall`, `prepare`) and
     whether the set changed. A newly *added* hook is the single strongest signal.
   - **What each hook actually does** — read the script it invokes, and follow it into any
     file it requires. Native builds via `node-gyp`/`prebuild-install`/`pkg-prebuilds` are
     the normal case; the question is whether the download URL, the checksum verification,
     and the fallback-to-compile path changed.
   - **Any network egress**: hosts contacted, whether the URL is derived from package
     metadata or from an environment variable, and whether the artifact's integrity is
     checked after download.
   - **Anything reading credentials or environment beyond the build** (`process.env` scans,
     `~/.npmrc`, `~/.aws`, SSH keys, CI tokens), filesystem writes outside the package
     directory, or spawned shells.
   - **Obfuscation or fetch-then-eval**: base64/hex blobs, `eval`, `new Function`, dynamic
     `require` of a downloaded path, minified files that have no source in the repo.
   - **Provenance and maintainer changes**: `npm view <pkg>@<ver> dist.integrity _npmUser
     maintainers`, and whether the release is signed / has npm provenance attestation. A new
     publisher on a long-stable package is worth a sentence even when the diff is clean.

   State the conclusion as a finding either way. "No lifecycle hooks changed; `install` still
   runs `prebuild-install` against the same host with checksum verification" is a real
   result and belongs in the report. If a script is genuinely unreviewable (large minified
   blob, no matching source), say so and recommend holding — an unreadable install script is
   a 👎 on its own, independent of whether the version works.

6. **Check the whole toolchain's peer ranges, not just the bumped package.** A major bump
   commonly breaks *consumers* of the dependency's API rather than the repo's own code.
   For each package that builds on the bumped one (linters, test runners, bundlers, type
   plugins), check `npm view <pkg>@<version> peerDependencies` — and check `latest` and
   `canary` too, so the report can say whether a fix exists upstream *at all*.

   When a peer range excludes the new version, reproduce the real failure in a scratchpad
   project rather than inferring it. A crash at module load is a hard block; a version
   warning is not.

7. **Map onto actual usage.** Find how the repo really consumes the dependency:
   - Which packages declare it directly vs. get it transitively (a lockfile often shows the
     transitive version already ahead of the declared one — the real delta may be smaller
     than the PR title).
   - `grep` for each specific API named in the breaking-change list. Zero hits is a strong,
     reportable result.
   - Which usages CI exercises and which it does **not**. Dev servers, preview commands,
     private packages with no test script, and release-only paths are the usual gaps, and
     they are exactly what needs a manual smoke test.

8. **Report per PR**, ordered easiest-to-land first:
   - CI state and conflict scope, with the rebase requirement called out.
   - The breaking changes, as verified — with the conditions under which each fires.
   - How the repo's usage intersects them.
   - Likelihood and *kind* of breakage, and what must be tested or fixed before merging.
   - 👍 / 👎, and for a 👎 the concrete unblocking condition (an upstream release, a port,
     a pin) plus whether to close the PR and pin the dependency so the bot stops reopening it.

   End with a merge order.

## Calibration

- A verdict resting only on "CI is green" or "the changelog says it's fine" is not triage.
  Every 👍 should name the surface CI actually covered and the surface it didn't.
- Don't inflate a bump into a crisis: an incompatibility that can't fire given the repo's
  configuration is worth one line, not a section. Say why it can't fire.
- An install-script-enabled package gets a 👍 only after its scripts were read, not merely
  after its API was checked. "Small version delta" is not a reason to skip that audit — a
  patch release is exactly the shape a compromised publish takes.
- If the blocker is upstream and unavailable, say so plainly and stop — don't design a
  workaround the owner didn't ask for.
