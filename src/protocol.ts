// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export {}

declare global {
  type StageType = 'planned' | 'started' | 'completed' | 'canceled'

  interface Stage {
    id: string
    name: string
    type: StageType
    color: string
    position: number
  }

  interface Pipeline {
    id: string
    name: string
    type: 'continuous' | 'scheduled'
    isProduction: boolean
    url: string
    stages: Stage[]
  }

  /** The release fields Orca can edit. Two-way sync compares these field by field. */
  interface EditableFields {
    stageId: string
    targetDate: string | null
    startDate: string | null
    description: string | null
    completedAt: string | null
    startedAt: string | null
  }

  interface Release extends EditableFields {
    id: string
    name: string
    version: string | null
    url: string
    slugId: string
    pipelineId: string
    pipelineName: string
    stageName: string
    stageType: StageType
    issueCount: number
    updatedAt: string
    archivedAt: string | null
    canceledAt: string | null
    /** True while an Orca edit to this release waits in the outbox. */
    pending?: boolean
  }

  type EditableKey = keyof EditableFields

  /** One Orca edit waiting to reach Linear. `base` is what Orca saw before the edit. */
  interface OutboxOp {
    opId: string
    releaseId: string
    changes: Partial<EditableFields>
    base: Partial<EditableFields>
    createdAt: number
    attempts: number
    lastError?: string
    /** After a retryable failure, the op waits until then. */
    nextAttemptAt?: number
  }

  /** Someone changed the same field in Linear after Orca read it. Orca's edit was not sent. */
  interface Conflict {
    id: string
    releaseId: string
    releaseName: string
    field: EditableKey
    mine: string | null
    theirs: string | null
    at: number
  }

  interface Snapshot {
    connected: boolean
    viewer: { name: string; organization: string } | null
    releases: Release[]
    pipelines: Pipeline[]
    lastSyncAt: number | null
    lastError: string | null
    syncing: boolean
    outbox: OutboxOp[]
    conflicts: Conflict[]
  }

  interface ReleaseIssue {
    id: string
    identifier: string
    title: string
    url: string
    /** Linear's suggested Git branch, such as `ada/eng-123-fix-login`. */
    branchName: string
    teamKey: string
    stateName: string
    stateType: string
    assignee: string | null
  }

  interface ReleaseDetail {
    releaseId: string
    issues: ReleaseIssue[]
    hasMoreIssues: boolean
    releaseNotes: { id: string; title: string; url: string }[]
  }

  /** What an issue's agent is doing, from Orca's workspace status. */
  type WorkState = 'needs-you' | 'working' | 'done' | 'idle'

  /** An Orca workspace started for (or found on the branch of) one Linear issue. */
  interface IssueWork {
    issueId: string
    workspaceId: string
    workspaceName: string
    projectName: string | null
    branch: string | null
    state: WorkState
    /** The workspace was removed from Orca. */
    gone?: boolean
  }

  interface OrcaProject {
    id: string
    name: string
    hostId: string | null
  }

  type StartResult =
    | { ok: true; work: IssueWork }
    /** The issue's team has no project in the mapping: the panel asks which one. */
    | { ok: false; code: 'needs_project'; teamKey: string; projects: OrcaProject[] }
    | { ok: false; code: 'error'; message: string }

  type WriteResult =
    | { ok: true; snapshot: Snapshot }
    | { ok: false; code: 'conflict' | 'queued' | 'error'; message: string; snapshot: Snapshot }
}

declare module 'orca' {
  interface PluginRequests {
    'sync.snapshot': { output: Snapshot }
    'sync.now': { input: { full?: boolean }; output: Snapshot }
    'auth.connect': { input: { apiKey: string }; output: Snapshot }
    'auth.disconnect': { output: Snapshot }
    'release.detail': { input: { id: string }; output: ReleaseDetail }
    'release.update': {
      input: { id: string; changes: Partial<EditableFields> }
      output: WriteResult
    }
    'release.ship': { input: { id: string }; output: WriteResult }
    'release.addIssue': { input: { id: string; identifier: string }; output: ReleaseDetail }
    'release.removeIssue': { input: { id: string; issueId: string }; output: ReleaseDetail }
    'conflict.dismiss': { input: { id: string }; output: Snapshot }
    /** Agent work for every issue in a release, keyed by issue id. */
    'work.state': {
      input: { issues: { id: string; branchName: string }[] }
      output: Record<string, IssueWork>
    }
    /** Creates a worktree for the issue in its team's project and starts the agent there. */
    'work.start': {
      input: { issueId: string; projectId?: string; remember?: boolean }
      output: StartResult
    }
    'work.open': { input: { workspaceId: string }; output: { opened: boolean } }
  }
  interface PluginPanelEvents {
    /** Posted after every pull from Linear and every Orca edit. */
    'snapshot.changed': Snapshot
    /** An agent's status changed or a workspace came or went: ask `work.state` again. */
    'work.changed': { at: number }
  }
}
