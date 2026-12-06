# nextlevel releases

The installed tool updates only to a release: an annotated tag `vX.Y.Z` on main, made once the manual checks of that
commit passed (CLAUDE.md, "Releases"; `docs/design/safe-updates.md`). The tag's message is what the tool reads and Home
shows; this file is the same notes, for people, newest first, each added by a pull request after its tag.

The first public release is `v0.2.0`.

## v0.3.0

Tagged on 6 December 2026 on commit `e618cf448b1285ede9a52769555df0744f6dd65c` (the merge of #39). Tag object
`5b57cceb122cfdd6ff4a9d994e43117a50ea4943`.

Fixes:
- Safety: a nextlevel command that acts (dispatch, merge, push, close and the like) is refused when it runs under a worker, a verify command, a check, a git job or a push, whatever that process puts in its environment. (#20)
- Safety: what the hub acts on is signed with a key kept outside the project: queued tasks, phone messages, a press of Run a round now, a wake-up, and requests to stop the hub, to run the tester or to scan. One written by hand is set aside and never acted on, with a card on Home. (#24, #34, #38)
- Safety: the hub's own records are signed the same way: autopilot's record, closed tasks, your notes and handoff cards, the settings, and each job's files. One changed by hand is set aside and the hub's last good copy is put back, with a card on Home. With the key gone, no autopilot round starts. (#25, #26, #27, #29, #30, #31, #32, #33, #37)
- Safety: the files that say which nextlevel each project runs are signed with a key for this PC. A change nextlevel didn't make is a card on Home, and new tasks wait when it moves this project. (#35, #36, #39)
- Safety: after each task attempt the hub looks at nextlevel's own files, its command and your global git settings. A change holds new tasks until you press Seen on Home. (#23, #39)
- Safety: a note typed into the notes file, or a tick in the handoff file, waits for your Confirm on the dashboard before the team acts on it. (#22)
- Safety: AGENTS.override.md and SECURITY.md are protected files, like AGENTS.md. (#7)
- Safety: a change you make on the Team page or with a doctor fix no longer approves a change the orchestrator made to the same file. (#15)

New:
- Usage: every run's tokens are kept for good. Home's Usage card shows any range by role, engine, model, worker or task with a chart per day, and nextlevel usage prints it. (#2, #5)
- The advisor in the Ask panel: Advise, Quick, and Explain on a card, with drafts you send with one click and a memory only you change. It can review the build by itself within a daily limit you set (off until you turn it on). (#4, #16)
- Handoff cards you can work through: one line per card, one open at a time, each with its own address. Done can be undone for 10 seconds, a card says who closed it, and you can reopen one. (#6)
- The security engineer: scans of your code in OpenAI's Codex Security scanner in Docker, a Security page, a policy you approve on a card, and a daily look at which models Daybreak covers. Off until you turn it on. (#8, #11, #13, #21)
- The tester: acceptance plans run against your app over HTTP and in a browser, with test sign-ins sealed on this PC. A card closes on proof, a failure drafts a fix, and runs can follow merges, deploys and a schedule. Off until you add it. (#9, #10, #12, #14)

After install:
- Tasks and phone messages that were waiting when you update were written before signing, so they are set aside: Home lists them and the phone gets one message right after the update. That is expected. Dispatch again what you want.
- From now on a note you type into docs/OWNER_NOTES.md, or a tick in docs/HANDOFF.md, waits on the Notes page for your Confirm.
- If a project has a SECURITY.md or an AGENTS.override.md, a change to one now waits for your Approve on the dashboard.
- ORCHESTRATOR.md is refreshed with the update. A project that edited its own keeps it, and the doctor's project.role-docs row says so.
- For browser steps in the tester: nextlevel tester browser install, in PowerShell, in the project's folder.

## v0.2.0

The first public release, tagged on 25 October 2026 on commit `56ed3234792da2fa0242d0f77754c032a83a8afb` (the merge of
#1). Tag object `01fef89cd906833310da0e508c52dd64f779a6a8`.

Fixes:
- Safety: the dashboard's link no longer carries its key. It carries a one-time code, good once and for a minute, so your address bar, browser history and logs never hold a key that could approve a held change or a push.
- The doctor's Held changes row names a held push and its commit, instead of an empty "a change on disk". (#1)
- nextlevel fix works only on an issue in the repository nextlevel was installed from.

New:
- nextlevel is open source (Apache-2.0), published at github.com/DYevseyev/nextlevelorc.
- An install can move to another repository: run the new one's install command after $env:NEXTLEVEL_MOVE_FROM = "owner/name". Its versions, pinned projects and settings stay, and field reports keep going where they went.
- The Team page's GitHub checks card says where a project's checks run and how many minutes they used in the last 30 days, and a guard card for a workflow says where its jobs run.

After install:
- A dashboard tab that was open before the update stops working: open the dashboard again (START.cmd -> d).
