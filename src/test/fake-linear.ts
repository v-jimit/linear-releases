// A fake Linear GraphQL server for tests: it holds releases in memory and answers the queries
// src/linear.ts sends. `offline` makes every call fail as a network error would.
import type { Transport } from '../linear'

export interface FakeRelease {
  id: string
  name: string
  pipelineId: string
  stageId: string
  targetDate: string | null
  startDate: string | null
  description: string | null
  startedAt: string | null
  completedAt: string | null
  updatedAt: string
  issues: string[]
}

export const PIPELINE = {
  id: 'p1',
  name: 'Web App',
  type: 'scheduled',
  isProduction: true,
  url: 'https://linear.app/x/pipeline/p1',
  stages: {
    nodes: [
      { id: 's-planned', name: 'Planned', type: 'planned', color: '#999', position: 0 },
      { id: 's-started', name: 'In Progress', type: 'started', color: '#fc0', position: 1 },
      { id: 's-done', name: 'Released', type: 'completed', color: '#56d', position: 2 },
      { id: 's-cancel', name: 'Canceled', type: 'canceled', color: '#888', position: 3 }
    ]
  }
}

type FakeIssue = { id: string; identifier: string; title: string; branchName: string; team: { key: string }; state: { name: string; type: string } }
export const ISSUES: Record<string, FakeIssue> = {
  'i-1': { id: 'i-1', identifier: 'ENG-1', title: 'Banner', branchName: 'ada/eng-1-banner', team: { key: 'ENG' }, state: { name: 'Done', type: 'completed' } },
  'i-2': { id: 'i-2', identifier: 'ENG-2', title: 'Email', branchName: 'ada/eng-2-email', team: { key: 'ENG' }, state: { name: 'In Progress', type: 'started' } },
  'i-3': { id: 'i-3', identifier: 'ENG-3', title: 'Docs', branchName: 'ada/eng-3-docs', team: { key: 'ENG' }, state: { name: 'Todo', type: 'unstarted' } },
  'i-4': { id: 'i-4', identifier: 'MOB-4', title: 'Push', branchName: 'ada/mob-4-push', team: { key: 'MOB' }, state: { name: 'Todo', type: 'unstarted' } }
}

export function fakeLinear() {
  let clock = Date.parse('2026-12-19T10:00:00Z')
  const tick = () => new Date((clock += 1000)).toISOString()
  const releases = new Map<string, FakeRelease>()
  const calls: { query: string; variables: Record<string, unknown> }[] = []
  const state = { offline: false, key: 'lin_api_good' }

  const stage = (id: string) => PIPELINE.stages.nodes.find((s) => s.id === id)!
  const out = (r: FakeRelease) => ({
    id: r.id,
    name: r.name,
    version: null,
    url: `https://linear.app/x/release/${r.id}`,
    slugId: r.id,
    description: r.description,
    startDate: r.startDate,
    targetDate: r.targetDate,
    startedAt: r.startedAt,
    completedAt: r.completedAt,
    canceledAt: null,
    archivedAt: null,
    updatedAt: r.updatedAt,
    issueCount: r.issues.length,
    pipeline: { id: PIPELINE.id, name: PIPELINE.name },
    stage: { id: r.stageId, name: stage(r.stageId).name, type: stage(r.stageId).type }
  })

  function answer(query: string, v: Record<string, any>): unknown {
    if (query.includes('viewer')) return { viewer: { name: 'Ada', organization: { name: 'Acme' } } }
    if (query.includes('releasePipelines')) return { releasePipelines: { nodes: [PIPELINE] } }
    if (query.includes('releaseUpdate')) {
      const r = releases.get(v.id)!
      Object.assign(r, v.input, { updatedAt: tick() })
      return { releaseUpdate: { success: true, release: out(r) } }
    }
    if (query.includes('issueToReleaseCreate')) {
      releases.get(v.input.releaseId)!.issues.push(v.input.issueId)
      return { issueToReleaseCreate: { success: true } }
    }
    if (query.includes('issueToReleaseDeleteByIssueAndRelease')) {
      const r = releases.get(v.releaseId)!
      r.issues = r.issues.filter((i) => i !== v.issueId)
      return { issueToReleaseDeleteByIssueAndRelease: { success: true } }
    }
    if (query.includes('issue(id')) {
      const issue = Object.values(ISSUES).find((i) => i.identifier === v.id || i.id === v.id)
      return { issue: issue ? { ...issue, url: `https://linear.app/x/issue/${issue.identifier}` } : null }
    }
    if (query.includes('releases(')) {
      const since = v.filter?.updatedAt?.gt as string | undefined
      const nodes = [...releases.values()].filter((r) => !since || r.updatedAt > since).map(out)
      return { releases: { nodes, pageInfo: { hasNextPage: false, endCursor: 'end' } } }
    }
    if (query.includes('releaseNotes')) {
      const r = releases.get(v.id)!
      return {
        release: {
          releaseNotes: [],
          issues: {
            nodes: r.issues.map((id) => ({ ...ISSUES[id], url: `https://linear.app/x/issue/${ISSUES[id].identifier}`, assignee: null })),
            pageInfo: { hasNextPage: false }
          }
        }
      }
    }
    if (query.includes('release(id')) {
      const r = releases.get(v.id)
      return { release: r ? out(r) : null }
    }
    throw new Error(`fake Linear cannot answer: ${query.slice(0, 80)}`)
  }

  const transport: Transport = async (_url, init) => {
    if (state.offline) throw new TypeError('fetch failed')
    const auth = (init.headers as Record<string, string>).Authorization
    if (auth !== state.key) return new Response('{}', { status: 401 })
    const { query, variables } = JSON.parse(String(init.body))
    calls.push({ query, variables })
    return new Response(JSON.stringify({ data: answer(query, variables ?? {}) }), { status: 200 })
  }

  return {
    transport,
    releases,
    calls,
    state,
    /** A change someone makes in Linear's own UI. */
    editInLinear(id: string, changes: Partial<FakeRelease>) {
      Object.assign(releases.get(id)!, changes, { updatedAt: tick() })
    },
    add(r: Omit<FakeRelease, 'updatedAt'>) {
      releases.set(r.id, { ...r, updatedAt: tick() })
    },
    mutations: () => calls.filter((c) => c.query.trim().startsWith('mutation'))
  }
}
