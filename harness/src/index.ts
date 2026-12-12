/**
 * @caddie/harness — Modular Agent System
 *
 * Public API:
 *   createLauncher() — create an agent launcher bound to a runtime and directories
 *   createRuntime()  — create an agent runtime from config
 *   workspaceDir() — the agent's working directory ($WORKSPACE_DIR or ~/.caddie)
 *   checkPlacement() — may a run execute on this executor class?
 *   createDispatcher() — place a run on its executor and run it there
 *   createRunner()   — execute a dispatched run inside an ephemeral container
 *
 * Types:
 *   AgentConfig, AgentInput, AgentResult
 *   AgentRuntime, AgentRuntimeInput, AgentRuntimeOutput, MCPServerConfig
 *   TriggerContext
 */

// Runtime
export type {
  AgentRuntime,
  AgentRuntimeInput,
  AgentRuntimeOutput,
  AgentRuntimeSession,
  AgentRuntimeSessionInput,
  MCPServerConfig,
  MCPStdioServerConfig,
  MCPHttpServerConfig,
  SessionExitReason,
  SessionCloseOpts,
} from "./runtime/types.js";
export { isHttpServer } from "./runtime/types.js";
export { ClaudeCodeStreamSession } from "./runtime/claude-code-session.js";
export {
  ClaudeCodeRuntime,
  DEFAULT_IDLE_TIMEOUT_MS as DEFAULT_SESSION_IDLE_MS,
  // The hard timeout a run is given. Re-exported because callers that *await* a
  // run need a deadline that outlasts it — see portal/lib/gmail/poll-health.ts.
  DEFAULT_TIMEOUT_MS as DEFAULT_AGENT_TIMEOUT_MS,
  type ClaudeCodeRuntimeOptions,
} from "./runtime/claude-code.js";
export {
  OpenCodeRuntime,
  OpenCodePolicyError,
  type OpenCodeRuntimeOptions,
} from "./runtime/opencode.js";
export { createRuntime, type RuntimeConfig } from "./runtime/factory.js";

// Agent
export type {
  AgentConfig,
  AgentProfile,
  AgentInput,
  AgentResult,
  TrustTier,
  Grant,
  RunIdentity,
  InboundAttachment,
  RunInterruption,
} from "./agent/types.js";
export { DEFAULT_GRANT } from "./agent/types.js";
export type { RuntimeFactory } from "./runtime/types.js";
export {
  createLauncher,
  resolveProfileCapabilities,
  DEFAULT_MAX_TURNS,
  PERSONA_FILE,
  SYSTEM_FILE,
  type LauncherConfig,
  type LaunchedSession,
  type SessionOpts,
  type PreparedRun,
} from "./agent/launcher.js";

// Workspace
export { workspaceDir } from "./workspace.js";

// Capability
export {
  resolveCapabilities,
  type ResolveResult,
  type CapabilityDefinition,
} from "./capability/mcp-resolver.js";

