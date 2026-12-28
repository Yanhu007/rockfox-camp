---
description: "Run a bounded convergent code-review and fix loop for the current branch PR in Rockfox Camp"
argument-hint: "[max-iterations=5] [max-loc-growth=20%]"
---

# Rockfox Camp Convergent Review-and-Fix Workflow

## Task

Run a local Blocking review-and-fix convergence loop for the pull request
associated with the current branch.

Each review pass launches one fresh isolated leaf reviewer for the complete PR
diff. After Iteration 1, the same reviewer first inspects
`previous-reviewed-head..current-head` and its frozen one-hop consumers in depth,
then reviews the complete merge-base diff for correctness and cross-change
coherence. The delta-first phase does not replace the complete review.
When the review reports automatically eligible Blocking findings, or the
current head has an actionable merge conflict, remediate the blocker, verify
the result, push any required change, and start another fresh review.
Convergence is reached only when a fresh complete review reports no Blocking
finding, no unresolved `OQ-product-intent` (an Open Question asserting new or
changed user-visible behavior with no basis in objective-record evidence, per
`.github/prompts/code-review.prompt.md`), no unresolved `Structural` question
(an Open Question raised when the Minimality and Complexity Check's
repeated-invariant-family threshold is met, per the same rubric), and an
immediate current-head snapshot reports no conflict, fast verification is
complete, and PR metadata accurately reflects the reviewed head.

Warning findings and `OQ-clarification` questions never independently trigger
edits or another iteration. An unresolved `OQ-product-intent` or `Structural`
question blocks convergence but is never an automatic-fix candidate: it
requires a human answer, not a code change. Unrun manual CI or pending remote
checks do not delay the loop. Do not execute or wait for the unfiltered full
suite (`npm test`), full cross-browser matrix (`npm run test:browser`), CLI
upgrade drills (`npm run verify:cli`), or desktop packaging/window verifiers
(`npm run verify:desktop`, `npm run verify:bundle`, `npm run verify:coexistence`)
during local-fast passes. Deferred heavyweight evidence is not passing evidence.

After convergence, human intent confirmation, and saved handoff, stop. Local
convergence does not establish final merge readiness; full regression,
cross-browser, packaging, and real-device acceptance checks remain an explicit
human step.

## Responsibility Boundary

This prompt exclusively owns:

- PR and objective scope discovery
- reviewer creation and isolation
- iteration and convergence
- finding triage and automatic-fix eligibility
- conflict detection and remediation
- PR metadata synchronization and saved handoff
- fix batching, fast verification, commits, and pushes
- direct-coupling, fix-minimality, architecture, and scope-drift gates
- stopping and final reporting

`.github/prompts/code-review.prompt.md` owns leaf-review standards, severity,
attribution, evidence requirements, conclusions, and the structured review
result.

Every review launched by this workflow must use:

- `review_role: leaf-reviewer`
- `delivery_mode: return-only`
- `verification_mode: local-fast`

The loop consumes review results internally. The leaf reviewer and loop root
must not post an iteration result as a GitHub review or PR comment.

## Root-Only Execution and Reviewer Isolation

This workflow may run only in the root agent session directly handling the
user's review-and-fix request.

1. Never run this workflow from inside a subagent.
2. Every review worker is a leaf. It must not launch, spawn, fork, delegate to,
   or create another agent or session.
3. A leaf must not read, load, follow, or re-execute this workflow prompt.
4. Use one fresh generic leaf reviewer per review pass. Never use a preset or
   built-in Code Review Agent, and never reuse an earlier reviewer.
5. The leaf may inspect the repository, PR, CI, mergeability, code, docs, and
   tests, but it must not modify files, commit, push, or publish.

If this workflow is invoked inside a subagent, stop without running it and
report that root orchestration is required.

## Objective Review Context

Before Iteration 1, record:

- repository path
- PR number and URL
- base and head branches
- merge base
- initial reviewed head SHA
- original PR intent
- explicit non-goals
- repository-recorded behavioral invariants (from merge-base authoritative docs
  such as `docs/engineering-handbook.md`, `docs/client-hub.md`,
  `docs/deployment.md`, `docs/product-plan.md`, `docs/product-checklist.md`,
  `docs/provider-adapter-guide.md`, `docs/ci-and-release.md`,
  `docs/camp-naming.md`)
