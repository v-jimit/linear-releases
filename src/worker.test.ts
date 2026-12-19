// The worker against a fake Linear: both sync directions, conflicts, offline edits and shipping.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { fakeLinear } from './test/fake-linear'

async function setup() {
  const linear = fakeLinear()
  linear.add({ id: 'r1', name: 'Dashboard 2.0', pipelineId: 'p1', stageId: 's-started', targetDate: '2027-01-05', startDate: null, description: 'First', startedAt: '2026-12-08T14:35:46.000Z', completedAt: null, issues: ['i-1', 'i-2'] })
  linear.add({ id: 'r2', name: 'Mobile 3.4', pipelineId: 'p1', stageId: 's-planned', targetDate: null, startDate: null, description: null, startedAt: null, completedAt: null, issues: [] })
  main.setTransport(linear.transport)
  const host = mockHost({ settings: { pollSeconds: 3600, pipelines: '' } })
  const worker = await mountWorker(main, { host, commands: ['linear-releases.sync'] })
  const snap = await worker.request('auth.connect', { apiKey: 'lin_api_good' })
  return { linear, host, worker, snap }
}

const find = (s: Snapshot, id: string) => s.releases.find((r) => r.id === id)!

test('connecting stores the key as a secret and pulls every release', async () => {
  const { host, worker, snap } = await setup()
  assert.equal(snap.connected, true)
  assert.equal(snap.viewer?.organization, 'Acme')
  assert.deepEqual(snap.releases.map((r) => r.name).sort(), ['Dashboard 2.0', 'Mobile 3.4'])
  assert.equal(find(snap, 'r1').stageName, 'In Progress')
  assert.equal(host.data().secrets.linearApiKey, 'lin_api_good')
  assert.ok(host.callsOf('statusBar.update').length > 0)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a bad key is refused and not stored', async () => {
  const linear = fakeLinear()
  main.setTransport(linear.transport)
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  await assert.rejects(worker.request('auth.connect', { apiKey: 'lin_api_wrong' }))
  assert.equal(host.data().secrets.linearApiKey, undefined)
  await worker.deactivate()
})

test('Orca -> Linear: an edit in Orca is sent to Linear', async () => {
  const { linear, worker } = await setup()
  const result = await worker.request('release.update', { id: 'r1', changes: { targetDate: '2027-01-12' } })
  assert.equal(result.ok, true)
  assert.equal(linear.releases.get('r1')!.targetDate, '2027-01-12')
  assert.equal(find(result.snapshot, 'r1').targetDate, '2027-01-12')
  assert.equal(result.snapshot.outbox.length, 0)
  await worker.deactivate()
})

test('an edit that changes nothing sends nothing', async () => {
  const { linear, worker } = await setup()
  await worker.request('release.update', { id: 'r1', changes: { targetDate: '2027-01-05' } })
  assert.equal(linear.mutations().length, 0)
  await worker.deactivate()
})

test('Linear -> Orca: a change made in Linear shows in Orca after a sync', async () => {
  const { linear, worker } = await setup()
  linear.editInLinear('r2', { stageId: 's-started', description: 'Drafted' })
  await worker.command('linear-releases.sync')
  const snap = await worker.request('sync.snapshot')
  assert.equal(find(snap, 'r2').stageType, 'started')
  assert.equal(find(snap, 'r2').description, 'Drafted')
  assert.ok(worker.posts.some((p) => p.event === 'snapshot.changed'))
  await worker.deactivate()
})

test('conflict: Linear changed the same field after Orca read it, so Linear wins and Orca says so', async () => {
  const { linear, worker, host } = await setup()
  linear.editInLinear('r1', { targetDate: '2027-02-01' }) // Orca has not pulled this yet.
  const result = await worker.request('release.update', { id: 'r1', changes: { targetDate: '2027-01-12' } })
  assert.equal(result.ok, false)
  assert.equal(result.ok === false && result.code, 'conflict')
  assert.equal(linear.releases.get('r1')!.targetDate, '2027-02-01')
  assert.equal(find(result.snapshot, 'r1').targetDate, '2027-02-01')
  assert.equal(result.snapshot.conflicts[0].theirs, '2027-02-01')
  assert.equal(result.snapshot.conflicts[0].mine, '2027-01-12')
  assert.equal(host.callsOf('notifications.show').length, 1)
  await worker.deactivate()
})

