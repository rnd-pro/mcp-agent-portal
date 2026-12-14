// Browser globals that web/ publishes for embedders and tests.

interface PortalProjectRuntimeApi {
  getProject(projectId?: string | null): unknown;
  applyTransaction(projectId: string | null, transaction: unknown): unknown;
}

interface Window {
  agentPortalProjectRuntime?: PortalProjectRuntimeApi;
}