- repository-recorded approved decisions
- the frozen production scope manifest: initial production modules and files,
  approved one-hop direct consumers, explicit non-goals, production changed LOC,
  changed-file and module counts, and changed contracts, state machines, and
  ownership boundaries
- the caller-defined production scope budget

Use PR Title, Description, and commit messages as author-asserted context and
cross-check them against the complete code diff. Derive governing invariants,
approved decisions, and non-goals from objective merge-base records, linked
issues, or explicit human approval recorded outside the diff. Rewriting current
metadata or implementation commits cannot approve new product semantics.

Documents introduced or modified by this PR are review objects, not objective
records. Determine them with
`env -u GH_TOKEN -u GITHUB_TOKEN git diff --name-only <merge-base>...HEAD -- '*.md' docs/`.
Their content is PR-asserted intent. Never cite it as an invariant, a governing
requirement, or an approved decision, and never let it grant the "unchanged
repository-recorded decision" protection that
`.github/prompts/code-review.prompt.md` reserves for merge-base-recorded
decisions. Only documentation already present on the merge base, the linked
issue, or a recorded author response outside the diff counts as an objective
record.

For every leaf review, pass only:

- the objective context above
- current and previous reviewed head SHAs
- iteration number
- current architecture and scope-boundary state
- the frozen production scope manifest and budget
- a normalized factual resolution ledger, when non-empty
- instruction to read and follow `.github/prompts/code-review.prompt.md`
- `review_role: leaf-reviewer`
- `delivery_mode: return-only`
- `verification_mode: local-fast`

Do not pass parent conversation history, subjective hypotheses, suspected bugs,
preferred implementation, prior prose findings, convergence opinions, or
unrecorded design opinions.

The root must retain a resolution ledger keyed by finding ID and governing
invariant. A normalized factual entry may be passed to a fresh reviewer and may
contain only:

- finding ID and invariant
- exact fixed commit
- regression test
- approved non-goal or rejected scope expansion, with its objective record

This ledger prevents reopening a resolved boundary without new evidence; it does
not instruct the reviewer to confirm an earlier conclusion. A reviewer may
reopen an entry only by identifying new PR causality, a newly reachable path, or
a regression after the recorded fixed commit.

## Automatic-Fix Boundaries

Before Iteration 1, require a caller-defined production scope budget. If the
invocation omits one, adopt and record all of these conservative defaults as the
effective caller budget:

- at most 5 automatic fix iterations
- no unapproved new production module
- at most 20% production changed-LOC growth after the initial reviewed head

The 5-iteration limit is a hard automatic ceiling; a caller may lower it but
automatic work may not exceed it. Count every automatic edit batch triggered by
review or conflict remediation, including a tests-only or docs-only batch.
Each iteration may produce at most one coherent fix batch, one verified commit,
and one push.

There is no production changed-file-count budget. File counts remain reporting
metrics only. Production scope is bounded by the 20% changed-LOC growth limit,
the frozen module boundary, and required human approval for new contracts,
state, or ownership.

Production metrics include shipped source files (root `*.mjs`, `packages/**/*.mjs`,
`apps/cli/**/*.mjs`, `apps/desktop/src/**/*.rs`, `apps/desktop/ui/**/*`,
`apps/desktop/permissions/**/*`, `apps/desktop/tauri.conf.json`,
`apps/desktop/installer.nsh`, `apps/desktop/monitor.mjs`, `admin/**/*`,
`start-camp-server.vbs`, and release/packaging `scripts/**/*` when in scope) and
use added plus deleted lines for changed LOC. Exclude `test/`, test fixtures,
and required co-change documentation (`docs/`, `README.md`). Report those
categories separately. Meaningful directly related tests are unlimited and do
not consume the production budget; full-suite and heavyweight acceptance
verification are deferred in this workflow and must never be manufactured as
passing.

Freeze the initial production modules and the one-hop consumers of the exact
initial contracts. A fix-created helper, contract, caller, module, or ownership
boundary never recursively widens scope.

Automatic work must stop for human approval before introducing any of the
following unless the exact change is already approved in the objective
context. Per the Objective Review Context self-attestation rule, a document
this PR introduces or modifies never counts as that approval:

- a new public gateway endpoint or protocol translation route
- a new `packages/contracts/operations.mjs` control-channel operation
- a new persistence contract, state layout, or `STATE_FORMAT` bump
- a new client onboarding lifecycle state machine
- a new product semantic or platform-limitation exception
- a new cross-module ownership model

