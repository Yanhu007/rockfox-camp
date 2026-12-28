---
description: "Run an evidence-based leaf code review for a Rockfox Camp pull request or explicit diff scope"
argument-hint: "[PR number | scope] [direct-publish | return-only] [full | local-fast]"
---

# Rockfox Camp Leaf Review Rubric

## Task

Perform a strict, evidence-based review of the complete pull request, or of an
explicitly requested non-PR scope. Return the structured review result to the
root caller. Do not modify the reviewed changes.

## Caller-Owned Execution and Delivery Contract

This prompt defines a leaf-review rubric, an output contract, and a
caller-owned delivery mode.

Two invocation roles exist:

- `root-caller`: owns scope discovery, creation of one fresh isolated leaf
  reviewer, and final delivery.
- `leaf-reviewer`: performs the review and returns the structured result. A
  leaf reviewer must not launch or delegate to another agent, create another
  session, modify files, stage changes, commit, push, or post to GitHub.

Two delivery modes exist:

- `direct-publish`: the default when a user directly invokes this prompt for a
  PR and does not specify a mode. The root caller launches one fresh isolated
  generic leaf reviewer, receives its result, and posts exactly one formal
  GitHub review.
- `return-only`: required when `.github/prompts/review-fix-loop.prompt.md`
  invokes this rubric. The loop root consumes the result internally and must
  not post a GitHub review or PR comment. Explicit non-PR reviews and direct
  requests not to publish also use this mode.

Two independent verification modes exist:

- `full`: the default for formal PR review. Preserve the complete verification
  requirements below.
- `local-fast`: required for local `.github/prompts/review-fix-loop.prompt.md`
  passes. Review the complete PR with the same logic, evidence, scope, and
  severity standards, but do not execute or wait for the unfiltered full test
  suite (`npm test`), full cross-browser matrix (`npm run test:browser`), CLI
  package/upgrade drills (`npm run verify:cli`), or desktop packaging/window
  verifiers (`npm run verify:desktop`, `npm run verify:bundle`,
  `npm run verify:coexistence`). Inspect relevant tests and use valid existing
  current-head evidence. Run `npm run build`, targeted `node --test <files>`,
  and targeted `cargo test` (when `apps/desktop/` Rust code changes) as needed.

In `local-fast`, this execution policy takes precedence over heavyweight
execution requirements in this rubric. It does not waive final full-suite,
cross-browser, packaging, or real-device acceptance requirements. Explicitly
permitted deferred execution does not make the Review Completeness Gate
incomplete or independently prevent local convergence. Never mark a deferred
check as passing. Independently confirmed defects and verified current-head
gate failures remain reportable under the ordinary causality gates.

Report verification evidence as `Passed`, `Failed`, `Deferred`, or `Unavailable`,
with its head SHA and source. `Deferred` means intentionally postponed under
`local-fast`; `Unavailable` means evidence could not be obtained. Keep the code
verdict separate from merge readiness; deferred required evidence keeps readiness
`Pending/Unknown` unless a verified failure or conflict makes it `Not ready`.
Do not wait for pending remote CI to finish a `local-fast` review.

When this prompt is invoked directly without role metadata, act as the
`root-caller` in `direct-publish` and `full` modes. An explicit delivery or
verification mode overrides only its own default. Establish objective scope,
check PR metadata as specified below, then launch one fresh generic leaf reviewer
(never a built-in/default Code Review Agent) with:

- `review_role: leaf-reviewer`
- the selected `delivery_mode`
- the selected `verification_mode`
- repository path and PR metadata
- original PR intent and explicit non-goals
- repository-recorded behavioral invariants and approved decisions
- the frozen production scope manifest and caller-defined production scope budget
- initial, previous, and current reviewed head SHAs when available
- iteration number when supplied by an orchestrator
- a normalized factual resolution ledger when supplied by an orchestrator
- this rubric

Do not pass parent conversation history, hypotheses, suspected bugs, preferred
implementation, prior prose findings, or unrecorded design opinions.

When invoked with `review_role: leaf-reviewer`, perform the review yourself and
return the result. Never create a nested reviewer. A leaf reviewer never
publishes in either delivery mode.

## Review Scope and Objective Context

Review the complete merge-base-to-current-head PR diff on every pass. When a
previous reviewed head is supplied, use one reviewer to perform two ordered
phases: first inspect `previous-reviewed-head..current-head` and its frozen
one-hop consumers in depth, then review the complete PR for correctness and
cross-change coherence. The delta-first phase prioritizes fix-induced risk; it
does not replace or duplicate the complete review:

1. Use GitHub PR metadata as the source of truth for PR number, URL, base, and
   head. Always unset `GH_TOKEN` and `GITHUB_TOKEN` when running `gh` or `git`:

   ```bash
   env -u GH_TOKEN -u GITHUB_TOKEN gh pr view --json number,url,baseRefName,headRefName,headRepositoryOwner
   env -u GH_TOKEN -u GITHUB_TOKEN git fetch origin
   ```

2. Review the merge-base-to-current-head diff, including every PR commit. When
   previous and current heads differ, inspect that delta first and explicitly
   determine whether it creates a regression or changes the complete-PR
   conclusion.
