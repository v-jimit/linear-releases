// The plugin's worker: it owns the Linear API key, the mirror of Linear's releases and the
// outbox of Orca edits. Because the plugin has a status bar item, Orca keeps this worker running
// while the plugin is enabled, so it can pull from Linear on a timer.
//
// Linear -> Orca: a pull every `pollSeconds` asks for releases updated since the last one seen,
// and a full pull every 15 minutes (or on Refresh) catches deletions.
// Orca -> Linear: every edit goes into the outbox, shows at once, and is sent after a three-way
// check against Linear's current copy (src/sync.ts). Network failures keep the edit and retry.
import type { OrcaWorkerApi } from 'orca/worker'
import { createClient, LinearError, type LinearClient, type Transport } from './linear'
import {
  applyPull,
  check,
  diff,
  emptyMirror,
  enqueue,
  retryDelayMs,
  shipChanges,
  view,
  type Mirror
} from './sync'
import { formatMapping, matchWork, parseMapping, projectFor, renderPrompt, type Link } from './work'

const KEY_SECRET = 'linearApiKey'
const MIRROR = 'mirror'
const OUTBOX = 'outbox'
const CONFLICTS = 'conflicts'
const VIEWER = 'viewer'
const LINKS = 'links'
const FULL_SYNC_MS = 15 * 60_000
const STATUS_ID = 'releases'

let transport: Transport = (url, init) => fetch(url, init)
/** Tests swap in a fake Linear. */
export function setTransport(next: Transport): void {
  transport = next
}