test('no conflict when Linear changed a different field', async () => {
  const { linear, worker } = await setup()
  linear.editInLinear('r1', { description: 'Edited in Linear' })
  const result = await worker.request('release.update', { id: 'r1', changes: { targetDate: '2027-01-12' } })
  assert.equal(result.ok, true)
  assert.equal(linear.releases.get('r1')!.targetDate, '2027-01-12')
  assert.equal(linear.releases.get('r1')!.description, 'Edited in Linear')
  await worker.deactivate()
})

test('offline: an edit waits in the outbox, shows in Orca, and goes when Linear is back', async () => {
  const { linear, worker } = await setup()
  linear.state.offline = true
  const result = await worker.request('release.update', { id: 'r2', changes: { stageId: 's-started' } })
  assert.equal(result.ok === false && result.code, 'queued')
  assert.equal(find(result.snapshot, 'r2').stageType, 'started')
  assert.equal(find(result.snapshot, 'r2').pending, true)
  assert.equal(result.snapshot.outbox.length, 1)

  linear.state.offline = false
  await worker.request('sync.now', { full: true })
  assert.equal(linear.releases.get('r2')!.stageId, 's-started')
  const snap = await worker.request('sync.snapshot')
  assert.equal(snap.outbox.length, 0)
  assert.equal(find(snap, 'r2').pending, undefined)
  await worker.deactivate()
})

test('ship: moves the release to the completed stage and stamps the ship date', async () => {
  const { linear, worker } = await setup()
  const result = await worker.request('release.ship', { id: 'r1' })
  assert.equal(result.ok, true)
  const r = linear.releases.get('r1')!
  assert.equal(r.stageId, 's-done')
  assert.ok(r.completedAt)
  assert.equal(r.startedAt, '2026-12-08T14:35:46.000Z') // Kept, not overwritten.
  assert.equal(find(result.snapshot, 'r1').stageType, 'completed')
  await worker.deactivate()
})

test('issues: detail lists them; add by identifier and remove', async () => {
  const { linear, worker } = await setup()
  const detail = await worker.request('release.detail', { id: 'r1' })
  assert.deepEqual(detail.issues.map((i) => i.identifier), ['ENG-1', 'ENG-2'])
  const added = await worker.request('release.addIssue', { id: 'r1', identifier: 'eng-3' })
  assert.deepEqual(added.issues.map((i) => i.identifier), ['ENG-1', 'ENG-2', 'ENG-3'])
  const removed = await worker.request('release.removeIssue', { id: 'r1', issueId: 'i-1' })
  assert.deepEqual(removed.issues.map((i) => i.identifier), ['ENG-2', 'ENG-3'])
  assert.deepEqual(linear.releases.get('r1')!.issues, ['i-2', 'i-3'])
  await worker.deactivate()
})

test('the pipelines setting hides other pipelines', async () => {
  const linear = fakeLinear()
  linear.add({ id: 'r1', name: 'Dashboard 2.0', pipelineId: 'p1', stageId: 's-started', targetDate: null, startDate: null, description: null, startedAt: null, completedAt: null, issues: [] })
  main.setTransport(linear.transport)
  const host = mockHost({ settings: { pollSeconds: 3600, pipelines: 'Mobile App' } })
  const worker = await mountWorker(main, { host })
  const snap = await worker.request('auth.connect', { apiKey: 'lin_api_good' })
  assert.equal(snap.releases.length, 0)
  assert.equal(snap.pipelines.length, 0)
  await worker.deactivate()
})

// ---- working issues with Orca agents ----

const PROJECTS = { projects: [
  { id: 'p-web', name: 'web', kind: 'git', hostId: 'local', path: '/w' },
  { id: 'p-notes', name: 'notes', kind: 'folder', hostId: 'local', path: '/n' }
], truncated: false }