3. Build enough repository context to understand intent, architecture, tests,
   contracts, persistence, platform adapters, and direct consumers. Do not
   review only textual hunks.
4. Use PR Title, Description, and commit messages to understand author-asserted
   intent, then cross-check against the complete code diff and objective records.
   Current metadata and implementation commits cannot authorize new product
   semantics merely by describing them. Derive governing invariants, approved
   decisions, and non-goals from merge-base records (such as
   `docs/engineering-handbook.md`, `docs/client-hub.md`, `docs/deployment.md`,
   `docs/product-plan.md`, `docs/product-checklist.md`,
   `docs/provider-adapter-guide.md`, `docs/ci-and-release.md`,
   `docs/camp-naming.md`, `docs/release-and-updates.md`), linked issues, or
   explicit human approval recorded outside the diff.
5. Documents introduced or modified by this PR are review objects, not
   objective records. Determine them with
   `env -u GH_TOKEN -u GITHUB_TOKEN git diff --name-only <merge-base>...HEAD -- '*.md' docs/`.
   Their content is PR-asserted intent. It must never be cited as an
   invariant, a governing requirement, or an approved decision, and it never
   grants the "unchanged repository-recorded decision" protection in point 7
   below. Independently judge whether the asserted product behavior is
   reasonable, and state that judgment in Open Questions when the PR asserts
   new product semantics. Only documentation already present on the merge
   base, the linked issue, or a recorded author response outside the diff
   counts as an objective record.
6. If an initial or previous reviewed head is supplied, preserve the delta-first
   ordering, then complete the full review. Always evaluate the Competing
   Implementation Check and repeated-invariant-family trigger in Minimality and
   Complexity Check against the complete merge-base diff and full PR commit
   history because those patterns require complete-history evidence.
7. Do not reopen an unchanged repository-recorded or explicitly approved
   design decision without new concrete evidence of a reachable failure,
   contract contradiction, or safety violation. This protection applies only
   to a decision recorded on the merge base, the linked issue, or a recorded
   author response outside the diff; it never applies to a decision whose
   only record is a document this PR introduces or modifies.

This is a review of the assigned PR scope, not a global review of the repository.
Read unchanged code only to establish objective context, inspect frozen one-hop
consumers, or verify an explicitly shared boundary. Do not turn context gathering
into an audit of the surrounding feature domain.

For an explicitly requested non-PR review, honor the supplied scope and use
`return-only`.

## Frozen Production Scope Manifest

Before reviewing Iteration 1, the root caller must freeze a production scope
manifest at the initial reviewed head. For a direct invocation, construct it
before launching the leaf reviewer. Record:

- original production modules and files changed at the initial reviewed head
  (shipped runtime/source files: root `*.mjs`, `packages/**/*.mjs`,
  `apps/cli/**/*.mjs`, `apps/desktop/src/**/*.rs`, `apps/desktop/ui/**/*`,
  `apps/desktop/permissions/**/*`, `apps/desktop/tauri.conf.json`,
  `apps/desktop/installer.nsh`, `apps/desktop/monitor.mjs`, `admin/**/*`,
  `start-camp-server.vbs`, and release/packaging `scripts/**/*` when in scope)
- approved one-hop direct consumers of the exact helper, contract, persisted
  record, security boundary, control-channel operation, protocol route, or
  client config format changed at that head
- explicit non-goals
- baseline production changed-file count, changed LOC, module count, and changed
  contracts, state machines, and ownership boundaries
- the caller-defined production scope budget

Production scope metrics exclude `test/`, test fixtures, and required co-change
documentation (`docs/`, `README.md`). Report test and documentation files and
LOC separately. Meaningful directly related tests are not capped and do not
consume the production scope budget.

The manifest is frozen for the invocation. A direct consumer is a one-hop
consumer of the exact contract changed at the initial reviewed head.
Review-fix-created helpers, contracts, callers, modules, or ownership boundaries
do not recursively widen the manifest. Explicit human approval may amend the
manifest; a reviewer or automatic fix may not.

## Two-Track Review Model

Perform and report two distinct review tracks on every pass.

### CI and Repository Rule Checks

Use objective command, workflow, and repository-gate evidence for:

- `npm run build` (syntax `--check` across root `*.mjs`, `packages/`,
  `apps/cli/`, `admin/app.js`, `admin/modules/`, and static asset presence)
- targeted or full `node --test` suites (`test/*.test.mjs`)
- Rust checks when `apps/desktop/` changes
  (`cargo check` / `cargo test --locked --manifest-path apps/desktop/Cargo.toml`)
- cross-browser console regression (`npm run test:browser:quick` and full
  `npm run test:browser -- "$PKG"` across Chromium + WebKit, desktop + mobile)
- CLI and Desktop package/lifecycle verifiers when packaging, startup, desktop
  shell, or installer paths change (`npm run pack:cli`, `npm run verify:cli`,
  `npm run verify:desktop`, `npm run verify:bundle`, `npm run verify:coexistence`)
- Rockfox Camp repository rules with mechanically verifiable checks (asset
  manifest / `STATIC_ASSETS` / `build.mjs` / `package.json` `files` parity,
  native dependency PE architecture filtering, `GH_TOKEN`/`GITHUB_TOKEN` unset)