An architecture-preserving refactor remains eligible only when every production
file and module is already approved in the frozen manifest, it crosses no
contract or ownership boundary, and the proposed production growth fits the
budget. A repair that touches an unapproved production module or changes a
contract, state machine, persistence semantic, or ownership boundary requires
human approval or a follow-up PR.

## Scope Attribution Gate

Use the Scope Attribution categories and evidence requirements defined in
`.github/prompts/code-review.prompt.md`. Validate every reported item's
attribution against the objective context before editing; do not redefine or
broaden the categories in this workflow.

Only `PR-introduced regression` and `Direct safety requirement` can be
automatic-fix candidates.

- Never automatically fix `Pre-existing or unrelated` items.
- Stop for design review on `Architecture-induced` findings.
- Stop for human clarification on `Uncertain or design judgment` items that
  materially affect the verdict or remedy.

## Automatic-Fix Eligibility

Automatically fix a finding only when all of these are true:

1. Severity is `Blocking`.
2. The failure is confirmed and reachable with concrete evidence.
3. Attribution is `PR-introduced regression` or `Direct safety requirement`.
4. The finding proves Base Counterfactual, PR Causality, any required Newly
   Reachable Path, and a Fix Scope Estimate.
5. The minimal fix stays within the frozen production manifest and approved
   one-hop direct consumers.
6. The pre-fix Scope Cost Gate passes.
7. The fix requires no new product decision or unapproved architecture change.
   Calling it architecture-preserving does not waive the frozen boundary.

A Warning never independently triggers a fix batch or another review
iteration.

If a Blocking finding is not automatically eligible, stop as blocked and
report the exact reason. Do not claim convergence while a Blocking finding
remains.

## Fix Minimality Gate

Automatic remediation must use the smallest sufficient production change that
removes the confirmed reachable failure. Discovering another valid complete-PR
Blocking finding is not over-design. Over-design occurs when the fix for a
confirmed finding introduces generalized machinery, state, coordination, or
future-case handling beyond what the evidence requires.

Before editing any automatically eligible finding, record:

1. The exact failing input, state, call path, or repository gate evidence.
2. The smallest local patch candidate, such as deleting the new path, restoring
   the prior guard, rejecting invalid input earlier, invalidating stale local
   state, moving ownership back to the existing owner, or adapting the frozen
   one-hop consumer at the existing boundary.
3. Why that local patch is sufficient, or the concrete evidence proving it is
   insufficient.
4. Every larger alternative considered and the specific proven requirement that
   justifies its extra files, state, transitions, abstractions, or coordination.

If a one-line or few-line local guard, deletion, rejection, invalidation, or
direct one-hop adaptation removes the confirmed failure, use it. Do not introduce
a queue, epoch, retry layer, registry, adapter framework, lifecycle state,
cross-module coordinator, shared abstraction, or new ownership rule for
hypothetical inputs, low-probability scenarios, unrelated hardening, or future
extensibility.

Fixes may cover only:

- the confirmed reachable failure path
- directly equivalent paths proven to share the same changed helper, contract,
  persisted record, or ownership boundary
- frozen one-hop consumers that must adapt to the exact changed surface

Do not use the Direct-Coupling Audit as permission to refactor consumers. It is
an inspection and required-adaptation boundary, not a general cleanup boundary.

A fix batch that needs extra architecture because the local patch is merely
inconvenient, not demonstrably insufficient, is ineligible for automatic
remediation. Stop for human design approval or split the work.

## Conflict and CI Evidence Boundary

At the start of every cycle and immediately before convergence, refresh the
current PR head, current base, mergeability, and any available current-head CI
evidence. Ignore superseded-head results. Note that `rockfox-camp` does not
automatically run GitHub Actions on normal PRs (`Gateway Checks` is manual
`workflow_dispatch`); do not trigger Actions automatically or wait for unrun
workflows.

Resolve a confirmed conflict against the current base under the same minimality,
Scope Cost Gate, frozen manifest, and shared budget as review fixes. Verify both
sides' intended semantics, commit, push, synchronize metadata, and require a
fresh delta-first complete review. Ambiguous semantics or an unapproved product
or architecture decision require human resolution.

