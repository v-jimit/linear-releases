// Two-way sync, as pure functions over plain data. Nothing here touches Orca or the network.
//
// Model: `remote` is the last copy of each release Linear sent. Orca edits never change it; they
// wait in the `outbox` as ops carrying the fields they change and the values they were made
// against (`base`). What the panel shows is `remote` with every pending op laid over it. When an
// op is sent, each field is checked three ways (base, mine, theirs): if Linear changed a field
// after Orca read it, and to something other than what Orca wants, the op is not sent and the
// person sees a conflict. Linear's newer value then stands until they decide.

export const EDITABLE: readonly EditableKey[] = [
  'stageId',
  'targetDate',
  'startDate',
  'description',
  'completedAt',
  'startedAt'
]

export interface Mirror {
  remote: Record<string, Release>
  pipelines: Pipeline[]
  lastSyncAt: number | null
  /** Linear's newest `updatedAt` seen: the next pull asks only for releases newer than it. */
  cursor: string | null
  lastFullSyncAt: number | null
}

export const emptyMirror = (): Mirror => ({
  remote: {},
  pipelines: [],
  lastSyncAt: null,
  cursor: null,
  lastFullSyncAt: null
})

/** Folds a pull into the mirror. A full pull replaces everything, so deletions land too. */
export function applyPull(mirror: Mirror, releases: Release[], full: boolean, now: number): Mirror {
  const remote = full ? {} : { ...mirror.remote }
  let cursor = full ? null : mirror.cursor
  for (const release of releases) {
    if (release.archivedAt) delete remote[release.id]
    else remote[release.id] = release
    if (!cursor || release.updatedAt > cursor) cursor = release.updatedAt
  }
  return {
    ...mirror,
    remote,
    cursor,
    lastSyncAt: now,
    lastFullSyncAt: full ? now : mirror.lastFullSyncAt
  }
}

/** What Orca shows: Linear's copy with pending edits on top, and stage names kept in step. */
export function view(mirror: Mirror, outbox: OutboxOp[]): Release[] {
  const stages = new Map<string, Stage>()
  for (const p of mirror.pipelines) for (const s of p.stages) stages.set(s.id, s)
  const out: Release[] = []
  for (const release of Object.values(mirror.remote)) {
    const ops = outbox.filter((op) => op.releaseId === release.id)
    if (!ops.length) {
      out.push(release)
      continue
    }
    const merged: Release = { ...release, pending: true }
    for (const op of ops) Object.assign(merged, op.changes)
    const stage = stages.get(merged.stageId)
    if (stage) {
      merged.stageName = stage.name
      merged.stageType = stage.type
    }
    out.push(merged)
  }
  return out
}

/** The editable fields of `release`, for an op's `base`. */
export function pick(release: Release | EditableFields, keys: readonly EditableKey[]): Partial<EditableFields> {
  const out: Partial<EditableFields> = {}
  for (const key of keys) (out as Record<string, unknown>)[key] = release[key] ?? null
  return out
}

/** Keeps only the fields that differ from what Orca currently shows. */
export function diff(current: Release, changes: Partial<EditableFields>): Partial<EditableFields> {
  const out: Partial<EditableFields> = {}
  for (const key of EDITABLE) {
    if (!(key in changes)) continue
    const next = normalize(key, changes[key] ?? null)
    if (next !== normalize(key, current[key] ?? null)) (out as Record<string, unknown>)[key] = next
  }
  return out
}

/** Adds an edit to the outbox. A second edit to the same release folds into its pending op,
 *  keeping the first op's base, so the conflict check still compares against what Linear sent. */
export function enqueue(
  outbox: OutboxOp[],
  shown: Release,
  changes: Partial<EditableFields>,
  opId: string,
  now: number
): OutboxOp[] {
  const keys = Object.keys(changes) as EditableKey[]
  const existing = outbox.find((op) => op.releaseId === shown.id)
  if (existing) {
    const base = { ...pick(shown, keys), ...existing.base }
    return outbox.map((op) =>
      op === existing ? { ...op, changes: { ...op.changes, ...changes }, base } : op
    )
  }
  return [...outbox, { opId, releaseId: shown.id, changes, base: pick(shown, keys), createdAt: now, attempts: 0 }]
}

export type Check =
  | { kind: 'send'; changes: Partial<EditableFields> }
  | { kind: 'noop' }
  | { kind: 'conflict'; field: EditableKey; mine: string | null; theirs: string | null }
  | { kind: 'gone' }

/** Three-way check of one op against Linear's current copy, just before it is sent. */
export function check(op: OutboxOp, theirs: Release | null): Check {
  if (!theirs || theirs.archivedAt) return { kind: 'gone' }
  const send: Partial<EditableFields> = {}
  for (const key of Object.keys(op.changes) as EditableKey[]) {
    const base = normalize(key, op.base[key] ?? null)
    const mine = normalize(key, op.changes[key] ?? null)
    const remote = normalize(key, theirs[key] ?? null)
    if (remote === mine) continue // Linear already has it.
    if (remote !== base) return { kind: 'conflict', field: key, mine, theirs: remote }
    ;(send as Record<string, unknown>)[key] = mine
  }
  return Object.keys(send).length ? { kind: 'send', changes: send } : { kind: 'noop' }
}

/** The fields that move a release to its pipeline's completed stage. */
export function shipChanges(release: Release, pipelines: Pipeline[], now: Date): Partial<EditableFields> | null {
  const pipeline = pipelines.find((p) => p.id === release.pipelineId)
  const done = pipeline?.stages.find((s) => s.type === 'completed')
  if (!done) return null
  return {
    stageId: done.id,
    completedAt: release.completedAt ?? now.toISOString(),
    startedAt: release.startedAt ?? now.toISOString()
  }
}

/** Timestamps compare by instant, dates by day, text with line endings and blank ends ignored. */
export function normalize(key: EditableKey, value: string | null): string | null {
  if (value === null || value === '') return null
  if (key === 'completedAt' || key === 'startedAt') {
    const ms = Date.parse(value)
    return Number.isNaN(ms) ? value : new Date(ms).toISOString()
  }
  if (key === 'description') return value.replace(/\r\n/g, '\n').trim() || null
  return value
}

/** Backoff for an op that failed on a retryable error: 30 s, 1, 2, 4 … up to 30 minutes. */
export function retryDelayMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 30 * 60_000)
}