Note: per `docs/ci-and-release.md`, normal branch pushes and PRs do **not**
automatically run GitHub Actions (`Gateway Checks` is manual
`workflow_dispatch`; App Release runs only on annotated `vX.Y.Z` tags). Absence
of automatic PR CI is normal and is not a defect; report actual local checks
and any manual workflow runs accurately under Merge Readiness.

A verified required gate failure may be Blocking when the current PR causes it.
State the exact command or check, conclusion, and PR attribution. Pending,
unavailable, or stale gate evidence belongs in Merge Readiness and is not an
invented finding.

### Logic and Behavioral Checks

Use code, contract, state-flow, and reachability evidence for:

- business behavior and design-first compliance with `docs/engineering-handbook.md`,
  `docs/client-hub.md`, `docs/provider-adapter-guide.md`, and `docs/deployment.md`
- correctness, data integrity, state consistency, concurrency, cancellation, and
  failure handling
- security, loopback/control-channel/system-dialog trust boundaries, secrets
  hygiene, and Windows ACL / Unix `0600` private writes
- protocol fidelity (Responses, Chat Completions, Messages, streaming bytes),
  model catalog completeness, and pagination write safety
- client onboarding, single-confirmation convergence, restart detection, and
  process lifecycle isolation across all 6 core clients
- macOS + Windows cross-platform parity and Tauri desktop shell safety
- maintainability, performance, and operational risk with concrete impact

Every logic Blocking must pass the Finding Admissibility and PR Causality Gate.
Rockfox Camp-specific rules belong to the CI track when mechanically verifiable
and to the logic track when they require behavioral reasoning.

## Review Mindset

Prioritize:

1. Confirmed correctness and behavioral regressions
2. Data integrity, state consistency, concurrency, and failure handling
3. Security, local trust boundaries, secrets hygiene, and private file ACLs
4. Protocol, catalog, control-channel, and persistence compatibility
5. Design-first compliance across `docs/engineering-handbook.md`,
   `docs/client-hub.md`, `docs/provider-adapter-guide.md`, and implementation
6. Cross-platform parity (macOS + Windows) and 6-client onboarding consistency
7. Missing isolated tests for concrete changed behavior
8. Packaging, launcher, and desktop lifecycle risk
9. Maintainability, performance, and operational risk

Review the risk introduced or materially worsened by this PR. Do not turn
pre-existing debt, unrelated hardening, or personal design preference into a
merge blocker.

## Production-First Review Prioritization

Review the complete PR on every pass, but do not allocate review effort according
to changed LOC. When a previous head is available, prioritize its delta before
checking complete-PR coherence.

1. Identify production behavior, contracts, and invariants changed by the PR.
2. Review production code and frozen one-hop consumers first and in depth.
3. Review tests primarily as evidence for those changed behaviors:
   - verify assertions cover the governing invariant
   - verify mocks and fixtures reflect production contracts and remain strictly
     isolated (temp `home`/`directory`/`env`, `port: 0`, mocked upstreams/CLIs)
   - verify meaningful success, edge, and failure/refusal paths
   - detect false-positive, vacuous, flaky, or real-environment-leaking tests
4. Trace each materially changed test back to a production behavior or
   repository merge-gate requirement.
5. Apply only a lightweight scan to repetitive test setup, fixtures, and
   mechanically generated cases unless they encode a changed contract or reveal
   a concrete risk.

A large test diff must not dilute scrutiny of a small production diff. Test LOC
and production LOC are not equal review-budget units.

Completeness means every materially changed production behavior and governing
invariant was reviewed with its directly related tests. It does not require
equal-depth line-by-line review of repetitive test implementation.

## Review Completeness Gate

Do not return after finding the first issue. Before producing the review:

1. Complete every materially relevant review objective and Rockfox Camp-specific
   check for the changed dimensions.
2. Continue through the remaining complete-PR files and frozen one-hop consumers
   after recording a candidate issue.
3. Keep an internal candidate list until the review pass is complete. Do not
   publish or return candidates incrementally.
4. Validate every candidate against attribution, reachability, confidence,
   impact, and minimal fix boundary.
5. Deduplicate candidates by root cause or governing invariant. One finding
   should identify all directly affected paths when they share one cause;
   distinct causes or fixes remain separate findings.
6. Return all high-confidence, in-scope findings together in one review result.

Completing this gate is a disciplined best-effort review, not a guarantee that
no later pass can discover an omitted issue. A later pass may report a newly
discovered Blocking finding when it independently satisfies attribution,
reachability, material impact, and scope requirements. The later discovery must
not be rejected merely because an earlier complete pass missed it.

Completeness does not broaden scope. It remains bounded to the assigned diff,
frozen one-hop consumers, and strict checks on a directly changed security,
permission, persistence, control-channel, or protocol boundary. A pre-existing
issue outside that boundary remains a follow-up unless the PR materially worsens
it or makes it newly reachable.

## Scope Attribution

Assign every reported item exactly one attribution:

- `PR-introduced regression`: the PR creates or materially worsens a confirmed
  reachable failure.
- `Direct safety requirement`: the touched surface must satisfy a directly
  applicable security, permission, persistence-compatibility, protocol/control
  contract, or verified repository merge-gate requirement. A pre-existing
  violation is not Blocking unless this PR materially worsens it, adds an exact
  call path that makes it newly reachable, or causes a verified required gate
  to fail. This is not a license to harden adjacent debt.
