import * as Record from "effect/Record";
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
import { ComputeAnswerMachineInput, ComputeGrantInput, ComputeCaptureInput } from "./computeRpc.ts";
import { COMPUTE_LEVEL_OPERATIONS, type ComputeSandboxPermission } from "./compute.ts";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
} from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";

type ComputeScopes = readonly [AuthEnvironmentScope, ...AuthEnvironmentScope[]];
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
} as const satisfies { readonly [P in ComputeSandboxPermission]: ComputeScopes };

/** Every scope a compute call needs, first to report first. Some inputs add more below. */
const computeRpcScopes = {
  [WS_METHODS.computeBinding]: [AuthOrchestrationReadScope],
  [WS_METHODS.computeThreadStart]: [AuthOrchestrationReadScope],
  [WS_METHODS.computeStartMachines]: [AuthComputeAdminScope, AuthOrchestrationReadScope],
  [WS_METHODS.computeList]: [AuthOrchestrationReadScope],
  [WS_METHODS.computeBind]: computeOperationScopes.bind,
  [WS_METHODS.computeUnbind]: [AuthOrchestrationOperateScope],
  [WS_METHODS.computeReturn]: [
    AuthSourceControlWriteScope,
    AuthOrchestrationOperateScope,
    AuthFilesystemReadScope,
  ],
  [WS_METHODS.computeGrant]: [AuthComputeAdminScope, AuthAccessWriteScope],
  [WS_METHODS.computeGrants]: [AuthComputeAdminScope, AuthOrchestrationReadScope],
  [WS_METHODS.computeRevoke]: [AuthComputeAdminScope, AuthAccessWriteScope],
  [WS_METHODS.computeAnswerMachine]: [AuthOrchestrationOperateScope],
  [WS_METHODS.computeSetBudget]: [AuthComputeAdminScope, AuthSettingsWriteScope],
  [WS_METHODS.computeConfigureAdapter]: [AuthComputeAdminScope, AuthSettingsWriteScope],
  [WS_METHODS.computeSubscribeInventory]: [AuthComputeAdminScope, AuthOrchestrationReadScope],
  // Without the administrator's scope it leaves out money and accounts.
  [WS_METHODS.computeSubscribeProviders]: [AuthOrchestrationReadScope],
  [WS_METHODS.computeTestProvider]: [AuthComputeAdminScope, AuthSettingsWriteScope],
  [WS_METHODS.computeSaveProvider]: [AuthComputeAdminScope, AuthSettingsWriteScope],
  [WS_METHODS.computeSetUpProvider]: [AuthComputeAdminScope, AuthSettingsWriteScope],
  [WS_METHODS.computeCancelSetUp]: [AuthComputeAdminScope, AuthSettingsWriteScope],
  [WS_METHODS.computeRemoveProvider]: [
    AuthComputeAdminScope,
    AuthSettingsWriteScope,
    AuthOrchestrationOperateScope,
  ],
  [WS_METHODS.computeOrderProviders]: [AuthComputeAdminScope, AuthSettingsWriteScope],
  [WS_METHODS.computeAllowLink]: [AuthComputeAdminScope, AuthSettingsWriteScope],
  [WS_METHODS.computeSubscribeSandboxes]: [
    AuthOrchestrationOperateScope,
    AuthOrchestrationReadScope,
  ],
  [WS_METHODS.computeCreate]: [AuthOrchestrationOperateScope],
  [WS_METHODS.computeLease]: [AuthOrchestrationOperateScope],
  [WS_METHODS.computeRelease]: [AuthOrchestrationOperateScope],
  [WS_METHODS.computeStop]: [AuthOrchestrationOperateScope],
  [WS_METHODS.computeStopSandbox]: [AuthComputeAdminScope, AuthOrchestrationOperateScope],
  [WS_METHODS.computeDispatch]: [AuthOrchestrationReadScope],
  [WS_METHODS.computeCapture]: computeOperationScopes.capture,
  [WS_METHODS.computeCommits]: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
  [WS_METHODS.computeBringCommits]: [
    AuthSourceControlWriteScope,
    AuthOrchestrationOperateScope,
    AuthFilesystemReadScope,
  ],
  [WS_METHODS.computeSnapshot]: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
  [WS_METHODS.computeFiles]: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
  [WS_METHODS.computeFile]: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
  [WS_METHODS.computeChanges]: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
  [WS_METHODS.computeSearchFiles]: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
  [WS_METHODS.computeCommitChanges]: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
  [WS_METHODS.computeRun]: [AuthOrchestrationOperateScope],
  [WS_METHODS.computeReplace]: computeOperationScopes.replace,
  [WS_METHODS.computeMove]: computeOperationScopes.replace,
  [WS_METHODS.computeSwitch]: computeOperationScopes.replace,
  [WS_METHODS.computeElsewherePlaces]: [AuthOrchestrationReadScope],
  [WS_METHODS.computeRunElsewhere]: computeOperationScopes.offload,
  [WS_METHODS.computeStopElsewhere]: [AuthOrchestrationOperateScope, AuthTerminalOperateScope],
} as const satisfies { readonly [M in `compute.${string}`]: ComputeScopes };

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  ...Record.map(computeRpcScopes, ([scope]) => scope),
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
  [WS_METHODS.servedSitesTakeDown]: AuthTerminalOperateScope,
  [WS_METHODS.mailboxDone]: AuthOrchestrationOperateScope,
  [WS_METHODS.mailboxReply]: AuthOrchestrationOperateScope,
  [WS_METHODS.mailboxSaveDraft]: AuthOrchestrationOperateScope,
  [WS_METHODS.mailboxDraftVerdict]: AuthOrchestrationOperateScope,
  [WS_METHODS.mailboxDelay]: AuthOrchestrationOperateScope,
  [WS_METHODS.mailboxUndo]: AuthOrchestrationOperateScope,
  [WS_METHODS.mailboxAddFile]: AuthOrchestrationOperateScope,
  [WS_METHODS.mailboxOpened]: AuthOrchestrationOperateScope,
  [WS_METHODS.mailboxLeft]: AuthOrchestrationOperateScope,
  [WS_METHODS.mailboxRegisterDevice]: AuthOrchestrationOperateScope,
  [WS_METHODS.mailboxDesktopPresence]: AuthOrchestrationOperateScope,
  [WS_METHODS.mailboxSetDeviceEnabled]: AuthSettingsWriteScope,
  [WS_METHODS.mailboxRemoveDevice]: AuthSettingsWriteScope,
  [WS_METHODS.mailboxSetApnsKey]: AuthAccessWriteScope,
  [WS_METHODS.mailboxPushSubscribe]: AuthOrchestrationOperateScope,
  [WS_METHODS.mailboxPushUnsubscribe]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  // Signals any process on the host (pid and start time rechecked server-side).
  [WS_METHODS.serverSignalProcess]: AuthEnvironmentMaintainScope,
  // Releasing a claim changes which thread a process counts toward, and what load pause may stop.
  [WS_METHODS.machineClaimsRelease]: AuthEnvironmentMaintainScope,
  // The check spends the stored API token.
  [WS_METHODS.serverCheckBrowserRun]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckGatewayBudget]: AuthProvidersManageScope,
  // Downloads and installs a language server binary on the host, as a settings change can.
  [WS_METHODS.codeIntelInstallServer]: AuthSettingsWriteScope,
  // A prediction offers edits and sends the caller's unsaved text to a model: write scope.
  [WS_METHODS.editPredictionPrepare]: AuthFilesystemWriteScope,
  [WS_METHODS.editPredictionPredict]: AuthFilesystemWriteScope,
  [WS_METHODS.editPredictionResolveScope]: AuthFilesystemWriteScope,
  [WS_METHODS.serverRemoveThreadRecord]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // The agent's commands can read the stored key, as they can read what a sent message names.
  [WS_METHODS.secretsStorePasted]: AuthOrchestrationOperateScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.serverCheckProviderOutages]: AuthOrchestrationOperateScope,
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
  [WS_METHODS.threadBudgetSet]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadBudgetClear]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadBudgetGoOn]: AuthOrchestrationOperateScope,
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
  [WS_METHODS.fireSend]: AuthOrchestrationOperateScope,
  [WS_METHODS.fireMove]: AuthOrchestrationOperateScope,
  [WS_METHODS.fireRemind]: AuthOrchestrationOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsApplyEdits]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.sendQuickAction]: AuthOrchestrationOperateScope,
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
  [WS_METHODS.identityGetRoster]: AuthOrchestrationReadScope,
  [WS_METHODS.identitySubscribeRoster]: AuthOrchestrationReadScope,
  [WS_METHODS.identityPinFirst]: AuthAccessWriteScope,
  [WS_METHODS.identityAppendRosterEntry]: AuthOrchestrationOperateScope,
  [WS_METHODS.identitySyncRoster]: AuthOrchestrationOperateScope,
  [WS_METHODS.identityFetchGitHubKeys]: AuthOrchestrationReadScope,
  [WS_METHODS.identityCheckGitHubKey]: AuthOrchestrationReadScope,
  [WS_METHODS.identityResolveQuote]: AuthOrchestrationReadScope,
  [WS_METHODS.identityGetSignedBlock]: AuthOrchestrationReadScope,
  [WS_METHODS.identityRecordOverride]: AuthOrchestrationOperateScope,
  [WS_METHODS.identityGetOverrides]: AuthOrchestrationReadScope,
  [WS_METHODS.identityOverrideHolders]: AuthOrchestrationReadScope,
  [WS_METHODS.identityNotifyOverride]: AuthOrchestrationOperateScope,
  [WS_METHODS.identitySyncOverrides]: AuthOrchestrationOperateScope,
  [WS_METHODS.identitySubscribeOverrides]: AuthOrchestrationReadScope,
  [WS_METHODS.identityListUnsignedMessages]: AuthOrchestrationReadScope,
  [WS_METHODS.identityGetConfirmPayload]: AuthOrchestrationReadScope,
  [WS_METHODS.identityConfirmMessage]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePredictionStatus = Schema.decodeUnknownSync(Schema.toType(EditPredictionStatusInput));
