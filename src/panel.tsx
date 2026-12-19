// The Linear Releases sidebar panel. It holds no Linear state of its own: the worker owns the
// mirror and posts `snapshot.changed` after every pull and edit, so every open panel stays in step.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Checkbox,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  KeyValue,
  Link,
  List,
  ListItem,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  update,
  Skeleton,
  Stack,
  Text,
  Textarea,
  Toolbar,
  type PanelContext
} from 'orca'
import { readiness } from './work'

const snap = atom<Snapshot | null>(null)
const selectedId = atom('selected', '', { persist: 'plugin' })
const pipelineFilter = atom('pipeline', 'all', { persist: 'plugin' })
const detail = atom<ReleaseDetail | null>(null)
const detailError = atom<string | null>(null)
const message = atom<{ tone: 'success' | 'warning' | 'danger'; text: string } | null>(null)
const keyDraft = atom('')
const targetDraft = atom<string | null>(null)
const descriptionDraft = atom<string | null>(null)
const issueDraft = atom('')
const confirmShip = atom(false)
const busy = atom(false)
/** Agent work per issue id, from the worker. */
const work = atom<Record<string, IssueWork>>({})
/** An issue whose team has no project yet: the picker shows for it. */
const picking = atom<{ issueId: string; teamKey: string; projects: OrcaProject[] } | null>(null)
const pickedProject = atom('')
const rememberPick = atom(true)
const starting = atom<string | null>(null)

const STAGE_TONE: Record<StageType, 'accent' | 'neutral' | 'success' | 'danger'> = {
  started: 'accent',
  planned: 'neutral',
  completed: 'success',
  canceled: 'danger'
}
const GROUPS: { type: StageType; title: string; open: boolean }[] = [
  { type: 'started', title: 'In progress', open: true },
  { type: 'planned', title: 'Planned', open: true },
  { type: 'completed', title: 'Shipped', open: false },
  { type: 'canceled', title: 'Canceled', open: false }
]
const DATE = /^\d{4}-\d{2}-\d{2}$/

async function run<T>(work: () => Promise<T>): Promise<T | undefined> {
  set(busy, true)
  set(message, null)
  try {
    return await work()
  } catch (error) {
    set(message, { tone: 'danger', text: (error as Error).message })
    return undefined
  } finally {
    set(busy, false)
  }
}

function showResult(result: WriteResult | undefined, done: string): void {
  if (!result) return
  set(snap, result.snapshot)
  if (result.ok) set(message, { tone: 'success', text: done })
  else set(message, { tone: result.code === 'queued' ? 'warning' : 'danger', text: result.message })
}

async function loadDetail(id: string): Promise<void> {
  set(detailError, null)
  try {
    const answer = await plugin.request('release.detail', { id })
    if (read(selectedId) === id) {
      set(detail, answer)
      void loadWork()
    }
  } catch (error) {
    set(detailError, (error as Error).message)
  }
}

function open(id: string): void {
  set(selectedId, id)
  set(detail, null)
  set(targetDraft, null)
  set(descriptionDraft, null)
  set(confirmShip, false)
  set(message, null)
  void loadDetail(id)
}

async function loadWork(): Promise<void> {
  const d = read(detail)
  if (!d) return
  try {
    set(work, await plugin.request('work.state', { issues: d.issues.map((i) => ({ id: i.id, branchName: i.branchName })) }))
  } catch {
    // Workspace status is a bonus: the release still works without it.
  }
}

async function startIssue(issueId: string, projectId?: string, remember?: boolean): Promise<void> {
  set(starting, issueId)
  set(message, null)
  try {
    // Orca's requests are JSON: leave keys out rather than send undefined.
    const input = { issueId, ...(projectId ? { projectId } : {}), ...(remember !== undefined ? { remember } : {}) }
    const result = await plugin.request('work.start', input, { timeoutMs: 120_000 })
    if (result.ok) {
      set(picking, null)
      update(work, (w) => ({ ...w, [issueId]: result.work }))
      set(message, { tone: 'success', text: `Started in ${result.work.projectName ?? 'Orca'}: ${result.work.workspaceName}` })
    } else if (result.code === 'needs_project') {
      set(pickedProject, result.projects[0]?.id ?? '')
      set(picking, { issueId, teamKey: result.teamKey, projects: result.projects })
    } else {
      set(message, { tone: 'danger', text: result.message })
    }
  } catch (error) {
    set(message, { tone: 'danger', text: (error as Error).message })
  } finally {
    set(starting, null)
  }
}

