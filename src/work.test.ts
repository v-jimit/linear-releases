// Team -> project mapping, prompts, workspace matching and ship readiness.
import { assert, test } from 'orca/testing'
import { DEFAULT_PROMPT, formatMapping, matchWork, parseMapping, projectFor, readiness, renderPrompt } from './work'

const projects = [
  { id: 'p1', name: 'platform', hostId: 'local' },
  { id: 'p2', name: 'Core_Products', hostId: 'local' }
]
const issue = (id: string, stateType: string, branchName = `ada/${id}`): ReleaseIssue => ({
  id, identifier: id.toUpperCase(), title: id, url: '', branchName, teamKey: 'ENG', stateName: stateType, stateType, assignee: null
})

test('parseMapping reads commas or lines, upper-cases teams, and round-trips', () => {
  const m = parseMapping('cloud=platform,\n EDG = Core_Products , junk, =x')
  assert.deepEqual(m, { CLOUD: 'platform', EDG: 'Core_Products' })
  assert.deepEqual(parseMapping(formatMapping(m)), m)
})

test('projectFor matches a project by name in any case, or by id; unmapped is null', () => {
  assert.equal(projectFor('cloud', { CLOUD: 'PLATFORM' }, projects)?.id, 'p1')
  assert.equal(projectFor('EDG', { EDG: 'p2' }, projects)?.id, 'p2')
  assert.equal(projectFor('MOB', { CLOUD: 'platform' }, projects), null)
  assert.equal(projectFor('CLOUD', { CLOUD: 'missing' }, projects), null)
})

test('renderPrompt fills the issue in, and an empty template uses the safe default', () => {
  const text = renderPrompt('', { identifier: 'ENG-1', title: 'Fix', url: 'u' })
  assert.ok(text.startsWith('Work on Linear issue ENG-1: Fix\nu'))
  assert.ok(DEFAULT_PROMPT.includes('Ask me before you post a comment'))
  assert.equal(renderPrompt('{identifier}/{identifier}', { identifier: 'A-1', title: '', url: '' }), 'A-1/A-1')
})

test('matchWork finds the started workspace, a hand-made one on the branch, and marks removed ones', () => {
  const links = { a: { issueId: 'a', workspaceId: 'w-a', projectName: 'platform', branch: 'ada/a', startedAt: 0 }, c: { issueId: 'c', workspaceId: 'w-gone', projectName: 'platform', branch: 'ada/c', startedAt: 0 } }
  const rows = [
    { id: 'w-a', name: 'a', project: 'platform', branch: 'ada/a', status: { state: 'permission' } },
    { id: 'w-b', name: 'b', project: 'platform', branch: 'bo/b', status: { state: 'working' } }
  ]
  const work = matchWork([issue('a', 'started'), issue('b', 'started', 'ada/b'), issue('c', 'started')], links, rows)
  assert.equal(work.a.state, 'needs-you')
  assert.equal(work.b.workspaceId, 'w-b') // Same branch tail, different prefix.
  assert.equal(work.c.gone, true)
})

test('readiness: ready only when every issue is closed and no agent works or waits', () => {
  const issues = [issue('a', 'completed'), issue('b', 'started'), issue('c', 'unstarted')]
  const r = readiness(issues, { b: { issueId: 'b', workspaceId: 'w', workspaceName: '', projectName: null, branch: null, state: 'needs-you' } })
  assert.deepEqual(r, { total: 3, done: 1, open: 2, needsYou: 1, working: 0, notStarted: 1, ready: false })
  assert.equal(readiness([issue('a', 'completed'), issue('d', 'canceled')], {}).ready, true)
  const busy = readiness([issue('a', 'completed')], { a: { issueId: 'a', workspaceId: 'w', workspaceName: '', projectName: null, branch: null, state: 'working' } })
  assert.equal(busy.ready, false)
})
