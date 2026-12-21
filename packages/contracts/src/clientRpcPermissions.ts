import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthComputeAdminScope,
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
} from "./auth.ts";
import {
  EditPredictionPrepareInput,
  EditPredictionResolveScopeInput,
  EditPredictionStatusInput,
} from "./editPrediction.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import { ComputeDispatchInput, computeSandboxPermission } from "./computeOperation.ts";
import { ComputeGrantInput, ComputeCaptureInput, ComputeOffloadInput } from "./computeRpc.ts";
import type { ComputeSandboxPermission } from "./compute.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.computeBinding]: AuthOrchestrationReadScope,
  [WS_METHODS.computeList]: AuthOrchestrationReadScope,
  [WS_METHODS.computePlace]: AuthOrchestrationOperateScope,
  [WS_METHODS.computeBind]: AuthOrchestrationOperateScope,
  [WS_METHODS.computeUnbind]: AuthOrchestrationOperateScope,
  [WS_METHODS.computeGrant]: AuthComputeAdminScope,
  [WS_METHODS.computeGrants]: AuthComputeAdminScope,
  [WS_METHODS.computeRevoke]: AuthComputeAdminScope,
  [WS_METHODS.computeSetBudget]: AuthComputeAdminScope,
  [WS_METHODS.computeConfigureAdapter]: AuthComputeAdminScope,
  [WS_METHODS.computeInventory]: AuthComputeAdminScope,
  [WS_METHODS.computeSubscribeInventory]: AuthComputeAdminScope,
  [WS_METHODS.computeCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.computeLease]: AuthOrchestrationOperateScope,
  [WS_METHODS.computeRelease]: AuthOrchestrationOperateScope,
  [WS_METHODS.computeStop]: AuthOrchestrationOperateScope,
  [WS_METHODS.computeDispatch]: AuthOrchestrationReadScope,
  [WS_METHODS.computeJob]: AuthOrchestrationReadScope,
  [WS_METHODS.computeCancel]: AuthTerminalOperateScope,
  [WS_METHODS.computeTerminal]: AuthTerminalOperateScope,
  [WS_METHODS.computeJobEvents]: AuthTerminalReadScope,
  [WS_METHODS.computeCapture]: AuthOrchestrationOperateScope,
  [WS_METHODS.computeSnapshot]: AuthFilesystemReadScope,
  [WS_METHODS.computeOffload]: AuthTerminalOperateScope,
  [WS_METHODS.computeReplace]: AuthOrchestrationOperateScope,
  [WS_METHODS.computeRunRecord]: AuthOrchestrationReadScope,
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignOut]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  // Stopping a site signals its processes or runs its stop command, as stopping a server does.
  [WS_METHODS.servedSitesStop]: AuthTerminalOperateScope,
  [WS_METHODS.servedSitesDismiss]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  // Signals any process on the host (pid and start time rechecked server-side).
  [WS_METHODS.serverSignalProcess]: AuthEnvironmentMaintainScope,
  // Releasing a claim changes which thread a process counts toward, and what load pause may stop.
  [WS_METHODS.machineClaimsRelease]: AuthEnvironmentMaintainScope,
  [WS_METHODS.machineNodePower]: AuthEnvironmentMaintainScope,
  // The check spends the stored API token.
  [WS_METHODS.serverCheckBrowserRun]: AuthSettingsWriteScope,
  // Downloads and installs a language server binary on the host, as a settings change can.
  [WS_METHODS.codeIntelInstallServer]: AuthSettingsWriteScope,
  // A prediction offers edits and sends the caller's unsaved text to a model: write scope.
  [WS_METHODS.editPredictionPrepare]: AuthFilesystemWriteScope,
  [WS_METHODS.editPredictionPredict]: AuthFilesystemWriteScope,
  [WS_METHODS.editPredictionResolveScope]: AuthFilesystemWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesComment]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesReact]: AuthSourceControlWriteScope,
  // A tracker credential and a project's binding are settings, saved under the same grant.
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsRecordSnooze]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveWorkspace]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlStar]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  // The server runs an approved layout command: approving one is running code there, as a terminal does.
  [WS_METHODS.workspaceApproveLayoutCommands]: AuthTerminalOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  // An answer, a resume and a cancel each decide what a run's agents do next.
  [WS_METHODS.workflowsAnswer]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsCancel]: AuthOrchestrationOperateScope,
  // The server runs this file: saving it is running code there, as a terminal does.
  [WS_METHODS.workflowsSaveDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsDeleteDefinition]: AuthTerminalOperateScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  // A guest link hands thread access to someone outside, like a pairing link.
  [WS_METHODS.guestShareCreate]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  // Moving a thread ends its work here and starts it on the linked environment.
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
  // Send stores and sends a report from a thread's turn: the bar of running that thread.
  [WS_METHODS.agentFeedbackAnswerRequest]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePredictionStatus = Schema.decodeUnknownSync(Schema.toType(EditPredictionStatusInput));