export default function activate(orca: OrcaWorkerApi): void {
  let timer: ReturnType<typeof setTimeout> | null = null
  let syncing: Promise<void> | null = null
  let lastError: string | null = null
  let stopped = false

  // ---- state in storage (a worker restart drops memory) ----

  const loadMirror = async (): Promise<Mirror> =>
    ((await orca.storage.get(MIRROR)) as unknown as Mirror | null) ?? emptyMirror()
  const loadOutbox = async (): Promise<OutboxOp[]> =>
    ((await orca.storage.get(OUTBOX)) as unknown as OutboxOp[] | null) ?? []
  const loadConflicts = async (): Promise<Conflict[]> =>
    ((await orca.storage.get(CONFLICTS)) as unknown as Conflict[] | null) ?? []
  const save = (key: string, value: unknown) => orca.storage.set(key, value as never)

  async function client(): Promise<LinearClient | null> {
    const key = await orca.secrets.get(KEY_SECRET)
    return key ? createClient(key, transport) : null
  }

  async function settings() {
    const all = (await orca.settings.get().catch(() => ({}))) as Record<string, unknown>
    const poll = Number(all.pollSeconds ?? 60)
    const pipelines = String(all.pipelines ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
    return {
      pollSeconds: Math.max(30, Number.isFinite(poll) ? poll : 60),
      pipelines,
      mapping: parseMapping(String(all.teamProjects ?? '')),
      agent: String(all.agent ?? 'claude').trim() || 'claude',
      prompt: String(all.startPrompt ?? '')
    }
  }

  // ---- working issues with Orca agents ----

  const loadLinks = async (): Promise<Record<string, Link>> =>
    ((await orca.storage.get(LINKS)) as unknown as Record<string, Link> | null) ?? {}

  async function gitProjects(): Promise<OrcaProject[]> {
    const { projects } = await orca.host.call('project.list')
    return projects.filter((p) => p.kind === 'git' && !p.hidden).map((p) => ({ id: p.id, name: p.name, hostId: p.hostId }))
  }

  async function workFor(issues: { id: string; branchName: string }[]): Promise<Record<string, IssueWork>> {
    const [links, list] = await Promise.all([loadLinks(), orca.host.call('workspace.list', { includeStatus: true })])
    return matchWork(issues, links, list.workspaces)
  }

  async function start(input: { issueId: string; projectId?: string; remember?: boolean }): Promise<StartResult> {
    const linear = await requireClient()
    const issue = await linear.issue(input.issueId)
    if (!issue) return { ok: false, code: 'error', message: 'That issue is no longer in Linear.' }
    const config = await settings()
    const projects = await gitProjects()
    const project = input.projectId
      ? projects.find((p) => p.id === input.projectId) ?? null
      : projectFor(issue.teamKey, config.mapping, projects)
    if (!project) return { ok: false, code: 'needs_project', teamKey: issue.teamKey, projects }

    if (input.remember) {
      await orca.settings.set('teamProjects', formatMapping({ ...config.mapping, [issue.teamKey]: project.name }))
    }

    // Already started? Reuse it rather than make a second worktree.
    const existing = (await workFor([{ id: issue.id, branchName: issue.branchName }]))[issue.id]
    if (existing && !existing.gone) return { ok: true, work: existing }

    const created = await orca.host.call('workspace.create', {
      projectId: project.id,
      ...(project.hostId ? { hostId: project.hostId } : {}),
      name: issue.branchName,
      agent: config.agent,
      prompt: renderPrompt(config.prompt, issue)
    })
    const links = await loadLinks()
    links[issue.id] = {
      issueId: issue.id,
      workspaceId: created.workspaceId,
      projectName: project.name,
      branch: issue.branchName,
      startedAt: Date.now()
    }
    await save(LINKS, links)
    orca.log(`started ${config.agent} on ${issue.identifier} in ${project.name}`)
    const work = (await workFor([{ id: issue.id, branchName: issue.branchName }]))[issue.id]
    return {
      ok: true,
      work: work ?? {
        issueId: issue.id,
        workspaceId: created.workspaceId,
        workspaceName: issue.branchName,
        projectName: project.name,
        branch: issue.branchName,
        state: 'working'
      }
    }
  }

  async function snapshot(): Promise<Snapshot> {
    const [mirror, outbox, conflicts, viewer, key] = await Promise.all([
      loadMirror(),
      loadOutbox(),
      loadConflicts(),
      orca.storage.get(VIEWER),
      orca.secrets.get(KEY_SECRET)
    ])
    const { pipelines: only } = await settings()
    const keep = (name: string) => !only.length || only.includes(name.toLowerCase())
    return {
      connected: Boolean(key),
      viewer: (viewer as Snapshot['viewer']) ?? null,
      releases: view(mirror, outbox).filter((r) => keep(r.pipelineName)),
      pipelines: mirror.pipelines.filter((p) => keep(p.name)),
      lastSyncAt: mirror.lastSyncAt,
      lastError,
      syncing: syncing !== null,
      outbox,
      conflicts
    }
  }

  async function publish(): Promise<Snapshot> {
    const snap = await snapshot()
    orca.panels.post('snapshot.changed', snap)
    void updateStatusBar(snap)
    return snap
  }

  async function updateStatusBar(snap: Snapshot): Promise<void> {
    const active = snap.releases.filter((r) => r.stageType === 'started').length
    const trouble = snap.conflicts.length || snap.lastError
    const text = !snap.connected
      ? 'Releases: connect'
      : trouble
        ? `Releases: ${snap.conflicts.length ? `${snap.conflicts.length} conflict` : 'sync error'}`
        : `Releases: ${active} in progress${snap.outbox.length ? ` · ${snap.outbox.length} to send` : ''}`
    const tooltip = snap.lastError
      ? `Linear Releases: ${snap.lastError}`
      : snap.lastSyncAt
        ? `Linear Releases, synced ${new Date(snap.lastSyncAt).toLocaleTimeString()}. Press to sync now.`
        : 'Linear Releases. Press to sync now.'
    await orca.host
      .call('statusBar.update', {
        id: STATUS_ID,
        text,
        tooltip,
        tone: trouble ? 'warning' : snap.outbox.length ? 'accent' : 'neutral'
      })
      .catch(() => undefined) // Not on every client (browser clients have no status bar).
  }

  // ---- Orca -> Linear ----

  /** Sends every op that is due (all of them when `force`, as on a manual sync). */
  async function flush(linear: LinearClient, force: boolean): Promise<void> {
    const now = Date.now()
    let outbox = await loadOutbox()
    let mirror = await loadMirror()
    const conflicts = await loadConflicts()
    for (const op of [...outbox]) {
      if (!force && op.nextAttemptAt && op.nextAttemptAt > now) continue
      try {
        const theirs = await linear.release(op.releaseId)
        const result = check(op, theirs)
        if (result.kind === 'send') {
          const saved = await linear.updateRelease(op.releaseId, result.changes)
          mirror = { ...mirror, remote: { ...mirror.remote, [saved.id]: saved } }
          orca.log(`sent ${Object.keys(result.changes).join(', ')} for ${saved.name}`)
        } else if (result.kind === 'conflict' && theirs) {
          conflicts.push({
            id: op.opId,
            releaseId: op.releaseId,
            releaseName: theirs.name,
            field: result.field,
            mine: result.mine,
            theirs: result.theirs,
            at: now
          })
          mirror = { ...mirror, remote: { ...mirror.remote, [theirs.id]: theirs } }
          void orca.host
            .call('notifications.show', {
              title: 'Linear release changed in Linear',
              body: `${theirs.name}: ${result.field} was changed in Linear, so Orca did not send your edit.`
            })
            .catch(() => undefined)
        } else if (result.kind === 'gone') {
          const { [op.releaseId]: _gone, ...rest } = mirror.remote
          mirror = { ...mirror, remote: rest }
        } else if (theirs) {
          mirror = { ...mirror, remote: { ...mirror.remote, [theirs.id]: theirs } }
        }
        outbox = outbox.filter((o) => o.opId !== op.opId)
      } catch (error) {
        const e = error as LinearError
        if (e instanceof LinearError && e.retryable) {
          outbox = outbox.map((o) =>
            o.opId === op.opId
              ? { ...o, attempts: o.attempts + 1, lastError: e.message, nextAttemptAt: now + retryDelayMs(o.attempts + 1) }
              : o
          )
          lastError = e.message
          if (e.kind === 'network' || e.kind === 'ratelimit') break // Linear is down: stop for now.
        } else if (e instanceof LinearError && e.kind === 'auth') {
          lastError = e.message
          break // Keep the edits; they go once the key works again.
        } else {
          // Linear refused this edit (bad value, no permission): drop it and say why.
          outbox = outbox.filter((o) => o.opId !== op.opId)
          lastError = `Linear refused an edit: ${(e as Error).message}`
          orca.log(lastError)
        }
      }
    }
    await Promise.all([save(OUTBOX, outbox), save(MIRROR, mirror), save(CONFLICTS, conflicts)])
  }

  // ---- Linear -> Orca ----

  async function pull(linear: LinearClient, full: boolean): Promise<void> {
    let mirror = await loadMirror()
    const now = Date.now()
    const doFull = full || !mirror.lastFullSyncAt || now - mirror.lastFullSyncAt > FULL_SYNC_MS
    if (doFull || !mirror.pipelines.length) mirror = { ...mirror, pipelines: await linear.pipelines() }
    const releases = await linear.releases(doFull ? null : mirror.cursor)
    mirror = applyPull(mirror, releases, doFull, now)
    await save(MIRROR, mirror)
  }

  /** One round: send pending edits first (so a pull never hides them), then pull. `full` is a
   *  manual sync: it also retries edits still waiting out their backoff. */
  function sync(full = false, force = full): Promise<void> {
    // One round at a time; a caller that arrives mid-round waits, then runs its own round so
    // its edit is sent and it sees the result.
    if (syncing) return syncing.then(() => sync(full, force))
    syncing = (async () => {
      const linear = await client()
      if (!linear) return
      lastError = null
      try {
        await flush(linear, force)
        await pull(linear, full)
      } catch (error) {
        lastError = (error as Error).message
        orca.log(`sync failed: ${lastError}`)
      }
    })().finally(() => {
      syncing = null
    })
    return syncing.then(() => void publish())
  }

  async function schedule(): Promise<void> {
    if (stopped) return
    const { pollSeconds } = await settings()
    if (stopped) return // Stopped while reading settings.
    if (timer) clearTimeout(timer)
    timer = setTimeout(async () => {
      await sync().catch(() => undefined)
      void schedule()
    }, pollSeconds * 1000)
    // Orca's connection keeps the worker alive; the timer alone never should (tests exit cleanly).
    ;(timer as { unref?: () => void }).unref?.()
  }

  async function edit(id: string, changes: Partial<EditableFields>): Promise<WriteResult> {
    const snap = await snapshot()
    const shown = snap.releases.find((r) => r.id === id)
    if (!shown) return { ok: false, code: 'error', message: 'That release is no longer in Linear.', snapshot: snap }
    const real = diff(shown, changes)
    if (!Object.keys(real).length) return { ok: true, snapshot: snap }
    const opId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const conflictsBefore = snap.conflicts.filter((c) => c.releaseId === id).length
    await save(OUTBOX, enqueue(snap.outbox, shown, real, opId, Date.now()))
    await publish() // Show it at once.
    await sync(false, true)
    const after = await snapshot()
    if (after.conflicts.filter((c) => c.releaseId === id).length > conflictsBefore) {
      return { ok: false, code: 'conflict', message: 'Linear changed this release after Orca read it. Linear’s value stands.', snapshot: after }
    }
    if (after.outbox.some((o) => o.releaseId === id)) {
      return { ok: false, code: 'queued', message: `Saved in Orca; it goes to Linear when Linear answers (${after.lastError ?? 'retrying'}).`, snapshot: after }
    }
    if (after.lastError?.startsWith('Linear refused')) {
      return { ok: false, code: 'error', message: after.lastError, snapshot: after }
    }
    return { ok: true, snapshot: after }
  }

  async function requireClient(): Promise<LinearClient> {
    const linear = await client()
    if (!linear) throw Object.assign(new Error('Connect Linear first.'), { code: 'not_connected' })
    return linear
  }

  // ---- panel requests ----

  orca.panels.handle('sync.snapshot', () => snapshot())

  orca.panels.handle('sync.now', async (input) => {
    await sync(input?.full ?? true)
    return snapshot()
  })

  orca.panels.handle('auth.connect', async ({ apiKey }) => {
    const key = apiKey.trim()
    const viewer = await createClient(key, transport).viewer() // Throws when the key is bad.
    await orca.secrets.set(KEY_SECRET, key)
    await save(VIEWER, viewer)
    await save(MIRROR, emptyMirror())
    await sync(true)
    return publish()
  })

  orca.panels.handle('auth.disconnect', async () => {
    await orca.secrets.delete(KEY_SECRET)
    await Promise.all([orca.storage.delete(VIEWER), orca.storage.delete(MIRROR)])
    lastError = null
    return publish()
  })

  orca.panels.handle('release.detail', async ({ id }) => (await requireClient()).detail(id))

  orca.panels.handle('release.update', ({ id, changes }) => edit(id, changes))

  orca.panels.handle('release.ship', async ({ id }): Promise<WriteResult> => {
    const snap = await snapshot()
    const release = snap.releases.find((r) => r.id === id)
    const changes = release && shipChanges(release, snap.pipelines, new Date())
    if (!release || !changes) {
      return { ok: false, code: 'error', message: 'This pipeline has no completed stage to ship to.', snapshot: snap }
    }
    return edit(id, changes)
  })

  orca.panels.handle('release.addIssue', async ({ id, identifier }) => {
    const linear = await requireClient()
    await linear.addIssue(id, identifier.trim().toUpperCase())
    void sync()
    return linear.detail(id)
  })

  orca.panels.handle('release.removeIssue', async ({ id, issueId }) => {
    const linear = await requireClient()
    await linear.removeIssue(id, issueId)
    void sync()
    return linear.detail(id)
  })

  orca.panels.handle('conflict.dismiss', async ({ id }) => {
    await save(CONFLICTS, (await loadConflicts()).filter((c) => c.id !== id))
    return publish()
  })

  orca.panels.handle('work.state', ({ issues }) => workFor(issues))
  orca.panels.handle('work.start', (input) => start(input))
  orca.panels.handle('work.open', async ({ workspaceId }) => {
    await orca.host.call('workspace.open', { workspaceId })
    return { opened: true }
  })

  const workChanged = () => orca.panels.post('work.changed', { at: Date.now() })
  orca.events.on('agent.status.changed', workChanged)
  orca.events.on('workspace.created', workChanged)
  orca.events.on('workspace.removed', async ({ workspaceId, workspaceListId }) => {
    const links = await loadLinks()
    let changed = false
    for (const [issueId, link] of Object.entries(links)) {
      if (link.workspaceId === workspaceId || link.workspaceId === workspaceListId) {
        delete links[issueId]
        changed = true
      }
    }
    if (changed) await save(LINKS, links)
    workChanged()
  })

  orca.commands.register('linear-releases.sync', async () => {
    await sync(true)
    const snap = await snapshot()
    return snap.lastError ? `Linear Releases: ${snap.lastError}` : `Linear Releases synced: ${snap.releases.length} releases.`
  })

  orca.settings.onDidChange(() => {
    if (timer) clearTimeout(timer)
    void publish().then(() => schedule())
  })

  // First pull on start, then on the timer.
  void sync().then(() => schedule())

  stopTimer = () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}

let stopTimer: (() => void) | null = null

export function deactivate(): void {
  stopTimer?.()
}