const openWorkspace = (workspaceId: string) =>
  run(() => plugin.request('work.open', { workspaceId }))

function back(): void {
  set(selectedId, '')
  set(detail, null)
  set(work, {})
  set(picking, null)
  set(message, null)
}

const saveRelease = (id: string, changes: Partial<EditableFields>, done: string) =>
  run(() => plugin.request('release.update', { id, changes }, { timeoutMs: 60_000 })).then((r) => showResult(r, done))

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('snapshot.changed', (next) => set(snap, next)))
  ctx.subscriptions.push(plugin.on('work.changed', () => void loadWork()))
  void plugin.request('sync.snapshot').then((answer) => {
    set(snap, answer)
    const id = read(selectedId)
    if (id && answer.releases.some((r) => r.id === id)) void loadDetail(id)
    else if (id) set(selectedId, '')
  })
}

export default function Panel() {
  const s = read(snap)
  if (!s) return <Skeleton lines={4} label="Loading releases" />
  if (!s.connected) return <Connect />
  const id = read(selectedId)
  const release = id ? s.releases.find((r) => r.id === id) : undefined
  return (
    <Stack gap="md">
      <Header snapshot={s} />
      <Notices snapshot={s} />
      {release ? <Detail release={release} snapshot={s} /> : <ReleaseList snapshot={s} />}
    </Stack>
  )
}

function Connect() {
  const m = read(message)
  return (
    <Stack gap="md">
      <Heading>Linear Releases</Heading>
      <Card
        title="Connect Linear"
        description="Paste a Linear personal API key. Orca keeps it in your OS keychain and uses it only to read and update releases."
      >
        <Stack gap="sm">
          <Input
            label="Linear API key"
            type="password"
            placeholder="lin_api_…"
            value={read(keyDraft)}
            onChange={(v) => set(keyDraft, v)}
            onSubmit={connect}
          />
          <Row gap="sm" justify="between">
            <Link href="https://linear.app/settings/account/security">Create a key in Linear</Link>
            <Button disabled={read(busy) || !read(keyDraft).trim()} onPress={connect}>
              Connect
            </Button>
          </Row>
        </Stack>
      </Card>
      {m ? <Callout tone={m.tone}>{m.text}</Callout> : null}
    </Stack>
  )
}

async function connect(): Promise<void> {
  const apiKey = read(keyDraft).trim()
  if (!apiKey) return
  const answer = await run(() => plugin.request('auth.connect', { apiKey }, { timeoutMs: 120_000 }))
  if (answer) {
    set(keyDraft, '')
    set(snap, answer)
  }
}

function Header({ snapshot }: { snapshot: Snapshot }) {
  return (
    <Stack gap="xs">
      <Row justify="between">
        <Heading>Releases</Heading>
        <Row gap="xs">
          <IconButton
            icon="refresh"
            label="Sync with Linear"
            disabled={snapshot.syncing || read(busy)}
            onPress={() => run(() => plugin.request('sync.now', { full: true }, { timeoutMs: 120_000 })).then((a) => a && set(snap, a))}
          />
          <IconButton
            icon="close"
            label="Disconnect Linear"
            tooltip="Disconnect Linear and forget the key"
            variant="ghost"
            onPress={() => run(() => plugin.request('auth.disconnect')).then((a) => a && set(snap, a))}
          />
        </Row>
      </Row>
      <Text muted size="xs">
        {snapshot.viewer ? `${snapshot.viewer.organization} · ` : ''}
        {snapshot.syncing ? 'Syncing…' : snapshot.lastSyncAt ? <>Synced <RelativeTime at={snapshot.lastSyncAt} /></> : 'Not synced yet'}
        {snapshot.outbox.length ? ` · ${snapshot.outbox.length} edit${snapshot.outbox.length === 1 ? '' : 's'} waiting for Linear` : ''}
      </Text>
    </Stack>
  )
}