const decodePredictionPrepare = Schema.decodeUnknownSync(Schema.toType(EditPredictionPrepareInput));
const decodeResolveScope = Schema.decodeUnknownSync(Schema.toType(EditPredictionResolveScopeInput));
const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);
const decodeComputeDispatch = Schema.decodeUnknownSync(Schema.toType(ComputeDispatchInput));
const decodeComputeGrant = Schema.decodeUnknownSync(Schema.toType(ComputeGrantInput));
const decodeComputeCapture = Schema.decodeUnknownSync(Schema.toType(ComputeCaptureInput));
const decodeComputeOffload = Schema.decodeUnknownSync(Schema.toType(ComputeOffloadInput));

const computeOperationScopes = {
  read: [AuthFilesystemReadScope],
  skills: [AuthFilesystemReadScope],
  write: [AuthFilesystemWriteScope],
  git: [AuthSourceControlWriteScope, AuthTerminalOperateScope],
  exec: [AuthTerminalOperateScope],
  terminal: [AuthTerminalOperateScope],
  service: [AuthTerminalOperateScope],
  preview: [AuthPreviewOperateScope],
  bind: [AuthOrchestrationOperateScope, AuthFilesystemReadScope],
  lease: [AuthOrchestrationOperateScope],
  stop: [AuthOrchestrationOperateScope],
  capture: [AuthOrchestrationOperateScope, AuthFilesystemReadScope],
  offload: [AuthOrchestrationOperateScope, AuthTerminalOperateScope, AuthFilesystemReadScope],
  replace: [AuthOrchestrationOperateScope, AuthFilesystemReadScope, AuthFilesystemWriteScope],
} as const satisfies Record<ComputeSandboxPermission, readonly AuthEnvironmentScope[]>;

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  switch (method) {
    case WS_METHODS.computeInventory:
    case WS_METHODS.computeSubscribeInventory:
    case WS_METHODS.computeGrants:
      return [AuthComputeAdminScope, AuthOrchestrationReadScope];
    case WS_METHODS.computeRevoke:
      return [AuthComputeAdminScope, AuthAccessWriteScope];
    case WS_METHODS.computeConfigureAdapter:
    case WS_METHODS.computeSetBudget:
      return [AuthComputeAdminScope, AuthSettingsWriteScope];
    case WS_METHODS.computeGrant: {
      const scopes = new Set<AuthEnvironmentScope>([AuthComputeAdminScope, AuthAccessWriteScope]);
      if (input !== undefined) {
        const { scope } = decodeComputeGrant(input);
        if (scope.kind === "create") scopes.add(AuthOrchestrationOperateScope);
        else
          for (const op of scope.operations) {
            for (const permission of computeOperationScopes[op]) scopes.add(permission);
          }
      }
      return [...scopes];
    }
    case WS_METHODS.computeDispatch:
      if (input !== undefined) {
        const { operation } = decodeComputeDispatch(input);
        return [
          AuthOrchestrationReadScope,
          ...computeOperationScopes[computeSandboxPermission(operation)],
        ];
      }
      break;
    case WS_METHODS.computeCapture:
      return input !== undefined && decodeComputeCapture(input).exceptions !== undefined
        ? [...computeOperationScopes.capture, AuthFilesystemWriteScope]
        : computeOperationScopes.capture;
    case WS_METHODS.computeBind:
      return computeOperationScopes.bind;
    case WS_METHODS.computeReplace:
      return computeOperationScopes.replace;
    case WS_METHODS.computeOffload:
      return input !== undefined && decodeComputeOffload(input).operation.kind === "git"
        ? [...computeOperationScopes.offload, AuthSourceControlWriteScope]
        : computeOperationScopes.offload;
    case WS_METHODS.computeSnapshot:
      return [AuthOrchestrationReadScope, AuthFilesystemReadScope];
    case WS_METHODS.computeJobEvents:
      return [AuthOrchestrationReadScope, AuthTerminalReadScope];
    case WS_METHODS.computeTerminal:
    case WS_METHODS.computeCancel:
      return [AuthOrchestrationReadScope, AuthTerminalOperateScope];
  }
  // Whole files of a turn's diff: the thread's diff and file contents, so both grants.
  if (method === ORCHESTRATION_V2_WS_METHODS.getTurnDiffFileContents)
    return [AuthOrchestrationReadScope, AuthFilesystemReadScope];
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (
      payload.threadId !== undefined &&
      (payload.action === "create_pr" || payload.action === "commit_push_pr")
    )
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  // Ending the backoff changes it for every client of this server, as a prediction would.
  if (
    method === WS_METHODS.editPredictionStatus &&
    input !== undefined &&
    decodePredictionStatus(input).retryNow === true
  )
    return [AuthFilesystemWriteScope];
  // The thread's last messages go into the prompt: reading them takes the thread grant too.
  if (
    input !== undefined &&
    ((method === WS_METHODS.editPredictionPrepare &&
      decodePredictionPrepare(input).threadId !== undefined) ||
      (method === WS_METHODS.editPredictionResolveScope &&
        decodeResolveScope(input).threadId !== undefined))
  )
    return [AuthFilesystemWriteScope, AuthOrchestrationReadScope];
  // Handing out access takes holding it: the caller gets back a credential it can spend itself.
  if (method === WS_METHODS.peerLinksPairLink && input !== undefined) {
    const held = mcpClientScopes(decodeLinkPairing(input).access);
    return [AuthAccessWriteScope, ...held];
  }
  if (method === WS_METHODS.machineNodePower) {
    return [AuthEnvironmentMaintainScope, AuthOrchestrationReadScope];
  }
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