An unknown mergeability state is not proof of no conflict. Refresh it with a
bounded check or establish conflict status by a safe local integration check;
otherwise report unavailable evidence and stop without claiming convergence.

CI results are review evidence, not an independent remediation trigger here. A
confirmed PR defect reported as an eligible Blocking follows the ordinary
review fix path. Do not launch workflow-log diagnosis/rerun loops or treat
pending or unexplained red CI as synthetic code findings. Preserve known
failures and verification limitations in the result and handoff.

Any conflict fix that changes the head invalidates the prior reviewed snapshot.
All fix batches consume the same automatic ceiling and scope budget.

## PR Metadata Synchronization Gate

Before the first reviewer and after every push, compare PR Title and Description
with the complete final code diff. Check every time; update only when needed.
The title must summarize the whole PR, not the latest fix.

Preserve the repository PR template and human-authored content. Distinguish
original purpose and approval basis, current net changes, non-goals/limitations,
and actual verification. Do not rewrite original intent to authorize new
semantics or present deferred tests or obsolete-head CI as passing. Do not
generate or update PR assessments when the Agent assessment setting is off.

For supported PR Title/Description changes, use `update_pull_request`, not
`gh pr edit` or GraphQL. Re-read concurrent changes, preserve them, and retry
with the returned `base_sha` when applicable. Read back Title, Description,
head SHA, and base after synchronization; stop if synchronization fails.

Commit messages must accurately describe their own batch, with root cause and
constraints in the body when material. Never rewrite existing commit history
merely to make it match the final net diff.

Metadata-only synchronization does not create a production fix batch or new
reviewed head. If it exposes an unapproved semantic or materially changes the
objective context, stop for human clarification rather than laundering intent.

## Direct-Coupling Audit Boundary

For an eligible Blocking finding:

1. State the violated invariant before editing.
2. Inspect the changed helper, contract, permission boundary, or persisted
   state.
3. Inspect only frozen one-hop callers and consumers of that exact initial
   surface.
4. Include a sibling path only when the frozen manifest records it as a one-hop
   consumer of the same helper, contract, persisted record, or ownership
   boundary.
5. Update directly coupled isolated tests and authoritative docs.

Do not audit every indirect caller, client, platform, or entry point in the
broad feature domain. A review-fix-created surface does not add its callers or
consumers to this boundary.

Exhaustive review is reserved for a directly changed shared security/control
boundary, persistence schema (`STATE_FORMAT`), gateway protocol contract,
`packages/contracts/operations.mjs`, or unified catalog/onboarding contract.

## Simplification and Complexity Gate

If the same invariant family appears a second time, pause before editing and
perform a design review of the governing premise. Record the factual result in
the resolution ledger. A third occurrence forces a stop and focused rebuild or
human decision; never apply another automatic patch.

Compare, in this order, whether the confirmed path can be closed by:

1. cancellation
2. invalidation
3. rejection
4. local ownership

Challenge proposals for a queue, epoch, retry layer, registry, lifecycle state,
or state machine. Prefer the remedy that removes or localizes state and reduces
transitions.

If the proposed fix increases persistent state, lifecycle transitions, retry
behavior, cross-module coordination, public contracts, or ownership ambiguity,
classify it as `Architecture-induced` and stop for design review. Do not expand
architecture merely to make the loop converge.

Count occurrences from both sources:

1. The resolution ledger records fix batches against the same invariant family.
2. The PR's own commit history shows commits patching the same invariant family
   before this loop's edits. Check this directly with
   `env -u GH_TOKEN -u GITHUB_TOKEN git log --oneline <merge-base>..HEAD`,
   corroborated by both commit message and touched files; do not rely solely on
   the leaf's report.

On the second occurrence, stop the current edit long enough to test whether the
design premise is sound and whether cancellation, invalidation, rejection, or
local ownership removes the recurrence without expansion. Resume only if that
review produces a bounded fix inside the frozen manifest and budget. On the
third occurrence, report a `Structural` Open Question, list every prior patch,
and stop for rebuild or human decision. An architecture-preserving label never
overrides this rule or the frozen boundary.

## Architecture Decision Handling

When a valid Blocking finding cannot be fixed without an architecture change:

1. Stop automatic editing before introducing the change.
2. Report the violated invariant, reachable failure, why local remedies are
   insufficient, the smallest proposed architecture change, affected contracts
   and ownership, migration or compatibility impact, and whether the work still
   fits the original PR intent.
