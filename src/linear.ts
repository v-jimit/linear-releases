// A small Linear GraphQL client for releases. No SDK: the worker has no bundler, and fetch is
// enough. The transport is injectable so tests run without the network.

export const LINEAR_API = 'https://api.linear.app/graphql'

export type Transport = (url: string, init: RequestInit) => Promise<Response>

/** Why a call failed. `retryable` errors keep an edit in the outbox; the rest drop it. */
export class LinearError extends Error {
  constructor(
    message: string,
    readonly kind: 'auth' | 'ratelimit' | 'network' | 'invalid' | 'server',
    readonly retryable: boolean
  ) {
    super(message)
  }
}

/** Personal API keys go in raw; OAuth access tokens need `Bearer`. */
export function authHeader(token: string): string {
  return token.startsWith('lin_api_') ? token : `Bearer ${token}`
}

export function createClient(token: string, transport: Transport = fetch) {
  async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    let response: Response
    try {
      response = await transport(LINEAR_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: authHeader(token) },
        body: JSON.stringify({ query, variables })
      })
    } catch (error) {
      throw new LinearError(`Linear is unreachable: ${(error as Error).message}`, 'network', true)
    }
    if (response.status === 401) throw new LinearError('Linear refused the API key.', 'auth', false)
    if (response.status >= 500) throw new LinearError(`Linear error ${response.status}.`, 'server', true)
    const body = (await response.json().catch(() => null)) as
      | { data?: T; errors?: { message: string; extensions?: { code?: string; type?: string } }[] }
      | null
    if (!body) throw new LinearError(`Linear sent an unreadable reply (${response.status}).`, 'server', true)
    if (body.errors?.length) {
      const first = body.errors[0]
      const code = `${first.extensions?.code ?? ''} ${first.extensions?.type ?? ''}`.toUpperCase()
      if (code.includes('RATELIMITED')) throw new LinearError('Linear rate limit reached.', 'ratelimit', true)
      if (code.includes('AUTHENTICATION')) throw new LinearError('Linear refused the API key.', 'auth', false)
      throw new LinearError(first.message, 'invalid', false)
    }
    if (!body.data) throw new LinearError('Linear sent no data.', 'server', true)
    return body.data
  }

  return {
    gql,

    async viewer() {
      const data = await gql<{ viewer: { name: string; organization: { name: string } } }>(
        `query { viewer { name organization { name } } }`
      )
      return { name: data.viewer.name, organization: data.viewer.organization.name }
    },

    async pipelines(): Promise<Pipeline[]> {
      const data = await gql<{ releasePipelines: { nodes: RawPipeline[] } }>(PIPELINES)
      return data.releasePipelines.nodes.map((p) => ({
        id: p.id,
        name: p.name,
        type: p.type,
        isProduction: p.isProduction,
        url: p.url,
        stages: p.stages.nodes
          .map((s) => ({ ...s, type: s.type as StageType }))
          .sort((a, b) => STAGE_ORDER[a.type] - STAGE_ORDER[b.type] || a.position - b.position)
      }))
    },

    /** Every release updated after `since` (all when null), archived ones included. */
    async releases(since: string | null): Promise<Release[]> {
      const out: Release[] = []
      let after: string | null = null
      for (let page = 0; page < 20; page++) {
        const data: { releases: { nodes: RawRelease[]; pageInfo: { hasNextPage: boolean; endCursor: string } } } =
          await gql(RELEASES, {
            after,
            filter: since ? { updatedAt: { gt: since } } : null,
            includeArchived: since !== null
          })
        out.push(...data.releases.nodes.map(toRelease))
        if (!data.releases.pageInfo.hasNextPage) break
        after = data.releases.pageInfo.endCursor
      }
      return out
    },

    async release(id: string): Promise<Release | null> {
      const data = await gql<{ release: RawRelease | null }>(
        `query($id: String!) { release(id: $id) { ${RELEASE_FIELDS} } }`,
        { id }
      )
      return data.release ? toRelease(data.release) : null
    },

    async updateRelease(id: string, input: Partial<EditableFields>): Promise<Release> {
      const data = await gql<{ releaseUpdate: { success: boolean; release: RawRelease } }>(
        `mutation($id: String!, $input: ReleaseUpdateInput!) {
          releaseUpdate(id: $id, input: $input) { success release { ${RELEASE_FIELDS} } }
        }`,
        { id, input }
      )
      if (!data.releaseUpdate.success) throw new LinearError('Linear did not save the release.', 'invalid', false)
      return toRelease(data.releaseUpdate.release)
    },

    async detail(id: string): Promise<ReleaseDetail> {
      const data = await gql<{ release: RawDetail | null }>(DETAIL, { id })
      if (!data.release) throw new LinearError('Release not found in Linear.', 'invalid', false)
      return {
        releaseId: id,
        hasMoreIssues: data.release.issues.pageInfo.hasNextPage,
        releaseNotes: data.release.releaseNotes.map((n) => ({ id: n.id, title: n.title ?? 'Release notes', url: n.url })),
        issues: data.release.issues.nodes.map((i) => ({
          id: i.id,
          identifier: i.identifier,
          title: i.title,
          url: i.url,
          branchName: i.branchName,
          teamKey: i.team.key,
          stateName: i.state?.name ?? '',
          stateType: i.state?.type ?? '',
          assignee: i.assignee?.name ?? null
        }))
      }
    },

    async issue(id: string): Promise<{ id: string; identifier: string; title: string; url: string; branchName: string; teamKey: string } | null> {
      const data = await gql<{ issue: { id: string; identifier: string; title: string; url: string; branchName: string; team: { key: string } } | null }>(
        `query($id: String!) { issue(id: $id) { id identifier title url branchName team { key } } }`,
        { id }
      )
      const i = data.issue
      return i ? { id: i.id, identifier: i.identifier, title: i.title, url: i.url, branchName: i.branchName, teamKey: i.team.key } : null
    },

    async addIssue(releaseId: string, identifier: string): Promise<void> {
      // Resolve "ENG-123" to the issue's UUID first; issue(id:) takes either.
      const found = await gql<{ issue: { id: string } | null }>(
        `query($id: String!) { issue(id: $id) { id } }`,
        { id: identifier }
      )
      if (!found.issue) throw new LinearError(`No Linear issue ${identifier}.`, 'invalid', false)
      await gql(
        `mutation($input: IssueToReleaseCreateInput!) { issueToReleaseCreate(input: $input) { success } }`,
        { input: { issueId: found.issue.id, releaseId } }
      )
    },

    async removeIssue(releaseId: string, issueId: string): Promise<void> {
      await gql(
        `mutation($issueId: String!, $releaseId: String!) {
          issueToReleaseDeleteByIssueAndRelease(issueId: $issueId, releaseId: $releaseId) { success }
        }`,
        { issueId, releaseId }
      )
    }
  }
}