async function workSetup(settings: Record<string, string | number> = {}, workspaces: unknown[] = []) {
  const linear = fakeLinear()
  linear.add({ id: 'r1', name: 'Dashboard 2.0', pipelineId: 'p1', stageId: 's-started', targetDate: null, startDate: null, description: null, startedAt: null, completedAt: null, issues: ['i-2', 'i-3', 'i-4'] })
  main.setTransport(linear.transport)
  const host = mockHost({
    settings: { pollSeconds: 3600, pipelines: '', agent: 'claude', startPrompt: '', teamProjects: '', ...settings },
    results: {
      'project.list': PROJECTS,
      'workspace.list': { workspaces, truncated: false },
      'workspace.create': { workspaceId: 'w-new' }
    }
  })
  const worker = await mountWorker(main, { host, events: ['agent.status.changed', 'workspace.created', 'workspace.removed'] })
  await worker.request('auth.connect', { apiKey: 'lin_api_good' })
  return { linear, host, worker }
}

test('start: a mapped team gets a worktree on Linear’s branch with the agent and a safe prompt', async () => {
  const { host, worker } = await workSetup({ teamProjects: 'ENG=web' })
  const result = await worker.request('work.start', { issueId: 'ENG-3' })
  assert.equal(result.ok, true)
  const [params] = host.callsOf('workspace.create') as { projectId: string; name: string; agent: string; prompt: string }[]
  assert.equal(params.projectId, 'p-web')
  assert.equal(params.name, 'ada/eng-3-docs')
  assert.equal(params.agent, 'claude')
  assert.ok(params.prompt.startsWith('Work on Linear issue ENG-3: Docs'))
  assert.ok(params.prompt.includes('Ask me before you post a comment'))
  assert.equal((host.data().storage.links as Record<string, { workspaceId: string }>)['i-3'].workspaceId, 'w-new')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('start: an unmapped team asks for a project (git ones only), and Remember saves the mapping', async () => {
  const { host, worker } = await workSetup({ teamProjects: 'ENG=web' })
  const first = await worker.request('work.start', { issueId: 'MOB-4' })
  assert.equal(first.ok === false && first.code, 'needs_project')
  assert.deepEqual(first.ok === false && first.code === 'needs_project' && first.projects.map((p) => p.name), ['web'])
  assert.equal(host.callsOf('workspace.create').length, 0)

  const second = await worker.request('work.start', { issueId: 'MOB-4', projectId: 'p-web', remember: true })
  assert.equal(second.ok, true)
  assert.equal(host.data().settings.teamProjects, 'ENG=web, MOB=web')
  await worker.deactivate()
})

test('start: an issue that already has a workspace on its branch is reused, not duplicated', async () => {
  const rows = [{ id: 'w-hand', kind: 'worktree', name: 'eng-3', project: 'web', path: '/w2', branch: 'bo/eng-3-docs', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: 1 } }]
  const { host, worker } = await workSetup({ teamProjects: 'ENG=web' }, rows)
  const result = await worker.request('work.start', { issueId: 'ENG-3' })
  assert.equal(result.ok && result.work.workspaceId, 'w-hand')
  assert.equal(host.callsOf('workspace.create').length, 0)
  await worker.deactivate()
})

test('work.state reports live status; agent events tell panels; a removed workspace drops its link', async () => {
  const { host, worker } = await workSetup({ teamProjects: 'ENG=web' })
  await worker.request('work.start', { issueId: 'ENG-3' })
  host.respond('workspace.list', { workspaces: [{ id: 'w-new', kind: 'worktree', name: 'eng-3', project: 'web', path: '/w', branch: 'ada/eng-3-docs', hostId: 'local', status: { state: 'permission', unread: true, terminalCount: 1, lastActivityAt: 1 } }], truncated: false })
  const state = await worker.request('work.state', { issues: [{ id: 'i-3', branchName: 'ada/eng-3-docs' }] })
  assert.equal(state['i-3'].state, 'needs-you')

  await worker.emit('agent.status.changed', { workspaceId: 'w-new', paneKey: 'k', state: 'blocked', receivedAt: 1 })
  assert.ok(worker.posts.some((p) => p.event === 'work.changed'))

  await worker.emit('workspace.removed', { workspaceId: 'w-new', kind: 'worktree', path: '/w' })
  assert.equal((host.data().storage.links as Record<string, unknown>)['i-3'], undefined)
  await worker.deactivate()
})

test('work.open shows the workspace in Orca', async () => {
  const { host, worker } = await workSetup()
  host.respond('workspace.open', { opened: true })
  assert.deepEqual(await worker.request('work.open', { workspaceId: 'w-new' }), { opened: true })
  assert.deepEqual(host.callsOf('workspace.open')[0], { workspaceId: 'w-new' })
  await worker.deactivate()
})
