# Roadmap

What comes next, roughly in order. nextlevel is a preview: this list changes as real use finds new problems, and a
field report that blocks someone comes first. `docs/HISTORY.md` has what is done.

## Safety: from bars to walls
- **Workers can't reach the hub at all** (FR-017 part 2B, `docs/design/FR-017-part2B.md`). Since 2B-1a a command that
  acts is refused under a worker by its process ancestry, whatever its variables say. Since 2B-1a2 a note typed into
  the notes file, or a tick in the handoff file, waits for the owner's Confirm on the dashboard. Since 2B-1a3 nextlevel's
  own files and the owner's global git settings are looked at after each attempt and at the hub's start: a change
  holds dispatch until the owner's Seen. Since 2B-1b1 the requests the hub acts on (a queued job, a phone message, a
  wake-up, a press of Run a round now) are signed with a key kept outside the project: one a worker wrote by hand is set
  aside, with a card on Home. Since 2B-1b2 the two stores only the hub writes (`rounds.json`, `closed.json`) are signed
  with a number that rises: one written by hand, an older copy put back or a deleted one is set aside and the hub's last
  good one put back; a Go back and forward again keeps what the older version wrote there (the owner's update leaves a
  signed note of it). Since 2B-1b3 the cards (`notes.json`, `handoff.json`) are signed by every writer, and a command
  never builds on one written by hand. Since 2B-1b4 `settings.json` (autopilot's switch, the holds, what you marked
  seen) is signed the same way, and with the project's key gone no autopilot round starts (2B-1b5). Since 2B-1b6 each job's
  `status.json` is signed too: a task marked done by hand is set aside; since 2B-1b7 its `job.json` (what it runs) as
  well, and a job's folder deleted whole is put back; since 2B-1b8 its `run.json` (the worker's processes, which the
  hub stops by) too; since 2B-1b9 a request to stop the hub or the dashboard, or to show the dashboard's page again,
  is signed and names the process it is for. Since 2B-1b10 `versions.json` and `channels.json` (which nextlevel
  each project runs) are signed with a key for the PC: no command builds on one written by hand, the launcher warns,
  and the doctor's `pc.key` or the installer takes it as it is after showing it; the hub looks at them at each tick,
  and a change nextlevel didn't sign is a Home card with Seen, with tasks held when it is this project's own line.
  Since 2B-1b12 the asks for a tester's run and for a scan are signed too (one written by hand is set aside, nothing
  runs), and the note that an older nextlevel ran here is only for a hub that started after it.
  Next: the launcher refusing, one release later.
- **The agents as another Windows user** (FR-017 part 2B: a separate account, a container or WSL). Every agent runs as
  your own user today, so an engine without its own permission checks can read and write anything you can
  (`docs/KNOWN_ISSUES.md`, "What an agent running as the owner can still do"). This turns what stays open into walls.

- **Codex's reads behind a wall too** (FR-023). On Windows its sandbox stops writes and the network, not reads, so the
  orchestrator and Codex workers can read your other files (a `.env`, Codex's own sign-in). Next: deny the folders a
  role has no business reading with Codex's permission profiles, then another user or a container (above).

## The team
- **A stuck task gets help** (the stuck ladder): when attempts keep failing, the hub says so and offers the next step
  instead of only counting attempts (FR-020 records how each attempt ended).
- **Gemini 4 Argon in more roles**: the orchestrator and the advisor can run on Antigravity behind the lock test; a
  review-only security role is next, or stays off Antigravity.
- **The advisor's own reviews** (`docs/design/advisor.md`, part 2): at a milestone's midpoint and end and when progress
  stalls, a read-only review reported to you, never to the orchestrator, within a daily cap, is built. Reviews start
  off; Team turns them on and edits their daily limit without resetting usage. The advisor itself (Advise and Quick,
  its memory, drafts only your click sends, Explain on cards) is done.

## The security engineer
Scans of the project's code in OpenAI's Codex Security scanner (`docs/design/security-engineer.md`). Part 1a-1, the
role, its checks and `nextlevel security scan|status|stop|login`, is done; part 1a-2, on the dashboard (Home's Security
card and buttons, the Security page, the policy's cards: a text only your Approve makes count), is done; part 1b-1 (the
Daybreak model watch, Daybreak pinned off for every other Codex run, the approved policy into the repository as
SECURITY.md) is built.
- **1b-2:** a Claude Code version, after evidence of what keeps its reads in a scan's checkout on Windows.
- **2:** findings in autopilot rounds, a merge gate and the fix loop, dismissing a finding.
- **3:** supply chain, automatic scans, phone alerts.

## The tester
Acceptance runs of plans in `docs/acceptance/` against a running copy of the app, as test accounts you name
(`docs/design/tester.md`, `docs/acceptance.md`). Part 1, plans and HTTP runs from PowerShell with the sign-ins sealed on
this PC, is done; part 2, the browser (Playwright installed by you at a pinned version, a fresh context per persona,
screenshots with masks), is done; part 3, closing the loop (cards with plans verified or closed on a pass, a fix draft
for a failure, runs after a task's merge and after a deploy, Home's Acceptance card), is done; part 4 (schedules,
turning it on from the Team page, the sign-ins form there, a fix that changes its own plan said) is built.
- **Later:** a fix task dispatched by itself (`autoFix`), and an engine that only explains a failure.

## GitHub checks on your PC
- **The self-hosted runner, part B**: for a personal account's private repository, run its checks on a runner on this
  PC, as an account of its own that reaches nothing of yours (`docs/design/self-hosted-runner.md`). Part A, which says
  where the checks run and whether this would help, is done. Never for a public repository.

## Contributing to nextlevel itself
- **CI that holds by construction**: a guard workflow on `pull_request_target`, and CI checks for skipped or deleted
  tests, weakened assertions and a dropping test count, so the rules in `CLAUDE.md` don't depend on everyone following
  them.