export type LinearClient = ReturnType<typeof createClient>

export const STAGE_ORDER: Record<StageType, number> = { started: 0, planned: 1, completed: 2, canceled: 3 }

const RELEASE_FIELDS = `id name version url slugId description startDate targetDate startedAt completedAt
  canceledAt archivedAt updatedAt issueCount pipeline { id name } stage { id name type }`

const RELEASES = `query($after: String, $filter: ReleaseFilter, $includeArchived: Boolean) {
  releases(first: 100, after: $after, filter: $filter, includeArchived: $includeArchived) {
    nodes { ${RELEASE_FIELDS} }
    pageInfo { hasNextPage endCursor }
  }
}`

const PIPELINES = `query {
  releasePipelines(first: 50) {
    nodes { id name type isProduction url stages(first: 50) { nodes { id name type color position } } }
  }
}`

const DETAIL = `query($id: String!) {
  release(id: $id) {
    releaseNotes { id title url }
    issues(first: 250) {
      nodes { id identifier title url branchName team { key } state { name type } assignee { name } }
      pageInfo { hasNextPage }
    }
  }
}`

type RawPipeline = Omit<Pipeline, 'stages'> & { stages: { nodes: Stage[] } }

type RawRelease = {
  id: string
  name: string
  version: string | null
  url: string
  slugId: string
  description: string | null
  startDate: string | null
  targetDate: string | null
  startedAt: string | null
  completedAt: string | null
  canceledAt: string | null
  archivedAt: string | null
  updatedAt: string
  issueCount: number
  pipeline: { id: string; name: string }
  stage: { id: string; name: string; type: StageType }
}

type RawDetail = {
  releaseNotes: { id: string; title: string | null; url: string }[]
  issues: {
    nodes: {
      id: string
      identifier: string
      title: string
      url: string
      branchName: string
      team: { key: string }
      state: { name: string; type: string } | null
      assignee: { name: string } | null
    }[]
    pageInfo: { hasNextPage: boolean }
  }
}

export function toRelease(r: RawRelease): Release {
  return {
    id: r.id,
    name: r.name,
    version: r.version,
    url: r.url,
    slugId: r.slugId,
    description: r.description,
    startDate: r.startDate,
    targetDate: r.targetDate,
    startedAt: r.startedAt,
    completedAt: r.completedAt,
    canceledAt: r.canceledAt,
    archivedAt: r.archivedAt,
    updatedAt: r.updatedAt,
    issueCount: r.issueCount,
    pipelineId: r.pipeline.id,
    pipelineName: r.pipeline.name,
    stageId: r.stage.id,
    stageName: r.stage.name,
    stageType: r.stage.type
  }
}
