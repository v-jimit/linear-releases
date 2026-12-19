// The panel against a stand-in worker: connect, list, open a release, edit, ship, conflicts.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

const stages: Stage[] = [
  { id: 's-planned', name: 'Planned', type: 'planned', color: '', position: 0 },
  { id: 's-started', name: 'In Progress', type: 'started', color: '', position: 1 },
  { id: 's-done', name: 'Released', type: 'completed', color: '', position: 2 }
]
const r1: Release = {
  id: 'r1', name: 'Dashboard 2.0', version: null, url: 'https://linear.app/r1', slugId: 'r1', pipelineId: 'p1',
  pipelineName: 'Web App', stageId: 's-started', stageName: 'In Progress', stageType: 'started',
  issueCount: 2, updatedAt: '', archivedAt: null, canceledAt: null, targetDate: '2027-01-05', startDate: null,
  description: 'First', completedAt: null, startedAt: null
}
const snapshot = (over: Partial<Snapshot> = {}): Snapshot => ({
  connected: true, viewer: { name: 'Ada', organization: 'Acme' }, releases: [r1],
  pipelines: [{ id: 'p1', name: 'Web App', type: 'scheduled', isProduction: true, url: '', stages }],
  lastSyncAt: 1, lastError: null, syncing: false, outbox: [], conflicts: [], ...over
})
const detail: ReleaseDetail = {
  releaseId: 'r1', hasMoreIssues: false, releaseNotes: [],
  issues: [
    { id: 'i-1', identifier: 'ENG-1', title: 'Banner', url: '', branchName: 'ada/eng-1-banner', teamKey: 'ENG', stateName: 'Done', stateType: 'completed', assignee: null },
    { id: 'i-2', identifier: 'ENG-2', title: 'Email', url: '', branchName: 'ada/eng-2-email', teamKey: 'ENG', stateName: 'In Progress', stateType: 'started', assignee: 'Ana' }
  ]
}

test('asks for a key when Linear is not connected, and connects', async () => {
  let key = ''
  const host = mockHost({
    requests: {
      'sync.snapshot': () => snapshot({ connected: false, releases: [] }),
      'auth.connect': ({ apiKey }) => ((key = apiKey), snapshot())
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'Connect Linear' }))
  await view.type({ label: 'Linear API key' }, 'lin_api_x')
  await view.press({ text: 'Connect' })
  assert.equal(key, 'lin_api_x')
  assert.ok(view.find({ label: 'Dashboard 2.0' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('opens a release, saves a new target date and ships after confirming', async () => {
  const sent: unknown[] = []
  let shipped = false
  const host = mockHost({
    requests: {
      'sync.snapshot': () => snapshot(),
      'release.detail': () => detail,
      'work.state': () => ({}),
      'release.update': (input) => (sent.push(input), { ok: true, snapshot: snapshot({ releases: [{ ...r1, ...input.changes }] }) }),
      'release.ship': () => ((shipped = true), { ok: true, snapshot: snapshot({ releases: [{ ...r1, stageId: 's-done', stageName: 'Released', stageType: 'completed', completedAt: '2026-12-19T00:00:00Z' }] }) })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ label: 'Dashboard 2.0' })
  assert.ok(view.find({ type: 'Text', text: '• 1 of 2 issues done' }))

  await view.toggle({ label: 'Details' })
  await view.type({ label: 'Target date' }, '2027-01-12', { replace: true })
  await view.press({ text: 'Save' })
  assert.deepEqual(sent, [{ id: 'r1', changes: { targetDate: '2027-01-12' } }])

  await view.press({ text: 'Ship release…' })
  assert.ok(view.find({ type: 'Text', text: /1 of 2 issues are not done/ }))
  assert.equal(shipped, false)
  await view.press({ text: 'Mark shipped in Linear' })
  assert.equal(shipped, true)
  assert.ok(view.find({ type: 'Text', text: /Shipped on 2026-12-19/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('shows a conflict and can send my value', async () => {
  const sent: unknown[] = []
  const conflict: Conflict = { id: 'c1', releaseId: 'r1', releaseName: 'Dashboard 2.0', field: 'targetDate', mine: '2027-01-12', theirs: '2027-02-01', at: 0 }
  const host = mockHost({
    requests: {
      'sync.snapshot': () => snapshot({ conflicts: [conflict] }),
      'conflict.dismiss': () => snapshot(),
      'release.update': (input) => (sent.push(input), { ok: true, snapshot: snapshot() })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ type: 'Callout', text: /Someone changed the target date/ }))
  await view.press({ text: 'Use mine' })
  assert.deepEqual(sent, [{ id: 'r1', changes: { targetDate: '2027-01-12' } }])
  assert.equal(view.find({ type: 'Callout', text: /Someone changed the target date/ }), null)
  await view.unmount()
})

test('a worker post updates the list', async () => {
  const host = mockHost({ requests: { 'sync.snapshot': () => snapshot() } })
  const view = await mount(panel, { host })
  await view.post('snapshot.changed', snapshot({ releases: [{ ...r1, name: 'Renamed in Linear' }] }))
  assert.ok(view.find({ label: 'Renamed in Linear' }))
  await view.unmount()
})

test('starts an issue: asks for a project once, then shows the agent and readiness', async () => {
  const starts: unknown[] = []
  let work: Record<string, IssueWork> = {}
  const host = mockHost({
    requests: {
      'sync.snapshot': () => snapshot(),
      'release.detail': () => detail,
      'work.state': () => work,
      'work.start': (input) => {
        starts.push(input)
        if (!input.projectId) return { ok: false, code: 'needs_project', teamKey: 'ENG', projects: [{ id: 'p-web', name: 'web', hostId: 'local' }] }
        work = { 'i-2': { issueId: 'i-2', workspaceId: 'w1', workspaceName: 'ada/eng-2-email', projectName: 'web', branch: 'ada/eng-2-email', state: 'working' } }
        return { ok: true, work: work['i-2'] }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ label: 'Dashboard 2.0' })
  assert.ok(view.find({ type: 'Text', text: '• 1 open issue not started' }))

  await view.press({ text: 'Start' })
  assert.ok(view.find({ label: 'Where should ENG issues start?' }))
  await view.press({ text: 'Start' }) // The picker's Start, with "Remember for ENG" checked.
  assert.deepEqual(starts[1], { issueId: 'i-2', projectId: 'p-web', remember: true })
  assert.ok(view.find({ type: 'Badge', text: 'Agent working' }))
  assert.ok(view.find({ type: 'Text', text: '• 1 agent still working' }))
  assert.equal(view.find({ label: 'Where should ENG issues start?' }), null)

  // The agent stops for permission: Orca's status event makes the panel ask again.
  work = { 'i-2': { ...work['i-2'], state: 'needs-you' } }
  await view.post('work.changed', { at: 2 })
  assert.ok(view.find({ type: 'Badge', text: 'Needs you' }))
  assert.ok(view.find({ type: 'Text', text: '• 1 agent waiting on you' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