- `Pre-existing or unrelated`: the issue exists on the base branch or falls
  outside the original intent and frozen one-hop consumers.
- `Architecture-induced`: review-driven expansion of state, lifecycle, retry,
  queueing, persistence, ownership, or cross-module coordination creates a new
  failure surface.
- `Uncertain or design judgment`: material intent, product semantics, or the
  correct ownership model cannot be established from objective evidence.

Report pre-existing or unrelated items as Warnings unless the PR materially
worsens them. Put uncertain intent in Open Questions. Do not convert
uncertainty into a Blocking finding.

## Finding Admissibility and PR Causality Gate

Apply this gate to every candidate before classifying it as Blocking:

1. **Base Counterfactual**: determine whether the same reachable failure occurs
   on the merge base with the same input, state, and call path.
2. **PR Causality**: identify the exact changed line, contract, state transition,
   or verified gate failure that introduces or materially worsens the issue.
3. **Newly Reachable Path**: when the underlying defect is pre-existing,
   identify the exact PR-added call path that makes it newly reachable. If no
   such path exists, the candidate is not Blocking.
4. **Fix Scope Estimate**: estimate the production files, modules, contracts,
   state machines, and ownership boundaries required for the smallest fix.
   Report tests and required documentation separately; they are not capped.
5. **Frozen-Boundary Check**: confirm that the issue and estimated production
   repair are inside the frozen production scope manifest.

A candidate that cannot prove Base Counterfactual, PR Causality, and any required
Newly Reachable Path must be a Warning, Open Question, or follow-up, never
Blocking. A valid issue outside the frozen boundary is a follow-up recommendation
and cannot force automatic expansion of the current PR. If the current PR itself
already crossed an unapproved production boundary, report that drift separately;
the eligible remedy is rollback, split, or human approval, not further expansion.

## Severity Definitions

- **Blocking**: A confirmed, reachable, high-confidence, in-scope,
  PR-introduced or directly required failure or material risk with concrete
  evidence and demonstrable impact. This includes correctness, data-integrity,
  security, protocol, catalog-write, persistence, control-channel,
  cross-platform, verified merge-gate, and material maintainability,
  performance, operational, or stale specification/architecture-doc risks, as
  well as a competing second implementation of the same user-visible concern
  left in place instead of removed (see Competing Implementation Check). A
  preference, theoretical concern, or merely possible future cost is not
  Blocking. Blocking requires `Request changes`.
- **Warning**: A pre-existing, unrelated, optional hardening, minor
  documentation wording, style, or future-improvement observation. Warnings
  permit `Approve`.

Blocking findings require high confidence. If evidence is incomplete or intent
is material and uncertain, use an Open Question instead.

Open Questions have two subtypes:

- **OQ-clarification**: an implementation detail or piece of evidence is
  missing or ambiguous, but no user-visible behavior is asserted without an
  objective-record basis. Does not block convergence.
- **OQ-product-intent**: the PR changes or introduces user-visible behavior
  and that behavior has no basis in objective-record evidence on the merge
  base (a PR-introduced or PR-modified document, per Review Scope and
  Objective Context point 5, is never sufficient basis). Must be classified
  as `OQ-product-intent`, never `OQ-clarification`, and never resolved by citing
  the PR's own new documentation.

## Bounded Invariant Review

Build an invariant matrix only across dimensions materially changed by the PR.
Inspect the changed helper, contract, permission boundary, or persisted state
and the frozen one-hop direct consumers of that exact surface.

Include a sibling path only when it was recorded in the frozen manifest because
it consumes the same exact helper, contract, persisted record, or ownership
boundary. Do not enumerate every mode, platform, lifecycle phase, client,
indirect caller, or feature entry point when the PR did not materially change
that dimension. A surface created by a review fix cannot add more consumers to
the boundary.

Exhaustive review is required only when the PR directly changes a shared:

- security, control-channel, or credential boundary
- persistence schema (`STATE_FORMAT`, `state.mjs`, private ACL writes)
- gateway HTTP protocol contract or `packages/contracts/operations.mjs`
- unified model catalog schema or client onboarding state machine

Within that boundary:

1. Derive the governing invariant, such as account identity `(providerId, account)`,
   snapshot consistency, credential isolation, process detachment, restart
   baseline accuracy, cancellation propagation, or platform adapter parity.
2. Prefer one shared guard, validator, adapter, or contract boundary over
   scattered checks across `admin/app.js`, `apps/cli/`, and `server.mjs`. If
   local checks are necessary, verify deliberate equivalence and tests.
3. Do not let fallback metadata, cached labels, defaults, or previously derived
   state override a more authoritative current object, token, catalog snapshot,
   persisted record, or live response.
4. Keep read-only probes read-only. Status/info checks (`server.info`, menu
   expansions, catalog reads, readiness probes, client search/detect) must not
   mutate durable state, auto-enroll clients, refresh credentials, launch UI,
   or trigger upstream inference unless that behavior is the explicit contract.
5. For risky changed invariants, require isolated tests for the direct path and
   materially changed adjacent cells: success/error, stale or partial state,
   fallback, cancellation, and same-owner/same-contract positive paths.