function Notices({ snapshot }: { snapshot: Snapshot }) {
  const m = read(message)
  return (
    <Stack gap="sm">
      {snapshot.lastError ? <Callout tone="warning" title="Sync problem">{snapshot.lastError}</Callout> : null}
      {snapshot.conflicts.map((c) => (
        <Callout tone="warning" title={`Changed in Linear: ${c.releaseName}`} icon="warning">
          <Stack gap="xs">
            <Text size="sm">
              Someone changed {fieldLabel(c.field)} in Linear after Orca read it, so your edit was not sent.
              Linear has {show(c.field, c.theirs, snapshot)}; you set {show(c.field, c.mine, snapshot)}.
            </Text>
            <Row gap="xs">
              <Button size="sm" onPress={() => resolve(c, true)}>Use mine</Button>
              <Button size="sm" variant="outline" onPress={() => resolve(c, false)}>Keep Linear’s</Button>
            </Row>
          </Stack>
        </Callout>
      ))}
      {m ? <Callout tone={m.tone}>{m.text}</Callout> : null}
    </Stack>
  )
}

async function resolve(c: Conflict, mine: boolean): Promise<void> {
  const answer = await run(() => plugin.request('conflict.dismiss', { id: c.id }))
  if (answer) set(snap, answer)
  if (mine) await saveRelease(c.releaseId, { [c.field]: c.mine } as Partial<EditableFields>, 'Sent your value to Linear.')
}

function ReleaseList({ snapshot }: { snapshot: Snapshot }) {
  const filter = read(pipelineFilter)
  const releases = snapshot.releases.filter((r) => filter === 'all' || r.pipelineId === filter)
  if (!snapshot.releases.length) {
    return (
      <EmptyState
        icon="rocket"
        title={snapshot.lastSyncAt ? 'No releases' : 'Loading releases from Linear'}
        description={snapshot.lastSyncAt ? 'Linear has no releases in these pipelines.' : undefined}
      />
    )
  }
  return (
    <Stack gap="sm">
      <Toolbar label="Filter">
        <Select
          label="Pipeline"
          labelHidden
          value={filter}
          options={[{ value: 'all', label: 'All pipelines' }, ...snapshot.pipelines.map((p) => ({ value: p.id, label: p.name }))]}
          onChange={(v) => set(pipelineFilter, v)}
        />
      </Toolbar>
      {GROUPS.map((g) => {
        const rows = releases
          .filter((r) => r.stageType === g.type)
          .sort((a, b) => (a.targetDate ?? '9999').localeCompare(b.targetDate ?? '9999') || a.name.localeCompare(b.name))
        if (!rows.length) return null
        return (
          <Collapsible title={`${g.title} (${rows.length})`} defaultOpen={g.open}>
            <List label={g.title}>
              {rows.map((r) => (
                <ListItem
                  title={r.name}
                  description={describe(r)}
                  icon={r.pending ? 'upload' : 'rocket'}
                  onPress={() => open(r.id)}
                />
              ))}
            </List>
          </Collapsible>
        )
      })}
    </Stack>
  )
}

function describe(r: Release): string {
  const parts = [r.pipelineName]
  if (r.targetDate) parts.push(`target ${r.targetDate}`)
  parts.push(`${r.issueCount} issue${r.issueCount === 1 ? '' : 's'}`)
  if (r.pending) parts.push('sending to Linear')
  return parts.join(' · ')
}

