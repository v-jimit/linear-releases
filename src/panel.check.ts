// `orca plugin check` renders the panel once per scenario, with the worker on a fresh host.
// The seeded mirror stands in for a pull from Linear; no scenario reaches the network.
import { defineCheck } from 'orca/testing'

const stages = [
  { id: 's-planned', name: 'Planned', type: 'planned', color: '#999', position: 0 },
  { id: 's-started', name: 'In Progress', type: 'started', color: '#fc0', position: 1 },
  { id: 's-done', name: 'Released', type: 'completed', color: '#56d', position: 2 }
]
const base = {
  version: null, slugId: 'x', pipelineId: 'p1', pipelineName: 'Web App', startDate: null,
  startedAt: null, completedAt: null, canceledAt: null, archivedAt: null, updatedAt: '2026-12-19T00:00:00.000Z'
}
const mirror = {
  pipelines: [{ id: 'p1', name: 'Web App', type: 'scheduled', isProduction: true, url: '', stages }],
  lastSyncAt: Date.parse('2026-12-19T10:00:00Z'),
  lastFullSyncAt: Date.parse('2026-12-19T10:00:00Z'),
  cursor: '2026-12-19T00:00:00.000Z',
  remote: {
    r1: { ...base, id: 'r1', name: 'Dashboard 2.0', url: 'https://linear.app', stageId: 's-started', stageName: 'In Progress', stageType: 'started', targetDate: '2027-01-05', description: 'Roll out the new dashboard.', issueCount: 49 },
    r2: { ...base, id: 'r2', name: 'Mobile 3.4', url: 'https://linear.app', stageId: 's-planned', stageName: 'Planned', stageType: 'planned', targetDate: null, description: null, issueCount: 9 },
    r3: { ...base, id: 'r3', name: 'API v2', url: 'https://linear.app', stageId: 's-done', stageName: 'Released', stageType: 'completed', targetDate: '2026-12-10', description: null, issueCount: 5, completedAt: '2026-12-10T18:00:00.000Z' }
  }
}

export default defineCheck({
  notConnected: {},
  releases: {
    secrets: { linearApiKey: 'lin_api_check' },
    storage: { mirror, viewer: { name: 'Ada', organization: 'Acme' } },
    settings: { pollSeconds: 3600, pipelines: '' }
  },
  conflict: {
    secrets: { linearApiKey: 'lin_api_check' },
    storage: {
      mirror,
      viewer: { name: 'Ada', organization: 'Acme' },
      conflicts: [{ id: 'c1', releaseId: 'r1', releaseName: 'Dashboard 2.0', field: 'targetDate', mine: '2027-01-12', theirs: '2027-02-01', at: 0 }]
    },
    settings: { pollSeconds: 3600, pipelines: '' }
  }
})
