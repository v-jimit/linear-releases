// The three-way merge rules, without Orca or the network.
import { assert, test } from 'orca/testing'
import { applyPull, check, diff, emptyMirror, enqueue, normalize, view } from './sync'

const release = (over: Partial<Release> = {}): Release => ({
  id: 'r1', name: 'R', version: null, url: '', slugId: 'r1', pipelineId: 'p1', pipelineName: 'P',
  stageId: 's1', stageName: 'Planned', stageType: 'planned', issueCount: 0, updatedAt: '2026-12-19T00:00:00.000Z',
  archivedAt: null, canceledAt: null, targetDate: '2027-01-05', startDate: null, description: 'a',
  completedAt: null, startedAt: null, ...over
})

test('check sends a field Linear has not touched', () => {
  const op = { opId: 'o', releaseId: 'r1', changes: { targetDate: '2027-01-12' }, base: { targetDate: '2027-01-05' }, createdAt: 0, attempts: 0 }
  assert.deepEqual(check(op, release()), { kind: 'send', changes: { targetDate: '2027-01-12' } })
})

test('check reports a conflict when Linear moved the same field elsewhere', () => {
  const op = { opId: 'o', releaseId: 'r1', changes: { targetDate: '2027-01-12' }, base: { targetDate: '2027-01-05' }, createdAt: 0, attempts: 0 }
  assert.equal(check(op, release({ targetDate: '2027-02-01' })).kind, 'conflict')
})

test('check is a no-op when Linear already has the value', () => {
  const op = { opId: 'o', releaseId: 'r1', changes: { targetDate: '2027-01-12' }, base: { targetDate: '2027-01-05' }, createdAt: 0, attempts: 0 }
  assert.equal(check(op, release({ targetDate: '2027-01-12' })).kind, 'noop')
})

test('check treats a deleted or archived release as gone', () => {
  const op = { opId: 'o', releaseId: 'r1', changes: { stageId: 's2' }, base: { stageId: 's1' }, createdAt: 0, attempts: 0 }
  assert.equal(check(op, null).kind, 'gone')
  assert.equal(check(op, release({ archivedAt: '2026-12-19T00:00:00Z' })).kind, 'gone')
})

test('a second edit folds into the pending op and keeps the first base', () => {
  const shown = release()
  let outbox = enqueue([], shown, { targetDate: '2027-01-12' }, 'a', 0)
  outbox = enqueue(outbox, { ...shown, targetDate: '2027-01-12' }, { targetDate: '2027-01-20', description: 'b' }, 'b', 1)
  assert.equal(outbox.length, 1)
  assert.deepEqual(outbox[0].changes, { targetDate: '2027-01-20', description: 'b' })
  assert.deepEqual(outbox[0].base, { targetDate: '2027-01-05', description: 'a' })
})

test('view lays pending edits over Linear and renames the stage', () => {
  const mirror = { ...applyPull(emptyMirror(), [release()], true, 1), pipelines: [{ id: 'p1', name: 'P', type: 'scheduled' as const, isProduction: true, url: '', stages: [{ id: 's2', name: 'In Progress', type: 'started' as const, color: '', position: 0 }] }] }
  const [shown] = view(mirror, [{ opId: 'o', releaseId: 'r1', changes: { stageId: 's2' }, base: { stageId: 's1' }, createdAt: 0, attempts: 0 }])
  assert.equal(shown.stageName, 'In Progress')
  assert.equal(shown.pending, true)
})

test('a delta pull drops archived releases and advances the cursor; a full pull replaces all', () => {
  let m = applyPull(emptyMirror(), [release(), release({ id: 'r2', updatedAt: '2026-12-19T01:00:00.000Z' })], true, 1)
  assert.equal(m.cursor, '2026-12-19T01:00:00.000Z')
  m = applyPull(m, [release({ id: 'r2', archivedAt: 'x', updatedAt: '2026-12-19T02:00:00.000Z' })], false, 2)
  assert.deepEqual(Object.keys(m.remote), ['r1'])
  m = applyPull(m, [], true, 3)
  assert.deepEqual(Object.keys(m.remote), [])
})

test('diff ignores blank-only and line-ending changes; normalize compares instants', () => {
  assert.deepEqual(diff(release({ description: 'a' }), { description: 'a\r\n' }), {})
  assert.equal(normalize('completedAt', '2026-12-19T00:00:00Z'), '2026-12-19T00:00:00.000Z')
  assert.deepEqual(diff(release(), { targetDate: '' }), { targetDate: null })
})