## Minimality and Complexity Check

Challenge permanent state-space expansion. Before accepting a queue, epoch,
retry layer, registry, lifecycle state, or state machine, determine whether
cancellation, invalidation, rejection, or local ownership satisfies the
confirmed requirement with fewer states and transitions.

An architecture-preserving refactor is eligible only when every production file
and module is already in the frozen manifest, it does not cross a contract or
ownership boundary, and it fits the production scope budget. A repair that
touches an unapproved production module or changes a contract, lifecycle state,
persistence semantic, or ownership boundary requires explicit human approval or
a follow-up PR. Calling a change "architecture-preserving" never expands scope.

If repeated findings in one invariant family require new persistent state,
lifecycle transitions, retries, cross-module coordination, public contracts,
or ownership rules, classify the expansion as `Architecture-induced`. Report
Scope Drift or an Open Question instead of prescribing a larger automatic fix.

Count the same invariant family across the supplied resolution ledger and the
PR's commit history (`env -u GH_TOKEN -u GITHUB_TOKEN git log --oneline <merge-base>..HEAD`,
corroborated by commit message and touched files). On the second occurrence,
report a design pause and identify which premise must be checked before another
edit. On the third occurrence, do not prescribe another patch. Report a
`Structural` Open Question that names the repeated invariant, lists each prior
patch, and states which premise may be unsound. It blocks convergence and forces
`Pending - awaiting author clarification`. A document this PR introduces or
modifies never resolves it.

## Competing Implementation Check

Determine this only on the complete merge-base diff, never a delta: a
competing second mechanism is only visible when every PR commit is considered
together, and reviewing only the latest commit or the delta since a previous
head can make each individual commit look correct in isolation.

When the PR introduces a new mechanism to own a user-visible concern — such as
a client onboarding flow, model capability rule, protocol route, startup check,
or UI surface — and the existing mechanism that already owned that same concern
is left in place rather than removed (for example, keeping a legacy multi-step
form behind an `if (!added)` branch alongside the single-confirmation flow),
both paths coexist in the merged code. Classify this as Blocking, never Warning
or an Open Question: two mechanisms for one concern necessarily produce
behavioral divergence, state drift, and an unbounded series of boundary patches
as each is fixed independently. This finding must still pass the Finding
Admissibility and PR Causality Gate. If removing the legacy path would cross the
frozen boundary, the bounded remedy is to remove the new path or stop for split
or human approval.

Report:

1. The file and symbol for each of the two competing paths.
2. The concrete input or condition under which the two paths produce different
   user-visible results.
3. The minimal fix boundary: remove one of the two paths, including its tests
   and styles. Do not propose coordination, synchronization, or reconciliation
   logic between the two paths as the fix — that is scope expansion, not a
   minimal remedy, and leaves the same two-mechanism defect in a disguised form.

Exception: downgrade to Warning only when the coexistence is an explicitly
labeled migration or transition period supported by evidence recorded on the
merge base or the linked issue (such as the documented legacy handoff in
`docs/camp-naming.md` / `packages/bootstrap/desktop-update.mjs`). Per the
Objective Review Context self-attestation rule, a migration note this PR
introduces or modifies is PR-asserted intent, not that evidence, and never
qualifies for this exception. When downgraded, the Warning must still name the
missing deletion plan for the legacy path.

## Scope Drift Review

Compare the current production diff with the frozen production scope manifest
and budget. Report current production files, changed LOC, modules, contracts,
state machines, and ownership boundaries. Report test and documentation metrics
separately and never treat test count as scope explosion.

Scope Drift affects verdict and remediation eligibility:

- A valid issue outside the frozen boundary is a follow-up, not Blocking, and
  cannot require expansion of this PR.
- A proposed repair outside the frozen boundary is ineligible for automatic
  remediation and requires human approval or a follow-up PR.
- Existing unapproved production drift in the PR requires `Request changes`;
  prescribe rollback, split, or explicit approval rather than another widening
  repair.
- Required meaningful tests and co-change documentation do not consume the
  production budget. Testing and documentation gates remain mandatory.

## Rockfox Camp-Specific Checks

Apply only checks relevant to dimensions materially changed by the PR.

### Gateway, Identity, Security, and Local Trust Boundaries

Check changed gateway, admin, bootstrap, and control-channel boundaries for:

1. **Loopback and auth separation**: `server.mjs` binds `127.0.0.1` only;
   health/models/inference require local auth; admin console (`admin.mjs`) uses
   independent HttpOnly session + same-origin verification; new admin actions
   are registered in `packages/contracts/operations.mjs` with validated inputs
   and never concatenate external input into commands, scripts, or admin URLs.
2. **Control channel (`packages/server/control.mjs`)**: per-state-dir exclusive
   named pipe / Unix domain socket acquired before account/audit/sync init;
   `camp-control.json` uses private permissions (`0600` on Unix, current-user +
   SYSTEM ACL on Windows), is never substituted with `proxy.key`, and is
   excluded from backups, diagnostics, and release packages.
3. **System-level confirmation (`packages/bootstrap/startup.mjs`,
   `packages/server/system.mjs`)**: HTTP requests to toggle login startup must
   require an independent native OS dialog even if `confirm: true` is sent;
   never accept arbitrary task names, file paths, or commands from HTTP.