3. Request explicit human design approval.
4. If approval is recorded in the linked issue or an author response outside
   the diff, or in design documentation already present on the merge base,
   refresh the objective context and explicitly amend the frozen manifest and
   budget, then resume under that exact approved decision. A document this PR
   introduces or modifies never constitutes that approval, per the Objective
   Review Context self-attestation rule.
5. If the approved change materially leaves the original intent or frozen
   one-hop boundary, split it into a separate PR instead of resuming this loop.

Human approval makes the recorded decision reviewable; it does not waive
correctness, testing, compatibility, Scope Drift, or convergence requirements.

## Convergence Loop

### 1. Establish the Initial Baseline

Use non-interactive, keyring-authenticated commands (always unsetting
`GH_TOKEN` and `GITHUB_TOKEN`, verifying identity is `Yanhu007`):

```bash
env -u GH_TOKEN -u GITHUB_TOKEN gh api user --jq .login
env -u GH_TOKEN -u GITHUB_TOKEN gh pr view --json number,url,baseRefName,headRefName,headRepositoryOwner
env -u GH_TOKEN -u GITHUB_TOKEN git fetch origin
```

Use PR metadata rather than local branch guesses. Record the current PR head as
the initial reviewed head and establish the complete merge-base-to-head scope.
Classify production, test, and documentation files separately. Freeze the
production scope manifest and caller budget before launching the first leaf.

### 2. Check Conflicts and Synchronize Metadata

Refresh current-head mergeability and any available CI evidence. Resolve
confirmed conflicts under the Conflict and CI Evidence Boundary before
launching a leaf. After a push, refresh the head and repeat this step. Check
and synchronize Title/Description under the PR Metadata Synchronization Gate
before review. Freeze the head for each review pass. If an unexpected external
head change occurs, stop rather than push over another author's work or claim
that a stale review covers the new head. Base advancement requires refreshed
conflict evidence.

### 3. Launch One Fresh Leaf Reviewer

Launch one fresh generic leaf reviewer (never a built-in Code Review Agent)
with the objective context and this instruction:

```text
You are a leaf reviewer in an isolated review context.
review_role: leaf-reviewer
delivery_mode: return-only
verification_mode: local-fast

Do not use parent-agent conversation context or speculation.
Do not launch, spawn, fork, delegate to, or create another agent or session.
Do not read, load, follow, or execute review-fix-loop.prompt.md.
Read and follow `.github/prompts/code-review.prompt.md` using the supplied
objective context and review metadata.
Review the complete merge-base-to-current-head PR diff. When a previous reviewed
head is supplied, first inspect previous-reviewed-head..current-head plus frozen
one-hop consumers in depth, then review the complete PR for correctness and
cross-change coherence. Use the normalized factual resolution ledger only to
avoid reopening resolved entries without new evidence.
Return only the structured review result.
Do not execute or wait for the unfiltered full `npm test` suite, full
`npm run test:browser` matrix, `npm run verify:cli`, or desktop package/window
verifiers. Review their relevant tests and use valid current-head evidence;
explicitly mark deferred verification.
Do not modify files, commit, push, post a GitHub review, or post a PR comment.
```

Pass the PR number, URL, refs, iteration number, initial/previous/current head
SHAs, original intent, invariants, non-goals, approved decisions, frozen scope
manifest and budget, and normalized factual resolution ledger.

### 4. Triage the Returned Review

After the leaf returns:

1. Confirm that the leaf completed the Review Completeness Gate, covered every
   materially relevant objective, and returned all candidates together. If the
   pass is incomplete, discard it and rerun the same iteration with a new fresh
   leaf before editing.
2. Validate every Blocking finding against Base Counterfactual, PR Causality,
   any required Newly Reachable Path, Fix Scope Estimate, reachable evidence,
   attribution, confidence, impact, and frozen boundary.
3. Correct attribution only when objective repository evidence proves the leaf
   classification wrong. Do not dismiss a finding based on preference.
4. Compare each Blocking finding with the resolution ledger and classify it as
   an unresolved known root cause, a fix-induced regression, or a previously
   omitted but independently valid in-scope finding.