function Detail({ release, snapshot }: { release: Release; snapshot: Snapshot }) {
  const pipeline = snapshot.pipelines.find((p) => p.id === release.pipelineId)
  const d = read(detail)
  const dErr = read(detailError)
  const target = read(targetDraft) ?? release.targetDate ?? ''
  const description = read(descriptionDraft) ?? release.description ?? ''
  const issues = d?.releaseId === release.id ? d.issues : null
  const w = read(work)
  const isBusy = read(busy)

  return (
    <Stack gap="md">
      <Row gap="xs">
        <Button variant="ghost" size="sm" icon="collapse" onPress={back}>All releases</Button>
      </Row>
      <Stack gap="xs">
        <Heading level={2}>{release.name}</Heading>
        <Row gap="xs" wrap>
          <Badge tone={STAGE_TONE[release.stageType]}>{release.stageName}</Badge>
          <Badge>{release.pipelineName}</Badge>
          {release.version ? <Badge>{release.version}</Badge> : null}
          {release.pending ? <Badge tone="warning">Sending to Linear</Badge> : null}
        </Row>
        <Text size="sm"><Link href={release.url}>Open in Linear</Link></Text>
      </Stack>

      <ShipCard release={release} pipeline={pipeline} issues={issues} />

      <Collapsible title={`Issues (${issues ? issues.length : release.issueCount})`} defaultOpen>
        <Stack gap="sm">
          {dErr ? <Callout tone="danger">{dErr}</Callout> : null}
          {!issues && !dErr ? <Skeleton lines={3} label="Loading issues" /> : null}
          <ProjectPicker />
          {issues && issues.length ? (
            <List label="Issues in this release">
              {sortIssues(issues, w).map((i) => <IssueRow issue={i} releaseId={release.id} work={w[i.id]} />)}
            </List>
          ) : null}
          {issues && !issues.length ? <Text muted size="sm">No issues in this release.</Text> : null}
          {d?.hasMoreIssues ? <Text muted size="xs">Showing the first 250. Open in Linear for the rest.</Text> : null}
          <Row gap="xs" align="end">
            <Input label="Add issue" placeholder="ENG-123" value={read(issueDraft)} onChange={(v) => set(issueDraft, v)} onSubmit={() => addIssue(release.id)} />
            <Button size="sm" variant="outline" disabled={isBusy || !read(issueDraft).trim()} onPress={() => addIssue(release.id)}>Add</Button>
          </Row>
        </Stack>
      </Collapsible>

      <Collapsible title="Details" defaultOpen={false}>
        <Stack gap="md">
          <KeyValue
            items={[
              { label: 'Start', value: release.startDate ?? '—' },
              { label: 'Target', value: release.targetDate ?? '—' },
              { label: 'Started', value: release.startedAt ? release.startedAt.slice(0, 10) : '—' },
              { label: 'Shipped', value: release.completedAt ? release.completedAt.slice(0, 10) : '—' }
            ]}
          />
          <Select
            label="Stage"
            value={release.stageId}
            disabled={isBusy || !pipeline}
            options={(pipeline?.stages ?? []).map((s) => ({ value: s.id, label: s.name }))}
            onChange={(stageId) => saveRelease(release.id, { stageId }, 'Stage saved to Linear.')}
          />
          <Row gap="xs" align="end">
            <Input
              label="Target date"
              placeholder="YYYY-MM-DD"
              value={target}
              invalid={target !== '' && !DATE.test(target)}
              onChange={(v) => set(targetDraft, v)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={isBusy || target === (release.targetDate ?? '') || (target !== '' && !DATE.test(target))}
              onPress={() => saveRelease(release.id, { targetDate: target || null }, 'Target date saved to Linear.').then(() => set(targetDraft, null))}
            >
              Save
            </Button>
          </Row>
          <Textarea label="Description" rows={4} value={description} onChange={(v) => set(descriptionDraft, v)} />
          <Row justify="end">
            <Button
              size="sm"
              variant="outline"
              disabled={isBusy || description === (release.description ?? '')}
              onPress={() => saveRelease(release.id, { description }, 'Description saved to Linear.').then(() => set(descriptionDraft, null))}
            >
              Save description
            </Button>
          </Row>
        </Stack>
      </Collapsible>

      {d?.releaseNotes.length ? (
        <Stack gap="xs">
          <Text weight="medium" size="sm">Release notes</Text>
          {d.releaseNotes.map((n) => <Text size="sm"><Link href={n.url}>{n.title}</Link></Text>)}
        </Stack>
      ) : null}
    </Stack>
  )
}

const STATE_LABEL: Record<WorkState, { text: string; tone: 'warning' | 'accent' | 'success' | 'neutral' }> = {
  'needs-you': { text: 'Needs you', tone: 'warning' },
  working: { text: 'Agent working', tone: 'accent' },
  done: { text: 'Agent done', tone: 'success' },
  idle: { text: 'Workspace open', tone: 'neutral' }
}

const isClosed = (i: ReleaseIssue) => i.stateType === 'completed' || i.stateType === 'canceled'

/** Needs you first, then agents working, then open issues, then done ones. */
function sortIssues(issues: ReleaseIssue[], w: Record<string, IssueWork>): ReleaseIssue[] {
  const rank = (i: ReleaseIssue) => {
    const s = w[i.id] && !w[i.id].gone ? w[i.id].state : null
    if (s === 'needs-you') return 0
    if (s === 'working') return 1
    if (!isClosed(i)) return s ? 2 : 3
    return 4
  }
  return [...issues].sort((a, b) => rank(a) - rank(b))
}

function IssueRow({ issue, releaseId, work: w }: { issue: ReleaseIssue; releaseId: string; work?: IssueWork }) {
  const live = w && !w.gone ? w : null
  const busyHere = read(starting) === issue.id
  const label = live ? STATE_LABEL[live.state] : null
  return (
    <ListItem
      title={`${issue.identifier} ${issue.title}`}
      description={[issue.stateName, issue.assignee, live?.projectName].filter(Boolean).join(' · ')}
      icon={isClosed(issue) ? 'check' : live ? 'agent' : 'file-text'}
    >
      <Row gap="xs" wrap>
        {label ? <Badge tone={label.tone}>{label.text}</Badge> : null}
        {live ? (
          <Button size="sm" variant={live.state === 'needs-you' ? 'solid' : 'outline'} icon="open-external" onPress={() => openWorkspace(live.workspaceId)}>
            Open
          </Button>
        ) : !isClosed(issue) ? (
          <Button size="sm" icon="play" disabled={busyHere || read(starting) !== null} onPress={() => startIssue(issue.id)}>
            {busyHere ? 'Starting…' : 'Start'}
          </Button>
        ) : null}
        <Link href={issue.url}>Linear</Link>
        <IconButton icon="close" label={`Remove ${issue.identifier} from this release`} tooltip="Remove from this release" size="sm" variant="ghost" disabled={read(busy)} onPress={() => removeIssue(releaseId, issue.id)} />
      </Row>
    </ListItem>
  )
}

function ProjectPicker() {
  const p = read(picking)
  if (!p) return null
  const busyHere = read(starting) === p.issueId
  if (!p.projects.length) {
    return (
      <Callout tone="warning" title="No Git project in Orca">
        Add the repository for {p.teamKey} issues to Orca, then press Start again.
      </Callout>
    )
  }
  return (
    <Card title={`Where should ${p.teamKey} issues start?`} description="Orca makes a new worktree in this project and starts the agent there.">
      <Stack gap="sm">
        <Select
          label="Project"
          value={read(pickedProject)}
          options={p.projects.map((x) => ({ value: x.id, label: x.name }))}
          onChange={(v) => set(pickedProject, v)}
        />
        <Checkbox
          label={`Remember for ${p.teamKey}`}
          description="Saved in Settings → Plugins → Linear Releases."
          checked={read(rememberPick)}
          onChange={(v) => set(rememberPick, v)}
        />
        <Row gap="xs">
          <Button icon="play" disabled={busyHere || !read(pickedProject)} onPress={() => startIssue(p.issueId, read(pickedProject), read(rememberPick))}>
            {busyHere ? 'Starting…' : 'Start'}
          </Button>
          <Button variant="ghost" onPress={() => set(picking, null)}>Cancel</Button>
        </Row>
      </Stack>
    </Card>
  )
}

function ShipCard({ release, pipeline, issues }: { release: Release; pipeline?: Pipeline; issues: ReleaseIssue[] | null }) {
  const isBusy = read(busy)
  if (release.stageType === 'completed') {
    return (
      <Card title="Ship">
        <Text tone="success">Shipped{release.completedAt ? ` on ${release.completedAt.slice(0, 10)}` : ''}.</Text>
      </Card>
    )
  }
  if (!issues) return <Card title="Ship"><Skeleton lines={2} label="Checking readiness" /></Card>
  const r = readiness(issues, read(work))
  const checks: { ok: boolean; text: string }[] = [
    { ok: r.open === 0, text: `${r.done} of ${r.total} issues done` },
    { ok: r.needsYou === 0, text: r.needsYou ? `${r.needsYou} agent${r.needsYou === 1 ? '' : 's'} waiting on you` : 'No agent waiting on you' },
    { ok: r.working === 0, text: r.working ? `${r.working} agent${r.working === 1 ? '' : 's'} still working` : 'No agent still working' }
  ]
  if (r.notStarted) checks.push({ ok: false, text: `${r.notStarted} open issue${r.notStarted === 1 ? '' : 's'} not started` })
  return (
    <Card title={r.ready ? 'Ready to ship' : 'Ship readiness'}>
      <Stack gap="sm">
        <Progress label={`${r.done} of ${r.total} issues done`} labelHidden value={r.total ? (r.done / r.total) * 100 : 100} />
        {checks.map((c) => (
          <Text size="sm" tone={c.ok ? 'success' : 'warning'}>{`${c.ok ? '✓' : '•'} ${c.text}`}</Text>
        ))}
        {read(confirmShip) ? (
          <Stack gap="sm">
            <Text size="sm">
              {r.open
                ? `${r.open} of ${r.total} issues are not done. Linear moves them to the next release if this pipeline rolls issues over.`
                : 'Every issue is done.'}
              {pipeline?.isProduction ? ' This is a production pipeline: Linear may publish its release notes when it completes.' : ''}
            </Text>
            <Row gap="xs">
              <Button tone="success" disabled={isBusy} onPress={ship(release.id)}>Mark shipped in Linear</Button>
              <Button variant="ghost" onPress={() => set(confirmShip, false)}>Cancel</Button>
            </Row>
          </Stack>
        ) : (
          <Button icon="rocket" variant={r.ready ? 'solid' : 'outline'} tone={r.ready ? 'success' : 'neutral'} disabled={isBusy} onPress={() => set(confirmShip, true)}>
            Ship release…
          </Button>
        )}
      </Stack>
    </Card>
  )
}

const ship = (id: string) => async () => {
  const result = await run(() => plugin.request('release.ship', { id }, { timeoutMs: 60_000 }))
  set(confirmShip, false)
  showResult(result, 'Shipped. Linear has the release as completed.')
}

async function addIssue(id: string): Promise<void> {
  const identifier = read(issueDraft).trim()
  if (!identifier) return
  const answer = await run(() => plugin.request('release.addIssue', { id, identifier }, { timeoutMs: 60_000 }))
  if (answer) {
    set(detail, answer)
    set(issueDraft, '')
    set(message, { tone: 'success', text: `Added ${identifier.toUpperCase()} in Linear.` })
  }
}

async function removeIssue(id: string, issueId: string): Promise<void> {
  const answer = await run(() => plugin.request('release.removeIssue', { id, issueId }, { timeoutMs: 60_000 }))
  if (answer) set(detail, answer)
}

function fieldLabel(field: EditableKey): string {
  return { stageId: 'the stage', targetDate: 'the target date', startDate: 'the start date', description: 'the description', completedAt: 'the ship date', startedAt: 'the start time' }[field]
}

function show(field: EditableKey, value: string | null, snapshot: Snapshot): string {
  if (value === null) return 'nothing'
  if (field === 'stageId') {
    for (const p of snapshot.pipelines) for (const s of p.stages) if (s.id === value) return `“${s.name}”`
  }
  if (field === 'description') return value.length > 60 ? `“${value.slice(0, 60)}…”` : `“${value}”`
  return `“${value}”`
}