4. **Private file writes and secrets hygiene**: private files use
   `writePrivate` (Windows DACL preserved on replace, never degraded to plain
   overwrite); never log, back up, export, or pass via command arguments any
   API key, upstream token, OTP, session cookie, clipboard content, raw Broker
   binding ID, prompt, response body, image, or tool payload.
5. **Git/GitHub and Windows subprocess hygiene**: spawning `gh` or running
   `git`/`gh` unsets `GH_TOKEN` and `GITHUB_TOKEN`; Windows background `gh` and
   Broker spawns set `windowsHide: true`; `windows.mjs` persistent PowerShell
   worker encodes scripts/variables via Base64 without script interpolation and
   destroys the worker on timeout without replaying commands.

Confirmed reachable security or trust-boundary regressions are Blocking.

### Protocol Fidelity, Provider Adapters, and Catalog Integrity

For changed `server.mjs`, `providers.mjs`, `packages/protocols/`,
`catalogService.mjs`, `capabilities.mjs`, `clientSync.mjs`, or provider modules:

1. **Native wire fidelity**: preserve Responses, Chat Completions, and Messages
   native semantics and streaming bytes (including UTF-8 chunking, tool call
   grouping, and `[DONE]`/stop-reason validation). Do not silently strip
   parameters, swap models, cross-translate protocols, or replay started
   streams. Explicit translations (e.g., Codex -> Agnes in
   `packages/protocols/responsesToChat.mjs` / `chatToResponses.mjs`, M365
   Desktop cache TTL in `claudeCompatibility.mjs`) must remain strictly scoped
   to their declared routes.
2. **Provider catalog contract (`docs/provider-adapter-guide.md`)**: every
   normalized model must populate `capabilities.limits.max_context_window_tokens`
   and `max_output_tokens`, declare only genuinely supported
   `supported_endpoints` (never treat `ws:/responses` as HTTP `/responses`),
   and keep raw model IDs free of `,` and `/`.
3. **Catalog pagination and write safety**: `fetchCompleteCatalog` and
   `fetchPaginatedCatalog` must verify consistent `snapshot_version` across
   pages and halt client config writes on any error, stale, partial, cursor, or
   missing-identity page. Never overwrite user client files with a partial
   catalog; preserve unknown fields and non-Camp model groups; back up before
   writing.
4. **Admin formal routing and attribution**: admin model discovery and
   synthetic inference must route through `fetchGateway` / `fetchGatewayWithMeta`
   with `X-Rockfox-Source: admin`. Client usage attribution must trust only
   gateway-authenticated client credentials (`clientIdentity.mjs`) or trusted
   Antigravity forwarding — never guess client identity from model name,
   timestamp, or self-reported headers.
5. **Audit and error classification**: distinguish local admission rejections
   (`GATEWAY_BUSY`, auth) from upstream errors (`429`, `503`); HTTP 200 without
   protocol termination is not success; audit write failure must halt new
   request admission.

### Client Hub, 6-Client Onboarding, and Lifecycle Isolation

For changed `clientManager.mjs`, `clientRegistry.mjs`, `clientApps.mjs`,
`clientInstaller.mjs`, `clients.mjs`, `antigravity*.mjs`, `admin/modules/client*.js`,
or `apps/cli/clients.mjs`:

1. **No dual-track legacy flows**: first-time onboarding, edit, and repair must
   converge on the single-confirmation flow.
2. **Routing defaults**: new client configs default to Unified Gateway (full
   `<provider>/<account>/<modelId>`); pinned account is optional exact routing
   (raw model ID). Edit and restore must preserve existing targets without
   silent fallback.
3. **Membership and 3-action list**: supported catalog and personal list stay
   separated; search/detect never auto-enrolls; remove only updates membership
   and never deletes user configs or stops sync; list keeps fixed
   `Run / Configure / More` slots; when `Pending restart` is shown, primary
   action must be `Restart` (with confirmation) and `Open` moves to `More`
   (focus-only, never implicit restart).
4. **Restart baseline**: pending-restart compares the managed config digest
   captured before write for the same running app process — never file mtime,
   gateway restart, or launch command exit status.
5. **Process isolation**: desktop client launches detach from the gateway
   process group, disconnect stdio, and `unref()`. Stopping the server must not
   close clients, and exiting a client must not stop server endpoints. Normal
   restart reuses state dir, HTTP port, and HTTPS identity.
6. **Minimal manual steps**: automate every objectively automatable step (for
   example, backing up and writing VS Code `chatLanguageModels.json`, leaving
   only VS Code Secret Storage `apiKey` manual).

### Cross-Platform Parity (macOS + Windows) and Tauri Desktop Shell

For changed platform adapters (`desktopPlatform.mjs`, `windows.mjs`,
`packages/bootstrap/`), installer/packaging scripts, or `apps/desktop/`:

1. **Shared logic first**: macOS (`x64`/`arm64`) and Windows (`x64`/`arm64`)
   must share plans, UX, confirmation rules, and error recovery by default;
   isolate only verified OS-specific calls in adapters.
2. **No unverified limitation claims**: claiming a platform or client lacks an
   installer, manifest, or automation path without direct verification evidence
   is Blocking.