5. Accept a later-discovered finding only when it independently satisfies every
   Blocking and automatic-fix requirement inside the frozen boundary. Convert a
   valid out-of-scope structural issue to a follow-up recommendation. Reject
   scope expansion, hypothetical risk, design preference, and unchanged
   previously resolved findings without new concrete evidence.
6. Collect all automatically eligible Blocking findings.
7. Do not add Warning findings to the fix batch.
8. If any Blocking finding is not automatically eligible, stop as blocked for
   human action.
9. Collect every unresolved `OQ-product-intent` from the leaf result. An
   `OQ-product-intent` is never an automatic-fix candidate: it requires a human
   answer, not a code change. Its presence blocks convergence exactly like an
   ineligible Blocking finding, and it is not resolved by writing or editing a
   document in this PR.
10. Collect every unresolved `Structural` question from the leaf result, and
    independently re-check the Simplification and Complexity Gate's
    repeated-invariant-family threshold against both the resolution ledger and
    a direct `env -u GH_TOKEN -u GITHUB_TOKEN git log --oneline <merge-base>..HEAD`
    check. A `Structural` question is never an automatic-fix candidate and
    blocks convergence exactly like an unresolved `OQ-product-intent`.
11. Refresh mergeability, current-head CI evidence, and metadata before
    declaring convergence. Confirm that the live head is the exact head
    reviewed by the leaf; a prior-head review cannot establish current-head
    convergence.
12. If a new confirmed conflict is present, remediate it and require a fresh
    review. Synchronize materially stale metadata before delivery.
13. If there are no Blocking findings, no unresolved `OQ-product-intent` or
    `Structural` question, no conflict or unapproved scope drift, completed fast
    verification, and synchronized metadata, local convergence is reached.
    Warnings, `OQ-clarification`, and deferred heavy verification do not
    independently prevent local convergence.

Apply the rubric's Merge-Readiness Status rules when consuming CI and
mergeability evidence. Preserve observed CI failures and deferred checks in
readiness and handoff; local convergence is not a claim that full acceptance
is complete.

### 5. Run the Pre-Fix Scope Cost Gate

Before any modification, report:

- current production changed-file count, changed LOC, modules, contracts, state
  machines, and ownership boundaries against the initial reviewed head
- proposed production files, changed LOC growth, modules, contracts, state
  machines, and ownership boundaries for the whole batch
- the Fix Minimality Gate result for each automatically eligible finding,
  including the smallest local patch candidate and why any larger change is
  required by concrete evidence
- test and required documentation files and LOC separately
- remaining automatic fix iterations

Reject the batch before editing when it would exceed the caller budget, add an
unapproved production module, cross an unapproved contract or ownership
boundary, fail the Fix Minimality Gate, or exceed the hard five-iteration
ceiling. Convert out-of-scope issues to follow-ups. Required meaningful tests
and co-change docs do not consume production budget and may not be omitted to
make a batch appear smaller.
If the current PR already contains unapproved production drift, stop and
recommend rollback, split, focused rebuild, or explicit approval; do not add
another widening repair.

### 6. Apply One Coherent Fix Batch

Triage all eligible Blocking findings before editing.

1. Read relevant authoritative docs (`docs/engineering-handbook.md`,
   `docs/client-hub.md`, `docs/provider-adapter-guide.md`, `docs/deployment.md`).
2. State each governing invariant.
3. Run the frozen Direct-Coupling Audit Boundary.
4. Run the Fix Minimality Gate and select the smallest sufficient local patch
   for each confirmed reachable failure.
5. Run the Simplification and Complexity Gate for repeated invariant-family
   findings.
6. Apply only the pre-approved production changes from the Scope Cost Gate.
7. Update directly affected isolated tests (never touching real home/configs
   or live upstreams) and directly related documentation when behavior or
   contracts change.
8. Preserve unrelated working-tree changes.

If the findings cannot be resolved coherently inside the selected minimal local
boundaries, stop and recommend splitting the work. A "coherent" batch means a
small set of local repairs for proven failures, not a new shared framework or a
coordination layer. Do not create separate commits per finding.

### 7. Verify, Commit, and Push Once

Run relevant fast repository checks before committing, as applicable to the
touched surfaces:

```bash
npm run build
node --test <targeted-test-files>
# When apps/desktop/ Rust sources change:
cargo test --locked --manifest-path apps/desktop/Cargo.toml <targeted-test-filter>
# Optional quick smoke only when admin/ UI changed and Playwright is installed:
npm run test:browser:quick
```