const decodePredictionPrepare = Schema.decodeUnknownSync(Schema.toType(EditPredictionPrepareInput));
const decodeResolveScope = Schema.decodeUnknownSync(Schema.toType(EditPredictionResolveScopeInput));
const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);
const decodeComputeDispatch = Schema.decodeUnknownSync(Schema.toType(ComputeDispatchInput));
const decodeAnswerMachine = Schema.decodeUnknownSync(Schema.toType(ComputeAnswerMachineInput));
const decodeComputeGrant = Schema.decodeUnknownSync(Schema.toType(ComputeGrantInput));
const decodeComputeCapture = Schema.decodeUnknownSync(Schema.toType(ComputeCaptureInput));

/** What the holder of a grant can do, whatever `operations` says beside `deploy`. */
const grantedOperations = (scope: Exclude<ComputeGrantInput["scope"], { kind: "create" }>) => {
  if (scope.kind !== "raw" || !scope.deploy) return scope.operations;
  return scope.deploy.command === undefined ? (["write"] as const) : (["write", "exec"] as const);
};

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  switch (input === undefined ? undefined : method) {
    case WS_METHODS.computeGrant: {
      const { scope } = decodeComputeGrant(input);
      return [
        ...new Set([
          ...computeRpcScopes[WS_METHODS.computeGrant],
          ...(scope.kind === "create"
            ? [AuthOrchestrationOperateScope]
            : grantedOperations(scope).flatMap((op) => computeOperationScopes[op])),
        ]),
      ];
    }
    case WS_METHODS.computeAnswerMachine:
      if (decodeAnswerMachine(input).answer === "allow")
        return [...computeRpcScopes[WS_METHODS.computeGrant], AuthOrchestrationOperateScope];
      break;
    case ORCHESTRATION_V2_WS_METHODS.launchThread: {
      const { machineAccess } = input as OrchestrationV2ThreadLaunchInput;
      if (!machineAccess) break;
      return [
        AuthOrchestrationOperateScope,
        ...computeRpcScopes[WS_METHODS.computeGrant],
        ...COMPUTE_LEVEL_OPERATIONS[machineAccess.level].flatMap(
          (op) => computeOperationScopes[op],
        ),
      ];
    }
    case WS_METHODS.computeDispatch: {
      const permission = computeSandboxPermission(decodeComputeDispatch(input).operation);
      return [AuthOrchestrationReadScope, ...computeOperationScopes[permission]];
    }
    case WS_METHODS.computeCapture:
      if (decodeComputeCapture(input).exceptions !== undefined)
        return [...computeOperationScopes.capture, AuthFilesystemWriteScope];
      break;
  }
  if (Object.hasOwn(computeRpcScopes, method))
    return computeRpcScopes[method as keyof typeof computeRpcScopes];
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
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  if (method === WS_METHODS.mailboxSetApnsKey) {
    return [AuthAccessWriteScope, AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