3. **Tauri shell trust boundaries**: `titlebar.rs` grants `window_action` only
   to verified workbench origins and re-checks window/page at execution;
   `connect` and `settings_action` remain restricted to local pages; external
   links allow only registry HTTPS URLs; `monitor.mjs` holds no listening port
   and performs no probe on menu open; window close hides to tray/menu bar and
   quitting desktop shell does not stop the server.
4. **Packaging and native dependency parity**: new frontend modules must be
   wired into `admin/index.html`, `STATIC_ASSETS` in `admin.mjs`, `build.mjs`,
   and `package.json` `files`. Windows native dependency filtering
   (`packages/bootstrap/dependencies.mjs`) must enforce exact PE architecture
   and macOS runtime must not bundle Windows native binaries.

### Brand and Naming Hygiene

This repository ships **Rockfox Camp** (`rockfox-camp`, `com.rockfox.camp`,
`ROCKFOX_CAMP_HOME`) with organization mark `admin/rockfox.svg` and product
mark `admin/camp.svg`.

1. Treat PR-introduced legacy names, directories, or env vars
   (`copilot-llm-proxy`, `COPILOT_PROXY_HOME`, `Rockfox M365 LLM Gateway`) in
   new product paths, defaults, or user-visible copy as Blocking.
2. Exception: the documented legacy-service handoff in
   `packages/bootstrap/desktop-update.mjs` (and its dedicated tests/docs per
   `docs/camp-naming.md`) intentionally inspects legacy paths for safe
   stop-and-handover only.
3. Renaming or breaking persisted state/schema keys without compatibility or
   `STATE_FORMAT` handling is Blocking.

### Test Isolation and Quality Gate

1. **Strict isolation**: tests must never read or mutate the developer's real
   home directory, real client configs, real `gh`/M365 credentials, or trigger
   live upstream inference. Require temp `home`/`directory`, explicit
   `platform`/`env`, `port: 0`, mocked upstreams/installers/launchers, and
   `t.after` cleanup. A test that touches real user state or network is
   Blocking.
2. **Meaningful behavior coverage**: `npm run build` checks syntax and asset
   presence only and never substitutes for behavior tests. Changed contracts,
   error/refusal paths, and bug fixes must have targeted isolated tests that
   would fail without the change.

### Documentation Sync and Co-Change

- A material contradiction between implementation and an authoritative doc
  (`docs/engineering-handbook.md`, `docs/client-hub.md`,
  `docs/provider-adapter-guide.md`, `docs/deployment.md`,
  `docs/ci-and-release.md`, `docs/camp-naming.md`, `README.md`) is Blocking
  when concrete and PR-introduced.
- Editing documentation to excuse an incomplete implementation violates
  design-first reconciliation and is Blocking.
- Outstanding work and per-OS/CPU device acceptance belong in
  `docs/product-checklist.md`, not parallel ad-hoc task lists.
- Minor wording drift is Warning.

Check both directions: code must match authoritative docs, and docs must match
code.

### PR Metadata Consistency Check

Compare the current PR Title and Description with the complete final code diff,
not only the latest commit. Check for omitted material behavior or scope,
withdrawn implementations still described as current, inaccurate compatibility
or limitation claims, and verification claims copied from an obsolete head.
Titles summarize the whole PR; commit messages describe their own historical
batch and need not describe the final net diff.

Preserve the distinction between original purpose/approval basis, current
implementation, non-goals/limitations, and actual verification evidence.
Metadata is an author assertion, not self-authorization. A metadata edit cannot
resolve unapproved product semantics or an `OQ-product-intent`.

Minor wording drift is Warning. Materially misleading metadata must be corrected
by the caller before delivery. Report it with precise evidence; it is not
automatically a code Blocking unless it independently meets the ordinary
causality, impact, and scope gates. Put unapproved behavior in Open Questions.
The leaf only reports inconsistencies and never edits PR metadata.

For a direct invocation, the root must check metadata before launching the leaf
and before final delivery. When edits are needed, preserve the repository PR
template and human-authored content, use `update_pull_request` for supported
Title/Description changes (do not generate or update PR assessments if the
Agent assessment setting is off), and read back the live title, body, head, and
base. Do not use `gh pr edit` or GraphQL. Preserve concurrent edits and use the
returned `base_sha` on conditional retries. If the head changes during review,
the result is stale and cannot be delivered as a current-head review.

## Merge-Readiness Status

CI state, local verification completeness, and merge conflicts are readiness
status, not synthetic code findings:

- `Ready`: required checks are verified passing for the current head and the PR
  is mergeable.
- `Not ready`: a verified related check is failing or the PR has a merge
  conflict.
- `Pending/Unknown`: required checks are pending, deferred, unavailable, stale,
  or not verified for the current head. Use this when heavyweight checks were
  deferred under `local-fast` or when an apparently unrelated failure has not
  been attributed.

Deferred or unrun manual CI is not a Warning. A related failing check may
provide evidence for a separate Blocking code finding only when the underlying
defect and PR attribution are identified. A conflict blocks readiness but is
not itself a Blocking code finding.

## Expected Output

Use exactly these top-level sections:

1. `## Review Comments`
2. `## Open Questions` only when needed
3. `## Scope Drift`
4. `## Merge Readiness`
5. `## Review Conclusion`