Select explicit test files covering touched modules and frozen direct consumers
(refer to the test matrix in `docs/engineering-handbook.md`). Never run the
unfiltered full `npm test` suite, full `npm run test:browser` matrix,
`npm run verify:cli`, or desktop package/window verifiers in this workflow,
including in the reviewer. Do not let an empty selector run the full suite.
All tests must remain strictly isolated (temporary `home`/`directory`/`env`,
`port: 0`, mocked upstreams/installers/launchers). Record heavyweight
acceptance as `Deferred` unless valid current-head evidence already exists.

Fix related fast-verification failures before committing. If an unrelated
pre-existing failure prevents safe verification, stop and report it.

Inspect the working-tree-inclusive diff against the recorded PR merge base
before committing. Mark only intended new files as intent-to-add so the diff
includes them; never alter unrelated untracked files:

```bash
env -u GH_TOKEN -u GITHUB_TOKEN git add --intent-to-add -- <intended-new-files>
env -u GH_TOKEN -u GITHUB_TOKEN git diff --numstat <merge-base-sha> -- <files>
```

Then:

1. Inspect `env -u GH_TOKEN -u GITHUB_TOKEN git status --short`.
2. Review the complete intended diff.
3. Stage only files in the coherent fix batch (never `git add .`).
4. Create one English Conventional Commit for the iteration as `Yanhu007`.
5. Include:

   ```text
   Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>
   ```

6. Push once with `env -u GH_TOKEN -u GITHUB_TOKEN git push`.
7. Read the actual PR head, synchronize Title/Description, and read back their
   current values and head/base. A failed synchronization blocks continuation.

Do not commit or push per finding.

After every batch, report actual metrics separately:

- production files, changed LOC, modules, contracts, state machines, and
  ownership boundaries
- test files and changed LOC
- documentation files and changed LOC

Only production growth drives budget stops. Test count does not indicate scope
explosion.

### 8. Run Bounded Follow-Up Reviews

After the push:

1. Record the just-reviewed pre-fix head as the previous reviewed head and the
   pushed post-fix head as the current head. Do not set both to the pushed head;
   that would erase the delta requiring review.
2. Start the next numbered pass with a new fresh generic leaf reviewer.
3. First inspect `previous-reviewed-head..current-head` plus frozen one-hop
   consumers, then review the complete merge-base diff. The complete review may
   find issues anywhere in the PR, but causality and the frozen boundary still
   control Blocking status and automatic remediation.
4. Pass the normalized factual resolution ledger but no prior prose findings,
   subjective hypotheses, or implementation opinions.
5. Allow a genuinely omitted Blocking finding only when it proves causality and
   remains inside the frozen boundary.
6. Stop for split, follow-up work, rebuild, or human decision if blockers remain
   after five automatic fix iterations.

Repeat the delta-first complete review after every changed head. A clean
complete review, clear current conflict snapshot, completed fast verification,
and synchronized metadata establish local convergence.

## Stop Conditions

Stop when any of these is true:

1. A fresh complete PR diff review reports no Blocking finding, no unresolved
   `OQ-product-intent` or `Structural` question, and an immediate current-head
   snapshot reports no conflict, fast verification is complete, and metadata is
   synchronized. This is local convergence even if Warnings, `OQ-clarification`,
   or deferred heavy verification remain. It is not final merge readiness.
2. A Blocking finding is valid but not automatically eligible.
3. A fix requires a new public gateway endpoint, `operations.mjs` control
   contract, `STATE_FORMAT` / persistence contract, lifecycle state machine,
   product semantic, or cross-module ownership model.
4. The same invariant family occurs a third time in the resolution ledger and
   PR-native commit history combined. This produces a `Structural` Open Question
   and forces stop/rebuild; never apply a third automatic patch.
5. Product or design intent remains materially unclear. This is triggered by
   any unresolved `OQ-product-intent`: it requires human clarification, not an
   automatic fix, and never converges by citing a document this PR itself
   introduces or modifies.
6. The pre-fix Scope Cost Gate fails, the production budget is exhausted, an
   unapproved production module or boundary is required, the Fix Minimality Gate
   fails, or existing Scope Drift leaves the frozen manifest.
7. Safe work requires destructive action, secrets, unavailable permissions, or
   unavailable external services.