// Executor classes + placement (the persistent/ephemeral split; docs/EXECUTORS.md)
export {
  DEFAULT_EXECUTOR,
  EXECUTOR_CLASSES,
  REQUIREMENT_DESCRIPTIONS,
  type ExecutorClass,
  type CapabilityRequirement,
} from "./executor/types.js";
export {
  checkPlacement,
  describePlacementRefusal,
  provides,
  type PlacementResult,
  type PlacementQuery,
  type UnmetRequirement,
  type UnproxyableCapability,
} from "./executor/placement.js";
export {
  loadSecretPolicy,
  loadAgentSecrets,
  harnessOwnedNames,
  HARNESS_OWNED_FLOOR,
  provisionRunEnv,
  secretScope,
  hostOnlyRefs,
  declaredEnvRefs,
  DENY_ALL_POLICY,
  SECRET_POLICY_FILE,
  SECRETS_FILE,
  type SecretPolicy,
  type SecretScope,
  type ProvisionedEnv,
} from "./executor/secrets.js";
export {
  createDispatcher,
  effectiveExecutor,
  type RunDispatcher,
  type DispatchConfig,
} from "./executor/dispatch.js";
export {
  createRemoteDispatcher,
  discardLaneState,
  laneName,
  type DiscardLaneStateOutcome,
  type RemoteDispatcherConfig,
} from "./executor/remote.js";
export {
  createRunner,
  materializeEnv,
  type Runner,
  type RunnerConfig,
} from "./executor/runner.js";
// A container told to shut down mid-turn: stop, save the branch, say so.
export {
  RUNNER_REDEPLOY,
  describeInterruption,
} from "./executor/interruption.js";
// A lane's disk, cached in R2 across container sleeps (MAT-194).
export {
  laneStateHooks,
  saveLaneState,
  restoreLaneState,
  LANE_STATE_URL_ENV,
  type LaneStateHooks,
  type LaneStateOptions,
} from "./executor/lane-state.js";
export {
  installGracefulShutdown,
  type GracefulShutdownConfig,
} from "./executor/shutdown.js";
export {
  exportSession,
  hasTranscript,
  restoreSession,
  transcriptPath,
  projectDirFor,
  type SessionTranscript,
} from "./executor/transcript.js";
// This turn's inbound files, carried to a container that cannot see the disk
// they were downloaded to.
export {
  collectAttachments,
  materializeAttachments,
  describeMissingAttachments,
  rewriteAttachmentPaths,
  placementFor,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_BYTES,
  type WireAttachment,
  type MaterializedAttachments,
} from "./executor/attachments.js";
export {
  serializeInput,
  reviveInput,
  BROKERED_REPLY_TARGET,
  CONTROL_POLL_HOLD_MS,
  type ControlCall,
  type ControlResult,
  type ControlResultsRequest,
  type RunRequest,
  type RunAccepted,
  type RunStatus,
  type SerializedAgentInput,
} from "./executor/protocol.js";
// The control broker: how a run in a container reaches an API that is
// reachable from the orchestrator only. See MAT-161.
export {
  createControlBroker,
  authorizeControlCall,
  executeControlCall,
  isBrokeredAction,
  BROKERED_ACTIONS,
  type BrokeredAction,
  type BrokerScope,
  type ControlBroker,
} from "./executor/control-broker.js";
export {
  CHECK_KINDS,
  loadOrchestratorCheckConfig,
  needsApproval as orchestratorCheckNeedsApproval,
  validateCheckRequest,
  type CheckKind,
  type CheckRequest,
  type OrchestratorCheckConfig,
} from "./executor/orchestrator-check.js";

// The MCP proxy: how a cloud run reaches the MCP servers mounted on the
// orchestrator, gated by a per-profile declaration that defaults to none.
// See MAT-170.
export {
  createMcpProxyHost,
  executeProxyCall,
  resolveProxyCapabilities,
  withProxyStub,
  isMcpProxyAction,
  isProxyableName,
  proxiedToolName,
  splitProxiedToolName,
  MCP_PROXY_ACTIONS,
  MCP_PROXY_CAPABILITY,
  PROXY_NAME_SEPARATOR,
  UNAVAILABLE_TOOL,
  type McpProxyAction,
  type McpProxyHost,
  type McpProxyHostConfig,
  type McpProxySession,
  type ProxiedTool,
  type ProxyClient,
  type ProxyClientFactory,
} from "./executor/mcp-proxy.js";

// Previews: the runner owns a coding session's app process and registers its
// port with the executor Worker, which serves it at a private URL. MAT-179.
export {
  createPreviewManager,
  previewEnv,
  validPreviewPort as validPreviewPortForRunner,
  tcpListening,
  PREVIEW_CONTROL_URL,
  RESERVED_PREVIEW_PORTS,
  DEFAULT_READY_TIMEOUT_MS as DEFAULT_PREVIEW_READY_TIMEOUT_MS,
  DEV_ENV_SECRETS_FILE,
  type PreviewSecrets,
  type ExposePreviewRequest,
  type ExposeResult,
  type PreviewInfo,
  type PreviewManager,
  type PreviewManagerConfig,
  type PreviewRegistration,
} from "./executor/preview.js";

// Permission policy (single source of truth: harness/permissions.json)
export {
  loadPermissions,
  isAllowed,
  filterCapabilitiesByPolicy,
  resolveGrant,
  BASE_TOOLS_KEY,
  type PermissionPolicy,
  type CapabilityFilterResult,
} from "./policy/permissions.js";

// Command policy (what a run's Bash tool may actually run, given its grant)
export {
  commandPolicyFor,
  bashRule,
  parseBashRule,
  CREDENTIAL_DENY,
  INFRA_MUTATION,
  INFRA_READ,
  type CommandPolicy,
  type PermissionMode,
} from "./policy/command-policy.js";

// Resolver
export type {
  ResolverDefinition,
  ResolverModule,
  ResolverConfig,
} from "./resolver/types.js";
export { runResolvers } from "./resolver/runner.js";

// Team roster (who this instance serves — owned by the portal, passed in)
export {
  teamMemberId,
  teamOwner,
  teamMember,
  teamMemberLabel,
  teamLookup,
  type TeamMember,
} from "./team/roster.js";

// Trigger
export type { TriggerContext } from "./trigger/types.js";