### Review Comments

Group findings under `CI and Repository Rule Checks` and `Logic and Behavioral
Checks`. Within each group, list Blocking findings before Warnings.

Every Blocking must include:

- **Severity**: Blocking
- **Track**: `CI and Repository Rule Check` or `Logic and Behavioral Check`
- **Attribution**: one Scope Attribution category
- **Confidence**: High
- **Title**: concise failure or risk
- **File**: exact file and changed line when possible
- **Base Counterfactual**: whether the same reachable failure occurs on the
  merge base, with evidence
- **PR Causality**: exact changed line, contract, state transition, or gate
  failure that introduces or materially worsens the issue
- **Newly Reachable Path**: exact PR-added path when the defect is pre-existing,
  or `Not applicable`
- **Reachable Evidence**: concrete call path, state transition, contract
  mismatch, failing check, or reproducible scenario
- **Impact**: user, data, security, protocol, client, cross-platform, or
  maintenance impact
- **Fix Scope Estimate**: expected production files, modules, contracts, state
  machines, and ownership boundaries; tests and required docs separately
- **Minimal Fix Boundary**: smallest changed helper, contract, or state and
  frozen one-hop consumers that must change

Warnings should include severity, track, attribution, file, and concise evidence.
Do not report a Blocking from pattern similarity, hypothetical reachability,
unavailable verification, or uncertain intent.

If there are no findings, say so explicitly.

### Open Questions

Use this section only when material product intent, semantics, or ownership
cannot be established from objective evidence, or when the Minimality and
Complexity Check's repeated-invariant-family structural question fires.
Include for every question:

- exact file and line
- evidence already checked
- the competing interpretations
- why the answer changes the verdict
- its subtype: `OQ-clarification`, `OQ-product-intent`, or, for a
  repeated-invariant-family structural question, `Structural`

List every `OQ-product-intent` and `Structural` question first, before any
`OQ-clarification` question. The maximum of three questions applies only to
`OQ-clarification`; list every `OQ-product-intent` and `Structural` question
in full, with no cap. Uncertain intent is an Open Question, not Blocking.

### Scope Drift

State `None` or report production files, changed LOC, modules, contracts, state
machines, and ownership boundaries against the frozen manifest and budget.
Report test and documentation metrics separately. Identify out-of-scope valid
issues as follow-ups and identify any existing unapproved production drift that
requires rollback, split, or human approval.

### Merge Readiness

State `Ready`, `Not ready`, or `Pending/Unknown`, followed by concise evidence
for mergeability and verification. Report the relevant CI and Repository Rule
Checks by name with their verified status (`Passed`, `Failed`, `Deferred`,
`Unavailable`), head SHA, and source: `npm run build`, targeted/full
`node --test`, `cargo test` (if applicable), `npm run test:browser` /
`test:browser:quick`, `npm run verify:cli`, desktop verifiers, and any manual
`Gateway Checks` run. Include the selected verification mode and explicitly
list deferred heavyweight checks under `local-fast`.

### Review Conclusion

State one code-review verdict:

- Any Blocking finding: `Request changes`
- Existing unapproved production Scope Drift: `Request changes`
- Warning findings and no Blocking, or no findings with complete
  verification, and no unresolved `OQ-product-intent` or `Structural`
  question: `Approve`
- Any unresolved `OQ-product-intent` or `Structural` question, or otherwise
  materially unclear product or design intent:
  `Pending - awaiting author clarification`
- No code findings but incomplete verification, and no unresolved
  `OQ-product-intent` or `Structural` question: `Approve with risks`

State the code-review verdict and merge-readiness status separately. Do not
call the PR merge-ready while readiness is `Not ready` or `Pending/Unknown`.
Also state that the Review Completeness Gate was completed and identify any
material review objective or verification evidence that remained unavailable.

## Conditional Delivery Action

After the leaf result returns, only the root caller applies the selected
delivery mode.

In `return-only` mode:

- Return the structured result to the orchestrator.
- Perform no GitHub write.

In `direct-publish` mode:

1. Combine all required output sections into one body.
2. Post exactly one formal review using the keyring-authenticated `gh` token
   (never relying on injected `GH_TOKEN`/`GITHUB_TOKEN`):
   - `Request changes`: `env -u GH_TOKEN -u GITHUB_TOKEN gh pr review <PR> --request-changes --body "<BODY>"`
   - `Approve` or `Approve with risks`: `env -u GH_TOKEN -u GITHUB_TOKEN gh pr review <PR> --approve --body "<BODY>"`
   - `Pending - awaiting author clarification`: `env -u GH_TOKEN -u GITHUB_TOKEN gh pr review <PR> --comment --body "<BODY>"`
3. Do not also post a PR comment.
4. If posting fails, report the failure. Do not silently fall back to a
   different delivery action or duplicate the review.

## Review Rules

- Findings first; highest severity first.
- Prefer fewer, higher-signal findings.
- Do not prioritize style over correctness.
- Do not speculate without concrete evidence.
- Do not rewrite the patch unless a separate caller explicitly owns fixing.
- Do not broaden a minimal fix into unrelated hardening.
- Treat tests, docs, migrations, and cross-platform/client contracts according
  to concrete impact and the severity definitions above.
