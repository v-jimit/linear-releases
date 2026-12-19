# Linear Releases for Orca

Work Linear Releases from Orca's sidebar: see every release pipeline, move a release between
stages, set dates and descriptions, add or remove issues, and ship. Changes go both ways:
Linear changes show up in Orca, and Orca edits are written back to Linear.

## What it does

- **Panel** (right sidebar, rocket icon): releases grouped by stage (In progress, Planned,
  Shipped, Canceled), with a pipeline filter. Open a release to edit its stage, target date and
  description, see how many of its issues are done, add an issue by key (`ENG-123`), remove one,
  open its release notes, or ship it.
- **Ship**: asks you to confirm and says how many issues are not done yet. It then moves the
  release to its pipeline's completed stage and sets the ship date. On a production pipeline,
  Linear may then publish the release notes.
- **Status bar**: `Releases: N in progress`. It turns amber on a conflict or sync error. Press it
  to sync now. Also in the command palette: *Linear Releases: Sync now*.
- **Settings** (Settings → Plugins → Linear Releases): how often to check Linear (default 60 s),
  and which pipelines to show.

## How two-way sync works

| Direction | When | How |
| --- | --- | --- |
| Linear → Orca | every `pollSeconds`, and on Refresh | Fetches releases updated since the newest one already seen. A full fetch every 15 minutes, or on Refresh, picks up deletions. |
| Orca → Linear | as soon as you edit | The edit goes into an outbox and shows at once, marked "sending". Orca then reads Linear's current copy and sends the edit. |

**Conflicts.** Each edit remembers the value it replaced. Just before sending, Orca compares three
values for every field: what it last saw, what you want, and what Linear has now. If someone
changed the same field in Linear after Orca read it, Orca does not send the edit. Linear's value
stays, and the panel shows both values with *Use mine* and *Keep Linear's*. Edits to different
fields of the same release don't conflict.

**Offline.** If Linear can't be reached or rate-limits the plugin, your edit stays in the outbox
and retries with backoff (30 s up to 30 min). Refresh retries at once. If Linear rejects an edit
outright (for example, no permission), Orca drops it and shows why.

The worker keeps running while the plugin is enabled, because the plugin has a status bar item.
That is what lets it poll Linear. Linear webhooks can't reach a local worker, so polling is the
Linear → Orca path.

## Setup

1. Create a personal API key in Linear: Settings → Account → Security & access.
2. Open the panel and paste the key. It is stored in the plugin's encrypted secrets (OS keychain)
   and never written to storage or logs.

## Develop

```sh
orca plugin dev watch . --check --shot .orca/shots --json   # needs your approval once
orca plugin test . --json                                    # 23 tests: sync rules, worker vs fake Linear, panel
orca plugin check . --json                                   # renders each scenario in src/panel.check.ts
npx -p typescript@5 tsc -p .                                 # type-check (Orca strips types without checking)
```

Files: `src/linear.ts` (GraphQL client), `src/sync.ts` (pure merge and outbox rules),
`src/worker.ts` (polling, outbox, panel requests), `src/panel.tsx` (UI), `src/protocol.ts`
(panel ↔ worker contract), `src/test/fake-linear.ts` (in-memory Linear for tests).

## Limits (v0.1)

- Edits stage, start and target dates, description, and ship. It does not rename releases or
  edit release-note text; use *Open in Linear* for those.
- Shows the first 250 issues in a release.
- Issue membership changes (add or remove) go straight to Linear, without the outbox.