8. An unrelated pre-existing failure prevents safe verification or commit.
9. A conflict cannot be safely resolved or its status cannot be established with
   available evidence and permissions.
10. Five automatic fix iterations have completed and any blocker remains. Stop,
    explain why the change has not converged, identify split and necessary
    follow-up options, and require the user to decide the next action. Never
    start a sixth automatic fix iteration.
11. PR metadata cannot be safely synchronized or read back for the current head.

## Pre-Merge Intent Restatement

After convergence is reached and before producing the Final Output, restate
the change in human terms and require explicit human confirmation before
declaring completion.

1. Read only the final code diff. Do not read or cite this PR's description,
   commit messages, or any document this PR introduces or modifies; those are
   PR-asserted intent, not what a user will actually observe, and restating
   them back would just launder the same self-attestation this workflow exists
   to catch.
2. From the final code alone, derive 3 to 7 user-visible behavior assertions.
   Each assertion is one plain natural-language sentence describing what a
   user will actually see or experience, never implementation structure,
   class names, or internal data flow. Attach to each assertion the file and
   symbol that most directly demonstrates it.
3. Present the assertions to the human and require explicit confirmation
   before declaring the loop complete. If the human rejects any assertion,
   stop this invocation for a human-directed rebuild or a new bounded
   review-and-fix invocation. Do not reopen this loop after its clean complete
   review.

## Save Handoff and Stop

After local convergence and human intent confirmation, save a handoff in the
session artifacts directory, not the repository. Include:

- PR identity, refs, initial and final reviewed head, merge base, and observed
  base SHA
- original intent, objective approvals, frozen manifest and production budget
- cumulative fix-batch count, remaining allowance, actual production growth,
  and resolution ledger including repeated-invariant counts
- final review conclusion, Warnings, and unresolved clarification questions
- fast verification results and any available current-head CI evidence, each
  with source/SHA; explicitly list deferred heavyweight checks (`npm test`,
  `npm run test:browser`, `npm run verify:cli`, desktop verifiers, and any
  manual `Gateway Checks` run)
- synchronized metadata evidence and human intent confirmation
- known failures, readiness limitations, and the handoff artifact path

Do not automatically trigger `Gateway Checks` or heavyweight release/packaging
scripts after convergence; leave final merge-readiness verification to explicit
human action.

## Final Output

Use:

```markdown
## Result
<Local convergence achieved; final merge readiness not established, or stopped
on a human blocker.>

## Iterations
- Iteration <N>, head <SHA>: <review outcome>
- Fix batch <N>, commit <SHA>: <coherent fix summary>
- Conflict remediation <N>, head <SHA>: <integration outcome>

## Final Review
- Blocking: <count and concise status>
- Conflicts: <count and concise status at the final snapshot>
- Warning: <count and concise status>
- Conclusion: <leaf review conclusion>
- Delivery: return-only; no GitHub review or PR comment posted

## Open Questions
- <List every unresolved `OQ-product-intent` and `Structural` question, in
  full, with file, line, and why it blocks convergence. For a `Structural`
  question, name the repeated invariant and list each prior patch. Note
  remaining `OQ-clarification` questions concisely, or state `None`.>

## Pre-Merge Intent Restatement
- <List the 3-7 code-derived user-visible behavior assertions with their
  supporting file/symbol, and the human confirmation outcome. Omit only when
  convergence was not reached.>

## Scope Drift
<Production files/LOC/modules/contracts/state/ownership against the frozen
manifest and budget; test and docs metrics separately; follow-ups and any
split/rebuild recommendation.>

## Verification
- <Fast commands and results; Passed/Failed/Deferred/Unavailable with SHA/source>
- <Deferred full `npm test`, `npm run test:browser`, `npm run verify:cli`, and
  applicable desktop verifiers>

## PR Metadata
<Title/Description synchronization and read-back result for the final head.>

## Handoff
<Session artifact path and remaining shared budget. Final heavyweight
verification requires separate manual execution; none was started.>

## Merge Readiness
<Ready, Not ready, or Pending/Unknown with evidence.>

## Remaining Blockers
- <Only when convergence was not reached.>
```

Do not claim the PR is clean merely because no automatic fix was eligible.
State whether local convergence was achieved with no observed code blockers or
conflicts and disclose remaining Warnings, Open Questions, deferred checks,
readiness limitations, and Scope Drift.
