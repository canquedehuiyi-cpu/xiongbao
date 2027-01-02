import type { AbstractAgent } from "@ag-ui/client";
import { toolSegmentsFor, turnTimeoutFor } from "@xiongbao/toolkit/limits";
import { verifyPassword } from "better-auth/crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { computerGuidance } from "../../shared/bot-prompt";
import { commandTimeoutMs } from "../../shared/computer-tool-words";
import { computerCalled } from "../../shared/device-name";
import { hardModelOf } from "../../shared/hard-model";
import { lightModelOf } from "../../shared/light-model";
import { isOwnersMachineTool } from "../../shared/local-tools";
import { modelPickRef } from "../../shared/model-pick";
import { workOwner } from "../../shared/work-owner";
import { createActivityStore } from "./activity/activity";
import {
  auditRoutineStore,
  enterpriseControls,
  guardDeliveryStore,
  guardHostAccess,
  headlessTurnRefusal,
  installEnterpriseControls,
  modelNamedIn,
  proactiveAdmin,
  summaryCallRefusal,
} from "./admin/controls";
import { createEnterpriseStore, fixSettings } from "./admin/settings-store";
import {
  createDroppedTurnNotices,
  dropTurnsOfOthers,
  endFollowedCard,
  takeBackAcpTurns,
} from "./agents/acp/account-cut";
import {
  type AcpTurnStarter,
  acpPermissionRequestOf,
  createAcpGroupTurn,
  createAcpSessionHints,
  createAcpTurnStarter,
  deviceAcpRuntime,
  routeExternalTurns,
  useDeviceAcp,
} from "./agents/acp/agent";
import { type CloudComputers, createCloudLink } from "./agents/acp/cloud-link";
import { createAcpContextLoader } from "./agents/acp/context";
import {
  cancelExternalTurns,
  createAcpDelivery,
  externalTurnWaiting,
} from "./agents/acp/delivery";
import {
  externalEmployeesAmong,
  externalHirerOf,
  isExternalEmployee,
} from "./agents/acp/external";
import {
  closeInterruptedCard,
  closesAbandoned,
  closesTurns,
  createLeftWork,
  endOnCard,
} from "./agents/acp/left-work";
import {
  type AcpPermissionBridge,
  type AcpPermissionBridgeDeps,
  createAcpApprovalHirer,
  createAcpEmployeeLoader,
  createAcpPermissionBridge,
} from "./agents/acp/permissions";
import { createAcpRelay } from "./agents/acp/relay";
import { createExternalAgentRoutes } from "./agents/acp/routes";
import { createAcpTurnStore } from "./agents/acp/turns";
import {
  CoworkerUnavailableError,
  createActorAgentResolver,
} from "./agents/agent-resolver";
import { ownerTenantOfBot, ownerTenantsOfBots } from "./agents/bot-owner";
import { readApprovedRunAssertion } from "./agents/callback-token";
import { canUseComputer, computerAccessCheck } from "./agents/computer-access";
import { wireCoordination } from "./agents/coordination-wiring";
import { createAgentFetch } from "./agents/endpoint";
import { createHandoffDesk } from "./agents/handoff";
import { createLaterAnswers } from "./agents/handoff-home";
import { createHandoffRunner } from "./agents/handoff-runner";
import {
  endWorkUnderWay,
  handedWorkComesBack,
  handedWorkEnds,
  rosterLineFrom,
  sayWhereHopWasAsked,
  sayWhereTurnWasAsked,
  startHandoffDelivery,
} from "./agents/handoff-wiring";
import {
  createHardModelRoutes,
  createHardModelStore,
} from "./agents/hard-model-routes";
import { createHeartbeatRoutes } from "./agents/heartbeat-routes";
import { configureHeavyTaskFacts } from "./agents/heavy-task";
import { runsIsolated } from "./agents/isolation";
import {
  configureBotLifecycle,
  createBotLifecycleStore,
  guardBotTurn,
} from "./agents/lifecycle";
import { createBotReset } from "./agents/lifecycle-reset";
import { lightModelFor } from "./agents/light-model";
import {
  createLightModelRoutes,
  createLightModelStore,
} from "./agents/light-model-routes";
import {
  readAgentModelComputerUrl,
  readAgentModelProxyConfig,
} from "./agents/model-proxy/access";
import { AGENT_MODEL_ROUTE } from "./agents/model-proxy/proxy";
import { createAgentModelService } from "./agents/model-proxy/wiring";
import { readAgentPresence } from "./agents/presence";
import { createAgentProfileStore } from "./agents/profile-store";
import type { AgentActor } from "./agents/profile-types";
import { promptSlimOn } from "./agents/prompt-slim";
import { createPurposeModel } from "./agents/purpose-model";
import { isUnattended, runModeOf } from "./agents/run-mode";
import { createRunSigner } from "./agents/run-signing";
import { runSources } from "./agents/run-source";
import {
  createRuntimeAgentLoader,
  loadDeviceAcpEmployee,
} from "./agents/runtime-agents";
import { slimComputerGuidance } from "./agents/slim-guidance";
import { createSubagents, SUBAGENT_HANDED_BACK } from "./agents/subagent";
import { toolLimitRecorder } from "./agents/tool-limit";
import { toolParameters } from "./agents/tool-parameters";
import { serverTurnAdmission } from "./agents/turn-admission";
import { updatePlanTools } from "./agents/update-plan";
import {
  createWakeUpRunner,
  createWakeUpStore,
  wakeUpTools,
} from "./agents/wake-up";
import { createApp } from "./app";
import { answersInGroup } from "./approvals/answer";
import { createDecisionWaits } from "./approvals/decision-waits";
import { createApprovedActionExecutor } from "./approvals/execute";
import { LEAVE_WITHIN_MS } from "./approvals/lines";
import { createPersonResponseTick } from "./approvals/person-response-sweep";
import {
  createApprovalQuestions,
  type PersonQuestion,
  questionConversationBot,
  withQuestionParking,
} from "./approvals/questions";
import {
  reopenLostAnswer,
  reopenStoppedAnswer,
  reopenStoppedApproval,
  takeBackUndone,
} from "./approvals/reopen";
import { waitForReplyInTranscript } from "./approvals/reply-in-transcript";
import {
  createApprovalResumeTick,
  RESUME_WORKERS,
  WAITING_ACCESS_REVOKED,
} from "./approvals/resume-sweep";
import { loadRuleVocabulary } from "./approvals/rule-vocabulary";
import { outsideRecheck, withoutAsking } from "./approvals/service";
import { createApprovalStore } from "./approvals/store";
import {
  type ApprovalContinuation,
  ApprovalRefusedError,
  DEFAULT_EMPLOYEE_SECURITY,
} from "./approvals/types";
import { createServerApprovalService } from "./approvals/wiring";
import {
  type AuditInitiator,
  auditSink,
  createAgentTrailReader,
  createAuditReader,
  createAuditStore,
  DEPLOYMENT_INITIATOR,
  PERSON_INITIATOR,
  recordAuditEvent,
  recordPersonAuditEvent,
  recordPlatformAuditEvent,
} from "./audit";
import { readAuditVocabulary } from "./audit-ask";
import { startRetentionSweeps } from "./audit-retention";
import { createAuth } from "./auth";
import { createAdminScope } from "./auth/admin-scope";
import {
  createDevRequireUser,
  DEV_ACTOR,
  initializeDevActorUser,
  provisionDevActorTenant,
  seedDevActorRole,
} from "./auth/dev-actor";
import { createDirectoryClaims } from "./auth/directory-claims";
import { bearerJwt, createEntra, withEntraBearer } from "./auth/entra";
import type { AuthService } from "./auth/guards";
import {
  createRequireUser,
  createRoleRepository,
  rolesForRequest,
} from "./auth/guards";
import { createIdentityProviderStore } from "./auth/identity-provider-store";
import { createInvitationStore } from "./auth/invitations";
import { createOrganizationAuth } from "./auth/organization";
import { organizationUserStore } from "./auth/organization-store";
import { openedBeforePutOut } from "./auth/put-out";
import { createRoleOf } from "./auth/role-of";
import {
  checkDatabaseCredential,
  checkServerReadiness,
  createRoleWriterLifecycle,
  createStartupLifecycle,
  reportReadiness,
  resolveRlsEnforcementMode,
} from "./auth/role-writer-lifecycle";
import { initializeRoleWriter, stopRoleWriter } from "./auth/roles";
import { scimStatus } from "./auth/scim";
import {
  createAutomationHookDirectory,
  createAutomationHookRoutes,
} from "./automations/ingress-routes";
import { createAutomationRoutes } from "./automations/routes";
import {
  type AutomationFiring,
  createAutomationStore,
} from "./automations/store";
import {
  AUTOMATION_FIRE_KIND,
  type AutomationEvent,
  dispatchClaimedAutomations,
  offerDueAutomations,
} from "./automations/sweep";
import { createAutomationTargetRegistry } from "./automations/types";
import {
  createWakerAutomationExecutor,
  wakerflowAutomationTarget,
} from "./automations/waker-executor";
import { createAutonomousRoutes } from "./autonomous/routes";
import { createAutonomousStore } from "./autonomous/store";
import {
  avatarSourcesForActor,
  createAvatarSourceRoutes,
  createAvatarSourceStore,
} from "./avatar-sources";
import { englishName, setBrand } from "./brand";
import { originRules } from "./browser/egress";
import {
  loadAttachmentForTurn,
  markAttachmentsSent,
} from "./channels/attachments";
import {
  channelDispatched,
  createChannelDispatch,
  createChannelDispatchRoutes,
  dispatchStillWanted,
} from "./channels/dispatch";
import {
  announceRunNotice,
  announceSessionEnded,
  announceTaskUpdate,
  createChannelEventHub,
  notifyChannelActivity,
  startChannelActivityListener,
} from "./channels/events";
import { createGroupConversations, createGroupStore } from "./channels/group";
import { createGroupRoster } from "./channels/group-roster";
import { createModelChoices } from "./channels/model-choice";
import {
  createNextStepAsk,
  createNextStepRoutes,
  createNextStepService,
  lastTurnOfGroup,
  lastTurnOfMessages,
} from "./channels/next-steps";
import { readAttachmentTools } from "./channels/read-attachment-tool";
import { type ChannelStore, createChannelStore } from "./channels/routes";
import { searchConversationTools } from "./channels/search-conversation-tool";
import { createStallGuard } from "./channels/stall-guard";
import {
  forgetSettledSummaries,
  offerChannelsAwaitingSummary,
  summariseClaimedChannels,
} from "./channels/summary";
import { createTakenCheck, createTakenRoutes } from "./channels/taken";
import { createThreadIdentity } from "./channels/thread-identity";
import { createChannelTitler } from "./channels/titler";
import { headlessComponentCatalog } from "./components/headless";
import { createSandboxedStore } from "./components/sandboxed";
import { createComponentStore } from "./components/store";
import {
  type EndedWait,
  sayWhenFree,
  takeBackWaits,
} from "./computer/account-cut";
import { createArtifactAccessDeps } from "./computer/artifact-access-store";
import {
  botOwnership,
  computerKeyText,
  createComputerSeatResolver,
} from "./computer/computer-key";
import { createComputerGateway } from "./computer/gateway";
import {
  type GitComputer,
  gitTools,
  offeredGitTools,
  showingCommand,
} from "./computer/git-tools";
import { createHeadlessComputerTools } from "./computer/headless-tools";
import { createPageFrameStore } from "./computer/page-frames";
import { startPolicyListener } from "./computer/policy-listener";
import { withPolicyPushOnWake } from "./computer/policy-network";
import {
  createPolicyStore,
  DEFAULT_ACTION_POLICY,
} from "./computer/policy-store";
import {
  createComputerProvider,
  describeComputerIsolation,
} from "./computer/provider";
import { createRunnerTransport } from "./computer/runner-transport";
import { createSnapshotStore } from "./computer/snapshot-store";
import { configureTurnArtifacts } from "./computer/turn-artifacts";
import { createComputerToolsForTurn } from "./computer/turn-tools";
import {
  configureComputerWaits,
  createComputerWaitStore,
  createComputerWaitSweep,
  HANDOFF_WAIT_MS,
  MAX_RESUME_ATTEMPTS,
  WAIT_POLL_MS,
  WAIT_SWEEP_MS,
} from "./computer/waits";
import { configuredAuthProviders, loadConfig } from "./config";
import { createContentAccess } from "./content/access";
import { createContentServer } from "./content/server";
import {
  chooseOpenAIApi,
  deploymentModel,
  isAskedRun,
  type LoadCurrentProject,
  mountCopilotRuntime,
  normalizeModelBaseUrls,
  runtimeModelForEnvironment,
  type ToolSelection,
} from "./copilot";
import {
  createCredentialAdminService,
  createCredentialStore,
  resolveModelApiKey,
} from "./credentials";
import { createDatabase } from "./db/client";
import { reasonWithoutStatement } from "./db/query-failure";
import { ROLE_FACTS_SQL } from "./db/rls-role";
import {
  agents,
  intelligenceChannelMappings,
  modelTokenCalls,
  users,
} from "./db/schema";
import { createCardActionSigner } from "./delivery/cards";
import type { ChatCardBuilder } from "./delivery/chat-app/engine";
import { createChatStop } from "./delivery/chat-stop";
import { IM_COALESCE } from "./delivery/coalesce";
import {
  createDingTalkClient,
  parseDingTalkSecretPayload,
} from "./delivery/dingtalk/client";
import { dingtalkEnabled } from "./delivery/dingtalk/config";
import { createDingTalkInbound } from "./delivery/dingtalk/inbound";
import { createDingTalkTransport } from "./delivery/dingtalk/transport";
import { createDingTalkWsRunner } from "./delivery/dingtalk/ws";
import { createFeishuClient } from "./delivery/feishu/client";
import { feishuEnabled } from "./delivery/feishu/config";
import {
  createFeishuInbound,
  type FeishuCardBuilder,
} from "./delivery/feishu/inbound";
import { createChatAppStore } from "./delivery/feishu/store";
import { createFeishuTransport } from "./delivery/feishu/transport";
import { createFeishuWsRunner } from "./delivery/feishu/ws";
import {
  createImThreadCheck,
  IM_GROUP_INITIATOR,
  memoryRefusalForCallback,
  withoutMemoryInImGroup,
  withoutMemoryInImThread,
} from "./delivery/im-group";
import {
  backgroundMessageHandler,
  createFeishuWsEventHandler,
  createInboundTasks,
  createWeComXmlEventHandler,
  INBOUND_DRAIN_GRACE_MS,
} from "./delivery/inbound-tasks";
import { createInboundLine } from "./delivery/line";
import { deliveryMessageId } from "./delivery/message-id";
import { createDeliveryRouter, DELIVERY_WORK_KINDS } from "./delivery/router";
import { configuredDeliveryProviders } from "./delivery/routes";
import { createDeliveryScopes } from "./delivery/scope";
import { createDeliveryStore } from "./delivery/store";
import type { DeliveryScope } from "./delivery/types";
import { DeliveryRefusedError } from "./delivery/types";
import {
  WECHAT_WELCOME_TEXT,
  type WechatBindDeps,
  wechatEnabled,
} from "./delivery/wechat/bind";
import {
  createWechatDecisions,
  type WechatDecisions,
} from "./delivery/wechat/decisions";
import {
  createIlinkClient,
  ILINK_DEFAULT_CLIENT_VERSION,
} from "./delivery/wechat/ilink";
import {
  createWechatInbound,
  createWechatSender,
  createWechatWelcome,
} from "./delivery/wechat/inbound";
import { createWechatPoller } from "./delivery/wechat/poller";
import { createWechatStore } from "./delivery/wechat/store";
import {
  createWechatTransport,
  createWechatWindow,
} from "./delivery/wechat/transport";
import {
  createWeComClient,
  parseWeComSecretPayload,
} from "./delivery/wecom/client";
import { wecomEnabled } from "./delivery/wecom/config";
import { createWeComInbound } from "./delivery/wecom/inbound";
import { createWeComTransport } from "./delivery/wecom/transport";
import { endAskedElsewhere } from "./devices/asked-elsewhere";
import { conversationUnderWay, createCallDevices } from "./devices/call-device";
import { createDeviceChannel, type DispatchTarget } from "./devices/channel";
import { connectComputerTools } from "./devices/connect-offer-tool";
import {
  createDeviceQueue,
  dropWaitingActions,
  giveUpTurns,
  giveUpWaiting,
  type StoppedConversation,
  type StoppedTurns,
} from "./devices/queue";
import {
  createQueuedResultNotices,
  createThreadResultPoster,
} from "./devices/queued-results";
import { createDeviceRoutes, createRunnerRoutes } from "./devices/routes";
import { createDeviceScreens } from "./devices/screen";
import {
  computerProviderFor,
  createDeviceSelector,
  createLocalToolsRule,
  createPersonDeviceSelector,
} from "./devices/selection";
import { createDeviceStore } from "./devices/store";
import { createDeviceTakeovers } from "./devices/takeover";
import { currentEdition, editionHasMemory, setEdition } from "./edition";
import {
  createPostgresProxyRateLimiter,
  type ReplicaCoordinator,
  startReplicaCoordinator,
} from "./ha/replica-coordinator";
import { createHeartbeatRunner } from "./heartbeat/runner";
import { createHeartbeatStore } from "./heartbeat/store";
import { heartbeatTools } from "./heartbeat/tools";
import {
  createHostAccessBroker,
  HostAccessRefusedError,
} from "./host-access/broker";
import { hostAccessTools, offeredHostAccessTools } from "./host-access/tools";
import { startHttpServer } from "./http-server";
import { githubCallbackRoutes } from "./identity/github-callback";
import { retireIdentityLinks, retireOwnedAccounts } from "./identity/retire";
import { slackCodeRedeemer } from "./identity/slack-redeem";
import { createIdentityStore } from "./identity/store";
import { createKnowledgeRoutes } from "./knowledge/routes";
import { createKnowledgeStore } from "./knowledge/store";
import { KNOWLEDGE_TOOL_NAMES, knowledgeTools } from "./knowledge/tools";
import {
  cardRetroTurn,
  createRetroObserver,
  createRetrospector,
  deliveredCardOf,
  deliveredCardOfRound,
  handedInCardOfThread,
  markInjectedSkillsUsed,
  markPickedSkillUsed,
} from "./learning/retrospect";
import { createLegalConsent } from "./legal/consent";
import {
  CONSENT_DUE_MESSAGE,
  configureConsentGate,
  consentDue,
  LegalConsentRequiredError,
} from "./legal/gate";
import { loadLegalMaterials } from "./legal/materials";
import { createLocalLearningEngine } from "./local-learning/engine";
import { readMediaConfig } from "./media/config";
import { createMediaRoutes } from "./media/routes";
import { createMediaStore, mediaChannelOf } from "./media/store";
import { mediaTools, offeredMediaTools } from "./media/tools";
import { workspaceMedia } from "./media/workspace";
import { createMemoryDefaults } from "./memory/defaults";
import { createEmbeddingStore } from "./memory/embeddings-store";
import { createMemoryExtractor, memoryExtractEnabled } from "./memory/extract";
import { createMemoryIngestion } from "./memory/ingestion";
import { createMemoryRuntime } from "./memory/runtime";
import { createMemoryStore } from "./memory/store";
import { offeredMemoryTools } from "./memory/tools";
import { createMemoryVectors } from "./memory/vectors";
import { reportModelAvailability } from "./model-availability-check";
import { createModelCatalogue } from "./model-catalogue";
import { configureContextWindowSource } from "./models/context-window";
import {
  deepSeekThinkingOff,
  installDeepSeekThinkingOff,
} from "./models/deepseek-thinking";
import { configureImageInputSource } from "./models/image-input";
import { createModelPicks, createUnboundModelOf } from "./models/model-picks";
import { createModelRoutes, createModelShelf } from "./models/routes";
import {
  type DeploymentCredential,
  modelNotConnected,
} from "./models/run-credential";
import {
  createNamedAgentModelResolver,
  type DeploymentModel,
  meteringTenantsFor,
  modelOf,
} from "./models/runtime-resolver";
import { databaseTokenCallSink } from "./models/token-metering";
import { createSignInTurns } from "./passwords/carry-on";
import {
  createSignInNotifier,
  createSignInResumer,
  createWaitResumer,
  createWaitStanding,
} from "./passwords/resume";
import { createSignInService } from "./passwords/service";
import { createPasswordStore } from "./passwords/store";
import { createClosureStore } from "./people/closure";
import { createOnboardingStore } from "./people/onboarding";
import { createProfileStore } from "./people/profile";
import { createPeopleStore } from "./people/store";
import { createPersonaRoutes } from "./personas/routes";
import { createPersonaTemplateStore } from "./personas/store";
import {
  createPhoneMcpRoutes,
  PHONE_MCP_ROUTE,
} from "./phone-tasks/mcp-routes";
import {
  createPhoneTaskRunner,
  type PhoneTaskRunner,
} from "./phone-tasks/runner";
import { createPhoneTaskStore } from "./phone-tasks/store";
import { phoneTaskToolsNow } from "./phone-tasks/turn-scope";
import { createActionStepRunner } from "./pipeline/action-step";
import { createDecisionReview } from "./pipeline/decision-review";
import { runCalledOff } from "./pipeline/parked";
import { createPipelineRoutes } from "./pipeline/routes";
import { createPipelineStore } from "./pipeline/store";
import { createPipelineStepRunner } from "./pipeline/turn-channel";
import { createPlatformRoutes } from "./platform/routes";
import { BROKERED_PROFILE } from "./plugins/access";
import { createAccountModeSwitch } from "./plugins/account-mode";
import { appAccessTools } from "./plugins/app-access-tool";
import { useArcadeClient } from "./plugins/arcade";
import { asComposioBroker, createArcadeClient } from "./plugins/arcade-adapter";
import { connectionOwners, connectionsHeldBy } from "./plugins/arcade-attempts";
import { assertActivatable, providerDecision } from "./plugins/broker";
import { useRoutineTools } from "./plugins/builtin-routines";
import { useStaffingTools } from "./plugins/builtin-staffing";
import { useComposioClient } from "./plugins/composio";
import {
  brokerWithAccounts,
  createComposioClient,
} from "./plugins/composio-adapter";
import { withDirectoryCache } from "./plugins/directory-cache";
import { xiongBaoResources } from "./plugins/entra-access";
import { backfillComposioLogos } from "./plugins/logos";
import { redirectUriFor } from "./plugins/oauth";
import {
  ensureAlwaysOnApp,
  ensurePersonalAskBeforeChanges,
  ensurePersonalLearning,
  ensurePersonalSkills,
  ensurePersonalSkillsOwned,
  personalDefaultAppsMemory,
  personalDefaultsDeps,
  personalGrantsLeftInTeam,
  startPersonalDefaultApps,
  withPersonalDefaults,
} from "./plugins/personal-defaults";
import {
  arcadeVerifierNotice,
  ownsBrokerProject,
  selectProviderWiring,
  storedProvider,
} from "./plugins/provider-wiring";
import { startBrokeredRelist } from "./plugins/relist";
import {
  createSharedAudience,
  createSharedUseStore,
} from "./plugins/shared-use-store";
import { showAppAccessTools } from "./plugins/show-app-access-tool";
import {
  ensureSingleUserIdentity,
  underOwnName,
  vendorNameFor,
} from "./plugins/single-user-identity";
import { createPluginStore, type PluginStore } from "./plugins/store";
import {
  type GrantedTool,
  grantedSkills,
  grantedTools,
  REFUSAL_MARKER,
  vendorAnswer,
} from "./plugins/tools";
import { coworkerFaceAccess } from "./portraits/coworker-access";
import { createPortraitRoutes } from "./portraits/routes";
import { createPortraitStore } from "./portraits/store";
import { createProactiveEngine } from "./proactive/engine";
import { checkInOfferTools } from "./proactive/offer-tool";
import {
  createPrivateShareCheck,
  LEGACY_PRIVATE_SHARE_TOOL_REF,
  PRIVATE_SHARE_TOOL_REF,
} from "./proactive/private-share";
import {
  guardProactiveCallback,
  restrictCoordinationForRun,
  restrictToolsForRun,
} from "./proactive/restriction";
import {
  checkInCatalogue,
  checkInToolsFor,
  createCheckInScope,
} from "./proactive/scope";
import { createProactiveStore } from "./proactive/store";
import { currentProjectLoader } from "./project-wiki/current-project";
import {
  createProjectWikiJobStore,
  queueUpdateOnSync,
} from "./project-wiki/jobs";
import { createProjectLessonExtractor } from "./project-wiki/lessons";
import { createProjectWikiRoutes } from "./project-wiki/routes";
import {
  createProjectWikiRunner,
  type ProjectWikiRunner,
} from "./project-wiki/runner";
import { createProjectWikiStore } from "./project-wiki/store";
import {
  NOTE_PROJECT_LESSON_REF,
  PROJECT_WIKI_TOOL_NAMES,
  projectWikiTools,
} from "./project-wiki/tools";
import {
  PROJECT_WIKI_ALLOWED_TOOLS,
  PROJECT_WIKI_READ_TOOLS,
  projectWikiTurnNow,
} from "./project-wiki/turn-scope";
import { writersFor } from "./project-wiki/writers";
import {
  createProjectContext,
  currentProjectForPrompt,
  runnerProjectFileReader,
} from "./projects/context";
import { createProjectRoutes } from "./projects/routes";
import { createProjectStore } from "./projects/store";
import { createProviderOAuthProxy } from "./provider-oauth";
import { createQuotaService, QuotaExceeded } from "./quota/limits";
import { createQuotaRoutes } from "./quota/routes";
import { createTokenBudgetService } from "./quota/token-budget";
import {
  abandonedWorkPhases,
  RECOVERY_PURGE_AFTER_MS,
  RECOVERY_SWEEP_KIND,
  sweepAbandonedWork,
} from "./recovery/abandoned-work";
import {
  INTERRUPT_SWEEP_MS,
  interruptStaleRuns,
} from "./recovery/interrupted-runs";
import { createRequestActor } from "./request-actor";
import { createResponsibilityBindingStore } from "./responsibilities/bindings";
import {
  useGoalTools,
  withoutGoalCopiesInGoalRun,
} from "./responsibilities/chat-tools";
import {
  createEmailTriggerRoutes,
  createSnsVerifier,
  fetchText as fetchSnsText,
  inboundEmailConfigFromEnv,
} from "./responsibilities/email";
import { requireOpenGoal } from "./responsibilities/paused-goal";
import {
  createSlackTriggerIngest,
  slackAccessFrom,
  useSlackChannelMembership,
  useSlackTriggerIngest,
} from "./responsibilities/slack";
import { createResponsibilityStore } from "./responsibilities/store";
import { responsibilityTools } from "./responsibilities/tools";
import { createTriggerIngressRoutes } from "./responsibilities/trigger-routes";
import { useTriggerTools } from "./responsibilities/trigger-tools";
import { createTriggerStore } from "./responsibilities/triggers";
import type { Responsibility } from "./responsibilities/types";
import { createServerResponsibilityEngine } from "./responsibilities/wiring";
import { createRoleGenerator } from "./roles/generator";
import { createRoleTemplateRoutes } from "./roles/routes";
import { createRoleTemplateStore, officialTemplatesFrom } from "./roles/store";
import { startRoutineClock } from "./routines/clock";
import {
  createGroupTurnRunner,
  createTurnRunner,
  type RunnerLike,
  serverTurnAnswered,
  serverTurnScope,
} from "./routines/run-turn";
import { createRoutineRunner } from "./routines/runner";
import { createRoutineStore } from "./routines/store";
import { createWaitingFirings } from "./routines/waiting";
import { createIntentRouter } from "./routing/classify";
import {
  createModelCompleter,
  createSkillChooser,
  routingModelFor,
} from "./routing/model";
import { createSelfHostBanner } from "./self-host-banner";
import { createSetupSources, modelKeyOf } from "./setup/checklist";
import { createComputerCheck } from "./setup/computer-check";
import { skillAssetToolsFor } from "./skills/asset-offer";
import { useSkillAssetTools } from "./skills/read-tool";
import { SAVE_SKILL_REF, selfSkillTools } from "./skills/save-tool";
import {
  demoteStaleSkills,
  learnedUsageOf,
  withSourceFingerprints,
} from "./skills/usage";
import {
  ensureStaffingServer,
  staffingAppMemory,
  withStaffingDefault,
} from "./staffing/default-grant";
import { createStaffingExecutor } from "./staffing/executor";
import {
  createOwnerNameReader,
  createThreadVisibility,
} from "./staffing/routes";
import { createStaffingProposalStore } from "./staffing/store";
import { createAppProbe } from "./tasks/app-probe";
import { createBoardCardRoutes } from "./tasks/board-cards-routes";
import {
  createBriefingRoutes,
  createBriefings,
  createTaskNotices,
  notifyOnHandIn,
} from "./tasks/briefing";
import { createCardAutonomy } from "./tasks/card-autonomy";
import { createCardTurns } from "./tasks/card-turns";
import { createBoardCards } from "./tasks/claim";
import { createDelivery, replyTextOf } from "./tasks/delivery";
import {
  runDeliveryCheck,
  savedWorkHours,
  threadRunning,
} from "./tasks/delivery-checker";
import {
  createDeliveryCopies,
  withDeliveryCopies,
} from "./tasks/delivery-copies";
import { acceptedDelivery } from "./tasks/delivery-end";
import {
  ACCEPT_TASK_REF,
  deliveryTools,
  offeredDeliveryTools,
} from "./tasks/delivery-tools";
import { createEvidenceGate } from "./tasks/evidence-gate";
import { CHECK_READ_MAX, createGatewayFileReader } from "./tasks/file-evidence";
import { createNudgeRuns } from "./tasks/nudge-run";
import { createTaskProjector } from "./tasks/projector";
import {
  createRerunRunner,
  RECOMPUTE_BOUNCE_KEY,
  rerunBouncesOf,
} from "./tasks/rerun-gate";
import { createTaskRoutes } from "./tasks/routes";
import { createTaskRunner } from "./tasks/runner";
import { createTaskStore } from "./tasks/store";
import { createTaskTurn } from "./tasks/turn";
import {
  returnExternalEmployees,
  returnMembersTeamBots,
} from "./team-bots/return-members-bots";
import { createTeamBots } from "./team-bots/team-bots";
import {
  accessHeldSince,
  accessLost,
  isAccessRevoked,
  unpairComputers,
} from "./tenant/access";
import {
  asPlatform,
  capabilityFor,
  currentTenant,
  isTenantFramed,
  runAsTenant,
} from "./tenant/context";
import { stoppedInQueue, withWorkSignIn } from "./tenant/sign-in-frame";
import { reasonOfRun } from "./tenant/void-actions";
import { cardOfTurn, voidPutBack } from "./tenant/void-records";
import { GROUP_WAITING_ENDED } from "./tenant/voided";
import {
  createPackageStatusReader,
  deploymentNameOf,
  loadTenantPackage,
  synchronizeTenantPackage,
} from "./tenant-package";
import {
  chosenFor,
  chosenWith,
  computerChangedSince,
  toldIn,
} from "./threads/called-off";
import { createChatServerTools } from "./threads/chat-server-tools";
import {
  advisoryThreadLock,
  type CompactionDeps,
  compactThread,
  latestCompaction,
  modelSummarizer,
  runCompaction,
} from "./threads/compaction";
import { contextBreakdownRecorder } from "./threads/context-usage";
import { createContinuationRunner } from "./threads/continuation-clock";
import { createLastTurnRoutes } from "./threads/last-turn";
import {
  createLocalThreadPlatform,
  createLocalThreadReader,
  type ThreadPlatform,
} from "./threads/local-platform";
import {
  conversationBusy,
  type HoldConversation,
  oneAtATime,
} from "./threads/one-at-a-time";
import {
  latestRunOf,
  PostgresAgentRunner,
  whenRunPersisted,
} from "./threads/postgres-runner";
import { createConversationSidebar } from "./threads/sidebar";
import { createSidebarRoutes } from "./threads/sidebar-routes";
import { threadViewers } from "./threads/thread-viewers";
import {
  createTurnNotifier,
  interruptedChatTurn,
  interruptedTurnTeller,
  oneToOneConversation,
  type TurnNotifier,
} from "./threads/turn-notice";
import { asPersonsMessage } from "./threads/unattended-card";
import { lazyWorkspaceOutputSink } from "./tool-output";
import { createTranslationRoutes } from "./translations/routes";
import { createTranslationStore } from "./translations/store";
import { createTranslator } from "./translations/translator";
import { createUserInstructionsStore } from "./user-instructions";
import {
  createQuietUntil,
  createUserPreferencesStore,
  readRunEndNotice,
  readWorkHours,
} from "./user-preferences";
import { createVoiceSessionStore } from "./voice/sessions";
import { createVoiceSummarizer } from "./voice/summary";
import {
  createWakerGroupLink,
  withChannelRenameLink,
  withWakerGroupLink,
} from "./waker-groups/channel-link";
import { createWakerGroupActions } from "./waker-groups/linked-actions";
import { createWakerGroupRoutes } from "./waker-groups/routes";
import { createWakerGroupStore } from "./waker-groups/store";
import {
  createConversionClaims,
  startGroupUpgrade,
} from "./waker-groups/upgrade";
import { createFlowGenerator } from "./wakerflows/generator";
import { createFlowModelResolver } from "./wakerflows/model";
import { recoverInterruptedFlowRuns } from "./wakerflows/recovery";
import {
  createWakerFlowRoutes,
  createWakerFlowShareRoutes,
} from "./wakerflows/routes";
import { createWakerFlowStore, flowRunEventWriter } from "./wakerflows/store";
import { resolveCrawlService } from "./web/crawl4ai";
import { resolveSearchProvider } from "./web/search";
import { WEB_FETCH_REF, WEB_SEARCH_REF, webTools } from "./web/tools";
import { readAuditEvent, readWhatIfVocabulary } from "./what-if";
import { leaveHeld, repeatAfterEach, repeatWithWorkers } from "./work/loop";
import { createWorkQueue, startWorkOfferedListener } from "./work/queue";
import { createAccountClient } from "./xiongbao-account/client";
import { ACCOUNT_METHOD } from "./xiongbao-account/identity";
import { createInviteeLookup } from "./xiongbao-account/invitee";
import { createAccountLinking } from "./xiongbao-account/link";
import {
  createLinkArrival,
  createLinkProof,
  createLinkRoutes,
} from "./xiongbao-account/link-routes";
import { forgetAccountOnly, settleAccountOnly } from "./xiongbao-account/only";
import {
  createPausedWork,
  createPausedWorkRoutes,
  PAUSED_WORK_ROUTE,
} from "./xiongbao-account/paused-work";
import { ACCOUNT_ROUTE, createAccountRoutes } from "./xiongbao-account/routes";
import { createAccountService } from "./xiongbao-account/service";
import { createAccountSessions } from "./xiongbao-account/session";
import {
  configureSignIn,
  createSignInOfWork,
  FLOW_CUT_REASON,
  markedAtCut,
  ownAlsoEnds,
  pauseAccountWork,
  QUEUED_CUT_REASON,
} from "./xiongbao-account/sign-in";
import {
  ACCOUNT_NOTICE_ROUTE,
  createAccountNoticeRoutes,
} from "./xiongbao-account/status-routes";
import { createUnboundCut, goThroughUnbound } from "./xiongbao-account/unbound";

const config = loadConfig();
// Before anything resolves a capability or reads an enterprise setting. See edition.ts.
setEdition(config.edition);
// One person on their own machine is shown every model their credential lists; nothing narrows it.
if (config.singleUser)
  fixSettings({ modelAllowlist: { enabled: false, models: [] } });
// Read with the rest of the configuration, where an empty variable is an absent one. See
// `serverPort` in config.ts for what `process.env.PORT ?? …` did with `PORT=` instead.
const port = config.port;
const roleWriterUrl = config.roleWriterDatabaseUrl;
// Neither subsequently spawned children nor configuration consumers receive this credential.
delete process.env.ROLE_WRITER_DATABASE_URL;
delete config.roleWriterDatabaseUrl;
if (!roleWriterUrl) {
  throw new Error(
    "ROLE_WRITER_DATABASE_URL is required; the application cannot write identity roles.",
  );
}
// Audit defect #8: decided before any connection opens, so a typo in the mode or the public 0054
// password stops the server here. Production, as config.ts reads it: trimmed.
const rlsEnforcement = resolveRlsEnforcementMode(process.env);
const production = process.env.NODE_ENV?.trim() === "production";
checkDatabaseCredential({
  url: config.databaseUrl,
  production,
  report: (event) =>
    production
      ? console.error(JSON.stringify(event))
      : console.warn(JSON.stringify(event)),
});
// The role writer's too: the compose file's default for it is the same public word.
checkDatabaseCredential({
  url: roleWriterUrl,
  production,
  variable: "ROLE_WRITER_DATABASE_URL",
  report: (event) =>
    production
      ? console.error(JSON.stringify(event))
      : console.warn(JSON.stringify(event)),
});
const database = createDatabase(config.databaseUrl);
const roleWriterLifecycle = createRoleWriterLifecycle({
  application: database,
  url: roleWriterUrl,
  create: (url) => createDatabase(url, { max: 1 }),
  initialize: initializeRoleWriter,
  stop: stopRoleWriter,
  close: async (writer) => {
    await writer.$client.close();
  },
});
const startupLifecycle = createStartupLifecycle({
  seal: () => roleWriterLifecycle.stop(),
});
startupLifecycle.final(() => database.$client.close());
/*
 * 飞书 / 钉钉 / 企业微信的入站文本消息先回平台 ACK，对话在这里登记后台跑（delivery/inbound-tasks.ts）。
 * 关停时先停接新消息（长连接断开；Webhook 上新来的消息回 500，平台稍后重推），再等在跑的轮次最多
 * INBOUND_DRAIN_GRACE_MS，到时中止它们、短暂收尾，然后才进入下面的生命周期收尾（微信、关库等）。
 */
const inboundTasks = createInboundTasks();
async function drainInboundTurns() {
  const result = await inboundTasks.drain(INBOUND_DRAIN_GRACE_MS);
  if (!result.drained) {
    console.error(
      JSON.stringify({
        type: "inbound-drain-timeout",
        pending: result.pending,
        timestamp: new Date().toISOString(),
      }),
    );
  }
}
let shutdownStarted = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    void drainInboundTurns()
      .catch(() => {})
      .then(() => startupLifecycle.stop())
      .then(
        () => process.exit(0),
        () => {
          console.error("Server shutdown is unconfirmed.");
          process.exit(1);
        },
      );
  });
}
await startupLifecycle.run(async (startup) => {
  // Resolve APP/RLS readiness before any consumer, producer, auth bootstrap or listening socket.
  await startup.step(() =>
    checkServerReadiness({
      read: async () => database.execute(sql.raw(ROLE_FACTS_SQL)),
      mode: rlsEnforcement,
      report: reportReadiness,
    }),
  );
  // After the readiness gate: a deployment pointed at the owner or a BYPASSRLS role must be refused as
  // a tenant-isolation failure, not reported as a role-writer contract error.
  await startup.step(() => roleWriterLifecycle.start());
  configureBotLifecycle({
    database,
    accessRevokedOf: (userId, since) => accessLost(database, userId, since),
    voidedReasonOf: (userId, runRef) =>
      runAsTenant(userId, () =>
        reasonOfRun(database, userId, runRef, undefined),
      ),
  });
  await startup.step(() => initializeDevActorUser(database, config.singleUser));
  // After the user row: its admin role in `user_roles`, which RLS and the admin capability read.
  await startup.step(() => seedDevActorRole(database, config.singleUser));
  // After the user row exists: the actor gets a real Free subscription row (audit #7 follow-up).
  await startup.step(() =>
    provisionDevActorTenant(database, config.singleUser),
  );
  // A person's name and their own details, for /api/me and for what their Bots call them.
  const profileStore = createProfileStore(database);
  // The vault, built before the agent store because a customer's agent may sit behind a key and that
  // key belongs here rather than on the agent row. See agents/auth-header.ts.
  const credentialStore = createCredentialStore(database);
  // People's linked Slack and GitHub accounts, each person's own rows (G01).
  const identityStore = createIdentityStore(database, credentialStore);
  const agentVault = {
    store: credentialStore,
    reader: credentialStore,
    encryptionKey: config.keyEncryptionKey,
  };
  /*
   * The tenant's own machines: paired by a code, kept present by a heartbeat, reached over a socket
   * the machine opened. See devices/store.ts and the upgrade branch below.
   */
  const deviceStore = createDeviceStore(database, {
    onRevoked: (target) => deviceChannel.revoke(target),
    onRemoved: async (target) => {
      const gone = deviceChannel.letGo(target);
      tellGivenUp([target]);
      deviceTakeovers.removed(target);
      await gone;
    },
    onGivenUp: (computers) => tellGivenUp(computers),
  });

  /*
   * Which of this tenant's machines can be written to from THIS process (ticket 017).
   *
   * Presence for the screen stays in `last_seen_at`; this is the socket table, because an action asked
   * of a device that is online on another replica would be written to nobody.
   */

  const deviceQueue = createDeviceQueue(database);
  /*
   * Told after every flush, so the outcome of an action that waited for an away machine reaches the
   * conversation that queued it. Assigned once the thread runner exists, further down.
   */
  let queuedResults: ReturnType<typeof createQueuedResultNotices> | undefined;
  /** An external employee's turns that never started and were cancelled by a cut, told the same way. */
  let tellDroppedTurns: ReturnType<typeof createDroppedTurnNotices> | undefined;
  /** What waited for these computers was given up: the conversations it came from are told now. */
  const tellGivenUp = (computers: DispatchTarget[]) => {
    for (const target of computers)
      void queuedResults?.announce(target).catch(() => undefined);
    for (const tenantId of new Set(computers.map((each) => each.tenantId)))
      void tellDroppedTurns?.(tenantId).catch(() => undefined);
  };
  /** They pressed stop in this conversation, or said so in their chat app (`delivery/chat-stop.ts`). */
  const giveUpStopped = async (
    tenantId: string,
    stopped: StoppedConversation | StoppedTurns,
  ) => {
    const computers = await runAsTenant(tenantId, () =>
      database.transaction((transaction) =>
        "threadId" in stopped
          ? giveUpWaiting(transaction, tenantId, stopped)
          : giveUpTurns(transaction, tenantId, stopped),
      ),
    );
    tellGivenUp(computers);
    return computers;
  };
  /*
   * A machine that comes back also carries on the project wiki jobs that waited for it (device mode
   * only). Built once the turn runner exists, further down.
   */
  let projectWikiRunner: ProjectWikiRunner | undefined;
  const deviceChannel = createDeviceChannel({
    queue: deviceQueue,
    authorize: (target, version) => deviceStore.isRegistered(target, version),
    leaving: (target) => acpRelay.leave(target),
    afterFlush: async (target) => {
      await queuedResults?.announce(target).catch(() => undefined);
      await tellDroppedTurns?.(target.tenantId).catch(() => undefined);
      await projectWikiRunner?.resume(target);
    },
  });
  /*
   * The live screen of a coworker on one of those machines (F2 stage 2): frames up the runner's
   * socket, relayed to the people watching, input back down only from whoever holds the wheel.
   */
  const deviceScreens = createDeviceScreens({
    notify: (target, frame) => deviceChannel.notify(target, frame),
    holderOf: (target, botId) => deviceTakeovers.holder(target, botId),
    onViewerGone: (watch) => deviceTakeovers.viewerGone(watch),
  });
  /*
   * External employees (Codex, Claude Code, Hermes on the owner's computer): their turns, queued per
   * employee and thread, and their `acp.*` frames on the same runner sockets (agents/acp/*).
   *
   * A turn queued while the computer was away (or its lane busy) is started, once the relay claims
   * it, as a run of its own posted into its thread (`createAcpTurnStarter`), through the thread
   * runner built further down; until that exists, a claimed turn goes back to the queue.
   */
  const acpTurnStore = createAcpTurnStore(database, {
    onDropped: (tenantId) =>
      void tellDroppedTurns?.(tenantId).catch((error: unknown) =>
        console.error("a cancelled turn could not be told", error),
      ),
  });
  /*
   * An employee that runs in the cloud is its own "device" for the relay (`cloud:<agentId>`), and its
   * frames go to its computer through the computer gateway (agents/acp/cloud-link.ts); every other
   * device is the runner socket's, as before. The gateway is built further down, so it is reached late.
   */
  let cloudComputers: CloudComputers | undefined;
  const computersNow = (): CloudComputers => {
    if (!cloudComputers)
      throw new Error("The computer gateway is not ready yet.");
    return cloudComputers;
  };
  const cloudLink = createCloudLink({
    gateway: {
      seatFor: (botId, personId) => computersNow().seatFor(botId, personId),
      locate: (seat) => computersNow().locate(seat),
      tokenFor: (seat) => computersNow().tokenFor(seat),
      addressOf: (seat) => computersNow().addressOf(seat),
    },
    relay: () => acpRelay,
    beat: (tenantId) =>
      void tellDroppedTurns?.(tenantId).catch(() => undefined),
    enabled: config.computer !== undefined,
  });
  const acpChannel = cloudLink.withCloudDevices(deviceChannel);
  let startAcpTurn: AcpTurnStarter | undefined;
  // The permission bridge, built further down once the approval service exists.
  let acpPermissionBridge: AcpPermissionBridge | undefined;
  /** What a computer was at when it was taken away, or had lost when it came back, with no run following it. */
  let closeLeftWork: ReturnType<typeof createLeftWork> | undefined;
  const externalTurnClosed = closesTurns({
    // Built further down too.
    board: { finished: (run) => taskProjector.finished(run) },
    expire: (turn) => acpPermissionBridge?.expireTurn(turn),
    leftWork: (turn) => closeLeftWork?.(turn),
  });
  /** The group service's `acpPermission`, once it is built (below). */
  let acpGroupLine: AcpPermissionBridgeDeps["groupLine"];
  const acpRelay = createAcpRelay({
    channel: acpChannel,
    turns: acpTurnStore,
    startQueuedTurn: async (row) => {
      if (!startAcpTurn)
        throw new Error("外部员工的轮次在这台服务器上还不能运行。");
      await startAcpTurn(row);
    },
    /*
     * A turn still on its computer that no run of this process follows (this server restarted, or
     * the computer reconnected here from another server): a run is started that follows it, so its
     * answer and its card complete; one that cannot go on is cancelled on the computer.
     */
    adoptTurn: async (row) => {
      if (!startAcpTurn)
        throw new Error("外部员工的轮次在这台服务器上还不能运行。");
      return startAcpTurn.adopt(row);
    },
    suspended: (tenantId) => isAccessRevoked(database, tenantId),
    removed: async (target) => !(await deviceStore.isRegistered(target)),
    // A permission request no run carries still reaches its hirer.
    permission: (row, frame, say) => {
      void acpPermissionBridge?.onRequest({
        ...acpPermissionRequestOf(row, frame),
        ...(say ? { say } : {}),
      });
    },
    closed: externalTurnClosed,
  });
  /*
   * Whether a computer not connected to this process is connected to another server of this
   * deployment: heard from within `OFFLINE_AFTER_MS` (its heartbeat writes `last_seen_at`). Its
   * queued turns are started there.
   */
  const deviceOnlineElsewhere = async (target: {
    tenantId: string;
    deviceId: string;
  }) =>
    (await deviceStore.list(target.tenantId)).some(
      (device) => device.deviceId === target.deviceId && device.online,
    );
  /**
   * Whether a computer can be reached by this deployment at all: connected here, or online on
   * another server. An external employee whose computer is neither shows as offline (presence).
   */
  const deviceReachableAnywhere = async (target: {
    tenantId: string;
    deviceId: string;
  }) => acpChannel.isReachable(target) || (await deviceOnlineElsewhere(target));
  // What `device_acp` agents are built with, deep inside the runtime (copilot.ts).
  useDeviceAcp({
    relay: acpRelay,
    turns: acpTurnStore,
    channel: acpChannel,
    cloud: cloudLink,
    sessions: createAcpSessionHints(),
    context: createAcpContextLoader(database),
    onlineElsewhere: deviceOnlineElsewhere,
    accessHeldSince: (personId, at) => accessHeldSince(database, personId, at),
  });
  /*
   * Who holds the wheel of a coworker's browser on one of those machines. The gateway asks it before
   * every action it would send there, and a person whose last screen closes hands the wheel back.
   */
  const deviceTakeovers = createDeviceTakeovers({
    stillWatching: (target, botId, userId) =>
      deviceScreens.watching(target, botId, userId),
    isReachable: (target) => deviceChannel.isReachable(target),
    // In the device's own tenant: the handback happened on the owner's machine, to the owner's Bot.
    onReleasedOnDisconnect: ({ target, botId, userId }) =>
      void recordPersonAuditEvent(bootAuditStore, target.tenantId, {
        eventType: "computer.control_released",
        targetType: "computer",
        targetId: botId,
        payload: {
          bot: botId,
          actor: userId,
          device: target.deviceId,
          reason:
            "The person's live screen closed, so control went back to the coworker.",
        },
      }).catch(() => undefined),
  });
  /*
   * What this tenant's plan allows, read from their own subscription.
   *
   * One service, four write paths (ticket 022): a coworker, a machine, a connected model and a task all
   * ask it before they are written, and the answer they get is the same arithmetic the usage panel
   * shows.
   */
  const quota = createQuotaService(database);
  /*
   * Which model each coworker speaks with, read from this tenant's own model library.
   *
   * Built here rather than inside `copilot.ts`, because that module has never held the database handle
   * and this one already holds the vault: a binding is a row plus a key, and neither belongs in the
   * runtime wiring. Absent binding, absent model — the deployment's own answers, as before, but
   * metered now (audit defect #11): the runtime hands the resolver the deployment model it would have
   * spoken, and the resolver wraps it with the same meter a bound model gets.
   */
  /*
   * Where a tenant's model base URL may point (audit defect #6): only the development private-host
   * opt-in (refused in production by `config.ts`), so a developer's local provider still answers.
   *
   * Deliberately NOT `config.agentEndpointAllowedHosts`. Those are hosts an operator opened for agent
   * endpoints; reusing them here would hand every tenant (model routes need only `requireUser`) a
   * plain-http path to those internal services on any port, with the response read back as model
   * output. A model allowlist, if one is ever wanted, is its own setting, empty by default.
   */
  const modelOutbound = {
    // Read on its own, not through `config.computer`: a local model needs no Bot computer.
    allowPrivateHosts: config.modelEndpointsAllowPrivateHosts,
  };
  /*
   * 生成图片和视频的服务（期五 C）：通用接口，按 `XIONGBAO_IMAGE_*`、`XIONGBAO_VIDEO_*` 配置，出站和租户
   * 的模型地址同一道校验。生成的文件存在 `generated_media`，在 `/api/media/:id` 给生成时那一轮的人看。
   */
  const mediaConfig = readMediaConfig(process.env, modelOutbound);
  const mediaStore = createMediaStore(database);
  const tokenBudget = createTokenBudgetService(database);
  const tokenCallSink = tokenBudget.wrapSink(databaseTokenCallSink(database));
  const resolveNamedAgentModel = createNamedAgentModelResolver(
    database,
    credentialStore,
    config.keyEncryptionKey,
    tokenCallSink,
    { outbound: modelOutbound, budget: tokenBudget.gate },
  );
  const resolveAgentModel = modelOf(
    resolveNamedAgentModel,
    tokenCallSink,
    tokenBudget.gate,
  );
  /*
   * 外部员工（Codex、Claude Code）的模型请求走这里：服务器用这位员工在熊宝配的模型和凭据转发，计量写进
   * `model_token_calls`，设备只拿一个短期令牌，拿不到真实的 key。`acp.open` 带上令牌和代理地址。
   */
  const agentModelConfig = readAgentModelProxyConfig(
    process.env,
    config.publicUrl,
    AGENT_MODEL_ROUTE,
  );
  // The address of this server as a cloud computer reaches it (its network policy lets it through).
  const agentModelComputerUrl = readAgentModelComputerUrl(
    process.env,
    agentModelConfig.baseUrl,
    AGENT_MODEL_ROUTE,
  );
  // 期八·一：没有自己模型的外部员工用租户内置员工默认的那个模型；它在下面（`runtimeModel` 之后）才建好。
  let agentModelDeployment:
    | (() => Promise<DeploymentModel | undefined>)
    | undefined;
  // 路线图 T-15：跨副本协调器（LISTEN/NOTIFY）在下方启动阶段初始化，此处先声明句柄以便模型代理与运行器双向接入。
  let replicaCoordinator: ReplicaCoordinator | undefined;
  let remoteStopHandler:
    | ((signal: { tenantId: string; threadId: string }) => Promise<unknown>)
    | undefined;
  const agentModel = createAgentModelService({
    database,
    credentials: credentialStore,
    encryptionKey: config.keyEncryptionKey,
    sink: tokenCallSink,
    quota,
    budget: tokenBudget,
    outbound: modelOutbound,
    config: agentModelConfig,
    computerBaseUrl: agentModelComputerUrl,
    deployment: async () => agentModelDeployment?.(),
    onTokenRevoke: (event) => {
      if (!replicaCoordinator) return;
      void replicaCoordinator
        .publishProxyRevoke(database, event)
        .catch((error) => {
          console.warn(
            JSON.stringify({
              type: "replica-proxy-revoke-publish-failed",
              agentId: event.agentId,
              error: String(error),
            }),
          );
        });
    },
    sharedRateLimit: createPostgresProxyRateLimiter(database),
  });
  const acpRuntimeForModel = deviceAcpRuntime();
  if (acpRuntimeForModel) acpRuntimeForModel.model = agentModel.access;
  const agentProfileStore = createAgentProfileStore(
    database,
    config.managedAgent?.endpoint,
    agentVault,
  );
  // Read here rather than beside the synchronise below, because the package names the deployment and
  // the channel store needs that name before it can mint a thread id.
  const tenantPackage = await startup.step(() =>
    loadTenantPackage(config.tenantPackageDirectory),
  );
  setBrand({
    productName: tenantPackage.productName,
    shortName: tenantPackage.shortName,
    englishName: tenantPackage.englishName,
    companyName: tenantPackage.companyName,
    supportUrl: tenantPackage.supportUrl,
  });
  // The package's id unless DEPLOYMENT_ID says otherwise, and the id the deployment was set up under
  // if the package has since been renamed. See `deploymentNameOf`, which frames its own read.
  const deployment =
    config.deploymentId !== undefined
      ? config.deploymentId
      : await startup.step(() => deploymentNameOf(database, tenantPackage));
  const deploymentId =
    typeof deployment === "string" ? deployment : deployment.name;
  // A package whose id changed keeps its former id's digest, so new thread ids keep their prefix.
  const threadIdentity = createThreadIdentity(
    typeof deployment === "string" ? deployment : { digest: deployment.digest },
  );
  const wakerGroupLink = createWakerGroupLink({
    database,
    groupStore: createGroupStore(database, () => threadIdentity.mint()),
  });
  const baseChannelStore = createChannelStore(
    database,
    agentProfileStore,
    threadIdentity,
    // A running turn is work the roster shows only where the server runs a chat's computer tools.
    { turns: config.chatServerComputerTools },
  );
  /**
   * A person spoke in one of their conversations. Bound once memory defaults exist (memory/defaults.ts):
   * a conversation with one Bot switches on that Bot's research and memory sources for this person.
   */
  let personSpoke:
    | ((ownerUserId: string, channelId: string) => void)
    | undefined;
  const channelStore: ChannelStore = {
    ...withChannelRenameLink(baseChannelStore, wakerGroupLink),
    async recordActivity(actor, channelId, activity, source) {
      await baseChannelStore.recordActivity(actor, channelId, activity, source);
      if (activity.agentId === null) personSpoke?.(actor.id, channelId);
    },
  };
  const channelEvents = createChannelEventHub(async (signIn, userId) => {
    // 整个账号停用着的，凭哪种登录开的都断开。
    if (await isAccessRevoked(database, userId)) return false;
    // 登录还在不在，只问自己发的；组织的登录、凭 Entra 令牌来的，不归这里管。
    if (!betterAuth || (entra && bearerJwt(signIn))) return true;
    // 只是看一眼：开着的页面不该让登录一直续下去。
    const session = await sessionFor(signIn, {
      disableCookieCache: true,
      disableRefresh: true,
    });
    return session?.user.id === userId;
  });
  /**
   * Which components each Bot may answer with.
   *
   * Nothing is seeded here. The catalogue is a fact about the build; a deployment that ships four components
   * of its own should start with four rows, and the only thing that can enumerate them is
   * the app that compiled them. It announces itself on load; this process learns what exists from that,
   * and owns only what may be done with it.
   */
  const componentStore = createComponentStore(database);
  // Its own connection is held for the life of the process; announced activity from any instance
  // arrives here and is fanned out to connected members.
  await startup.acquire(
    () => startChannelActivityListener(config.databaseUrl, channelEvents),
    (listener) => listener.stop(),
  );
  const roleRepository = createRoleRepository(database);
  const runtimeAgentsForActor = createRuntimeAgentLoader(
    database,
    agentVault,
    config.managedAgent,
  );
  /*
   * Unscoped on purpose: whoever builds a Bot opens the frame of the person it is for — the runtime
   * around each whole request (or the catalogue frame for nobody), a hop around its `agentFor`, and
   * `buildAgentFor` around a routine's owner. Read outside a frame, a person's own Bots are invisible
   * and addressing one answers "Agent not found" with nothing on screen.
   */
  await startup.step(() =>
    synchronizeTenantPackage(
      database,
      tenantPackage,
      /*
       * In a deployment with no sign-in there is exactly one person, and the package's channels are
       * theirs; without this they belong to nobody and every one of them answers "Could not load this
       * channel." A deployment with providers gets its channels per person when that person is
       * provisioned instead -- see ticket 004 -- so nothing is claimed here on their behalf.
       */
      config.singleUser ? [DEV_ACTOR.id] : [],
      /*
       * 连接器（connectors.yaml）声明了 credential_env 且环境里确实有值时，值从这里进保险库
       * （kind "mcp"，keyId `mcp-<id>`，与插件页同一把钥匙）；没有声明或没设值时用不到它。
       */
      {
        encryptionKey: config.keyEncryptionKey,
        credentials: credentialStore,
      },
    ),
  );
  /*
   * Built before `auth`, because the deny list is consulted during sign-in and the store is what
   * holds it. It needs the administrator list too, so it can tell the screen which people the
   * deployment's configuration has already decided about.
   */
  const peopleStore = createPeopleStore(
    database,
    config.auth?.initialAdminEmails ?? [],
    /*
     * Removing somebody retires what they connected: their plugin credentials and connections, and
     * their linked outside accounts (which keep resolving to them, now refused; the tokens are revoked
     * and every link needs reconnecting), and their paired computers, which have to be paired again.
     * Every part runs whichever fails, and the failure is rethrown after (see retireOwnedAccounts).
     *
     * A closure, because `pluginStore` is built further down: this has to exist before `auth` does,
     * and that one needs the vault and the policy. `pluginStore` is read only when the closure runs —
     * an administrator or the directory removing somebody, never during module initialisation — so by
     * then the binding is there. The linked-account half writes its audit rows through a store made
     * on its own transaction, so it reads no later binding (`bootAuditStore` included). It runs as
     * the removed person, whose rows the links and their trail are (G01).
     */
    (userId, by) =>
      retireOwnedAccounts({
        plugins: () => pluginStore.retireConnectionsFor(userId, by),
        identities: () =>
          runAsTenant(userId, () =>
            retireIdentityLinks(
              database,
              credentialStore,
              (executor) => createAuditStore(executor),
              userId,
              by,
            ),
          ),
        devices: () =>
          runAsTenant(userId, () => unpairComputers(database, userId)),
      }),
  );
  const identityProviderStore = createIdentityProviderStore(database);
  /*
   * Built before `auth` for the same reason the people store is: sign-in writes to the trail, and the
   * store that receives those rows has to exist before anything can sign in.
   */
  const signInAuditStore = createAuditStore(database);
  /*
   * The privacy policy and the terms, from the tenant package. Published only once every material is there;
   * until then the pages say so and this line says what is missing. Not a refusal: a trial or an internal
   * deployment runs without them, and what must not happen is a commercial release, which is stopped where
   * it is built (`scripts/ci/legal-materials.mjs`).
   */
  const legal = loadLegalMaterials(config.tenantPackageDirectory);
  // Only where people sign in: one person on their own machine agrees to nothing with themselves.
  const signsPeopleIn = !config.singleUser && config.edition === "team";
  if (signsPeopleIn && !legal.published)
    console.warn(
      JSON.stringify({
        type: "legal-materials-incomplete",
        note: "The privacy policy and the terms are not published. See docs/legal-materials.md.",
        missing: legal.problems,
      }),
    );
  else if (signsPeopleIn && legal.published?.testOnly)
    console.warn(
      JSON.stringify({
        type: "legal-materials-test-only",
        note: "The published privacy policy and terms are a test set. Not for a service offered to the public.",
      }),
    );
  const legalConsent =
    signsPeopleIn && legal.published
      ? createLegalConsent(database, legal.published)
      : undefined;
  // Before anything that starts work: every worker and route asks it (legal/gate.ts).
  configureConsentGate(legalConsent);
  const organizationAuth = config.organizationAuthUrl
    ? createOrganizationAuth({
        authorityUrl: config.organizationAuthUrl,
        materializeUser: organizationUserStore(database),
      })
    : undefined;
  // 先定下来再建登录：原来的登录关不关，要看有没有人会因此进不来。
  if (config.xiongbaoAccount) {
    const { ssoRequired } = await asPlatform(() =>
      createEnterpriseStore(database).settings(),
    );
    const {
      only,
      blockers,
      shutOut = [],
    } = await settleAccountOnly(
      {
        database,
        client: createAccountClient(config.xiongbaoAccount),
        initialAdminEmails: config.auth?.initialAdminEmails ?? [],
      },
      // 两样都开着，两边的登录就互相关掉，谁也进不来。
      config.xiongbaoAccount.only && !ssoRequired,
    );
    if (config.xiongbaoAccount.only && !only)
      console.error(
        JSON.stringify({
          type: "xiongbao-account-only-refused",
          note: ssoRequired
            ? "XIONGBAO_ACCOUNT_ONLY 没有生效，原来的登录照旧开着：管理员开着「强制 SSO」，两样只能开一样。"
            : "XIONGBAO_ACCOUNT_ONLY 没有生效，原来的登录照旧开着：这些人切换以后会进不来。",
          count: blockers.length,
          blockers: blockers.slice(0, 20),
        }),
      );
    if (shutOut.length > 0)
      console.warn(
        JSON.stringify({
          type: "xiongbao-account-only-shut-out",
          note: "XIONGBAO_ACCOUNT_ONLY 开着，这些人没绑，进不来。要让他们进来，先设回 false 重启，等他们用原来的登录绑好。",
          count: shutOut.length,
          users: shutOut.slice(0, 20),
        }),
      );
    config.xiongbaoAccount = { ...config.xiongbaoAccount, only };
  } else
    await forgetAccountOnly(database, config.auth?.initialAdminEmails ?? []);
  const betterAuth =
    !organizationAuth && config.auth
      ? createAuth(
          config,
          database,
          (email) => peopleStore.isRevoked(email),
          signInAuditStore,
          {
            // Read when somebody signs in, by which time `entra` below exists.
            vouchesForMicrosoftToken: (token: string): boolean =>
              entra?.vouches(token) ?? false,
            ...(legalConsent ? { legal: legalConsent } : {}),
            // Back after a disable, they sign in again: what their conversations still have to hear.
            signedIn: (userId: string) =>
              void tellDroppedTurns?.(userId).catch(() => undefined),
          },
        )
      : undefined;
  /*
   * Microsoft Entra on both sides: a person's app calling XiongBao with their Entra token, and a server
   * an admin marked as reached as the signed-in person called with a token Entra issues for them.
   * Built on Better Auth's sign-in, so only where Microsoft sign-in is what this deployment runs.
   *
   * TENANT-ISOLATED. Everything Entra reads or writes here happens before (or apart from) a person's
   * own work: who a token belongs to, whether they are still admitted, their stored Microsoft sign-in
   * and the tokens minted from it are identity rows, which carry no tenant and are read as `platform`
   * (G01), like the request guard reads a session. What the person then does runs in their own frame,
   * opened by the guard once `sessionFrom` has named them.
   */
  const entraService =
    betterAuth && config.auth?.microsoft
      ? createEntra({
          microsoft: config.auth.microsoft,
          authConfig: config.auth,
          auth: betterAuth,
          database,
          isRevoked: (email) => peopleStore.isRevoked(email),
          accountOnly: config.xiongbaoAccount?.only === true,
        })
      : undefined;
  const entra = entraService
    ? {
        sessionFrom: (headers: Headers) =>
          asPlatform(() => entraService.sessionFrom(headers)),
        tokenFor: (userId: string, scope: string) =>
          asPlatform(() => entraService.tokenFor(userId, scope)),
        vouches: (token: string) => entraService.vouches(token),
      }
    : undefined;
  // The plugin store takes `entra` too, for MCP servers an admin marked as reached as the signed-in
  // person (on-behalf-of, X6): see `createPluginStore` below.
  const auth: AuthService | undefined =
    organizationAuth ??
    (betterAuth && entra ? withEntraBearer(betterAuth, entra) : betterAuth);
  /*
   * Who is asking, for an agent runtime request: one resolver, because a run has two questions to answer
   * about the same person, whose threads and memory these are and which coworkers they may run.
   *
   * Asked of the identity tables, which are the deployment's, before there is anybody to act as:
   * `platform`, like the request guard (G01).
   *
   * An unauthenticated request resolves to a person who owns nothing rather than an error
   * (`identifyActor`), so the runtime can still describe itself: `mountCopilotRuntime` reads that
   * `/info` in the catalogue frame (`system`), where no person's row and no team row is visible, and
   * refuses this actor every other runtime route, because a thread must belong to somebody (G01-E P16f).
   */
  const sessionFor = async (
    headers: Headers,
    query?: Parameters<AuthService["api"]["getSession"]>[0]["query"],
  ) =>
    (await asPlatform(() =>
      auth?.api.getSession({ headers, ...(query ? { query } : {}) }),
    )) ?? null;
  const accountWork: Parameters<typeof pauseAccountWork>[0] = {
    database,
    abortRun: (input) =>
      pipelineStore.abort({ ...input, reason: FLOW_CUT_REASON }),
  };
  const signInOf = createSignInOfWork(accountWork);
  configureSignIn({
    database,
    accountOnly: config.xiongbaoAccount?.only === true,
    initialAdminEmails: config.auth?.initialAdminEmails ?? [],
    signedIn: (headers) => sessionFor(headers),
    accessRevokedOf: (userId) => isAccessRevoked(database, userId),
  });
  const { resolveRequestActor, identifyUser, identifyActor } =
    createRequestActor({
      singleUser: config.singleUser,
      getSession: (headers) => sessionFor(headers),
      rolesForUser: (id) =>
        asPlatform(() => rolesForRequest(roleRepository, id)),
    });
  // Each computer is pushed its network policy on the way to the action that woke it, because a
  // computer refuses every connection until one arrives (see `withPolicyPushOnWake`).
  // Device mode with no container of its own still gets a gateway: its actions go to the tenant's
  // machines, and the provider only answers lifecycle questions (audit defect #12).
  const computerProvider = computerProviderFor(
    config.tenantRuntime,
    config.computer
      ? withPolicyPushOnWake(createComputerProvider(config.computer), {
          policyForBot: (botId) => enterpriseControls()?.policyForBot(botId),
          ...(config.computer.token ? { token: config.computer.token } : {}),
          ...(config.webBotAuth ? { webBotAuth: config.webBotAuth } : {}),
        })
      : undefined,
  );

  if (computerProvider?.warm) {
    void computerProvider.warm();
  }
  // What Bots may do on their computers. Configuration supplies the deployment's default; an
  // administrator can change it while running, and a restart returns to the configured one.
  const policyStore = createPolicyStore(
    config.computer?.policy ?? DEFAULT_ACTION_POLICY,
    database,
  );
  // A boundary an administrator set is read back before the first action is decided, so a restart no
  // longer silently returns to the configured default.
  const policySource = await startup.step(() => policyStore.load());
  /*
   * And kept current afterwards.
   *
   * A boundary an administrator changes arrives at one server. Without this, every other server keeps
   * enforcing what it read at boot, so a new deny rule stops roughly one action in N while the screen
   * and the audit row both report success. See policy-listener.ts.
   */
  await startup.acquire(
    () => startPolicyListener(config.databaseUrl, policyStore),
    (listener) => listener.stop(),
  );
  // 路线图 T-15：跨副本停止转发与模型代理令牌吊销广播（单条专用 PostgreSQL LISTEN 连接）。
  replicaCoordinator = await startup.acquire(
    () =>
      startReplicaCoordinator(config.databaseUrl, {
        onRemoteStop: (signal) => remoteStopHandler?.(signal),
        onRemoteProxyRevoke: (signal) =>
          agentModel.tokens.applyRemoteRevoke(signal),
      }),
    (coordinator) => coordinator.stop(),
  );

  /*
   * Record which boundary this process started with.
   *
   * The trail records the boundary a process starts with, so later audit reads can distinguish the
   * configured default from any administrator-updated policy that was persisted before restart.
   *
   * Not awaited and never fatal. A deployment must not fail to start because its audit trail is
   * unavailable, and the row is a note for a reader rather than something the server depends on.
   */
  const bootAuditStore = createAuditStore(database);
  // The display components a Bot can draw in a turn with no browser, as the toolkit's turn reads them.
  const headlessComponents = headlessComponentCatalog({
    store: componentStore,
    audit: auditSink(bootAuditStore),
  });
  // One store: the gateway writes through it, a route reads it, and the sweep below takes the old ones out.
  const pageFrameStore = createPageFrameStore(database);
  let deliveryNotifications: (
    scope: DeliveryScope,
    input: {
      id: string;
      text: string;
      kind: "reply" | "question" | "approval";
      requestId?: string;
      turn?: string;
    },
  ) => Promise<void> = async () => {
    throw new Error("Delivery is not initialized.");
  };
  /*
   * Tells a person that a chat turn ended while they were not looking (期九·五, `threads/turn-notice.ts`).
   * Built where delivery is, below; a turn that ends before then has nobody to tell.
   */
  let turnNotifier: TurnNotifier | undefined;
  const tellInterruptedTurn = interruptedTurnTeller({
    lookup: interruptedChatTurn(database),
    notifier: () => turnNotifier,
  });
  const authoriseQuestion = async (question: PersonQuestion) => {
    const source = await sourceForCoordinationRun({
      ...question,
      botId: questionConversationBot(question),
      depth: 0,
    });
    if (question.channelId && source?.channelId !== question.channelId)
      throw new ApprovalRefusedError("The saved question source has changed.");
    if (!source)
      throw new ApprovalRefusedError(
        "That conversation is no longer available to this Bot and person.",
      );
    if (
      !(await agentProfileStore.get(
        await actorFor(question.actorId),
        question.botId,
      ))
    )
      throw new ApprovalRefusedError("That Bot is no longer available to you.");
  };
  // The board projector: approvals, runs and routines project into tasks.
  const boardProjector = createTaskProjector(
    database,
    (tenantId) => {
      // Same announce rail the channel roster listens on, so a second server
      // instance's board moves too, not just this process's sockets. The helper
      // runs the lazy statement and logs its failure; it never rejects.
      void announceTaskUpdate(database, tenantId);
    },
    quota,
  );
  /*
   * Spec I3: a run that asked its person a question parks its card in 需要操作, and the answer moves it
   * back. The questions write through the plain projector, and every card the runners finish goes through
   * `withQuestionParking`: `ask_person` lets the turn end, so a park written while it was running would be
   * overwritten by that close.
   */
  const approvalQuestions = createApprovalQuestions(
    database,
    async (question) => {
      await authoriseQuestion(question);
      if (question.initiator?.kind === "responsibility")
        await requireOpenGoal(database, question.actorId, {
          goalId: question.initiator.id,
        });
    },
    boardProjector,
  );
  const taskProjector = withQuestionParking(boardProjector, approvalQuestions);
  const storedApprovals = createApprovalStore(database, taskProjector);

  /*
   * Restart recovery (`taskProjector.reclaimAbandoned` and the run reapers) is started below, once the
   * pipeline store exists — inside `startup.acquireSync`, so importing this file never starts a timer.
   * See `recovery/abandoned-work.ts`.
   */
  /*
   * The deployment's approval service (approvals/wiring.ts): the stored approvals, told the person's
   * channel when one opens; the question store above; and a computer tool resumed only when its call
   * is really saved in the conversation it claims to come from. Everything it reads that is built
   * further down is reached through a closure, read when an approval opens, never now.
   */
  const approvalService = createServerApprovalService({
    storedApprovals,
    config,
    sourceForCoordinationRun: (run) => sourceForCoordinationRun(run),
    agentProfileStore,
    actorFor: (ownerUserId) => actorFor(ownerUserId),
    database,
    authoriseQuestion,
    routineIntelligence: {
      getThreadMessages: (input) =>
        routineIntelligence.getThreadMessages(input),
    },
    approvalComputerTools: (ownerUserId, agentId, initiator, toolName) =>
      approvalComputerTools(ownerUserId, agentId, initiator, toolName),
    review: (prompt, signal) => reviewActions(prompt, signal),
    questions: approvalQuestions,
    /*
     * An approved action is carried out by the server itself, fenced on the approval row: claimed
     * once (approved → consumed) before it runs, its answer saved once before the conversation is
     * continued, and never run again after a crash (that ends as "outcome unknown"). See
     * `docs/restart-recovery.md`. The Root-attested ports are not composed here.
     */
    settlement: "database",
    // An external employee's permission is answered by its hirer only (agents/acp/permissions.ts).
    externalAgentHirer: createAcpApprovalHirer(database),
    beforeDecision: async (ownerUserId, approvalId, decision) => {
      await requireOpenGoal(database, ownerUserId, { approvalId });
      await createDecisionReview(pipelineStore)(
        ownerUserId,
        approvalId,
        decision,
      );
    },
    // Assigned further down, once delivery is wired.
    notify: (scope, input) => deliveryNotifications(scope, input),
  });
  /*
   * The permission bridge of external employees: their agents' permission requests, weighed by the
   * same policy engine and the employee's own rules, auto-answered or opened as the hirer's
   * approvals, and the hirer's answer sent back to the computer.
   */
  const acpPermissions = startup.acquireSync(
    () =>
      createAcpPermissionBridge({
        relay: acpRelay,
        turns: acpTurnStore,
        approvals: approvalService.store,
        onDecided: (listener) => approvalService.onDecided(listener),
        policy: (candidate) => approvalService.policyOutcome(candidate),
        reopenLost: (request) => reopenLostAnswer(database, request),
        board: taskProjector,
        employee: createAcpEmployeeLoader(database, deviceStore),
        // A turn asked in a group: a status-only line in its transcript (Task 12). Bound late: the
        // group service is built further down.
        groupLine: async (input) =>
          acpGroupLine ? acpGroupLine(input) : false,
      }),
    (bridge) => bridge.dispose(),
  );
  acpPermissionBridge = acpPermissions;
  const acpRuntime = deviceAcpRuntime();
  if (acpRuntime)
    acpRuntime.onPermission = (request) => {
      void acpPermissions.onRequest(request);
    };
  // Check-ins' settings, items, run ledger and pings. See proactive/store.ts.
  const proactiveStore = createProactiveStore(database);
  // Housekeeping on a schedule: audit rows when asked for, screenshots and the check-in ledger always,
  // one timer. See audit-retention.ts.
  startup.acquireSync(
    () =>
      startRetentionSweeps(
        config.databaseUrl,
        config.auditRetentionDays,
        pageFrameStore,
        { proactive: proactiveStore },
      ),
    (resource) => resource.stop(),
  );
  /*
   * In device mode, whose machine a coworker's action runs on (tickets 017 and 018, audit defect #12).
   *
   * The coworker's owner, read from the rows that already exist (`agents/bot-owner.ts`): a Bot belongs
   * to the person who registered it, team Bot or not, and the machines in `registered_devices` are theirs. Nothing here asks the caller
   * which tenant or which device it meant — an address that came from a request body would be the
   * beginning of a very short product.
   *
   * Each task picks one of the tenant's machines and keeps it (see devices/selection.ts). A machine that
   * is away is still a valid pick: the channel parks the action in the durable queue and runs it when
   * the runner reconnects, instead of throwing it away. It never falls back to this deployment's
   * container — a person who said "run on my machine" and got a browser on somebody else's server is not
   * a degraded mode but a wrong answer.
   */
  /** The machine a person had this conversation go on with, by its own id or its thread's (`chosenFor`). */
  const chosenIn = (tenantId: string, place: string) =>
    runAsTenant(tenantId, async () => {
      const choice = await chosenFor(database, tenantId, place);
      return choice?.removed ? undefined : choice?.deviceId;
    });
  const deviceSelection = {
    // The Bot's OWNER (G01-E): a team Bot is stamped `team`, which has no machines, so the stamp is
    // not the answer for it; its profile's owner is. Read as a narrow identity lookup in bot-owner.ts.
    ownerOf: (botId: string) => ownerTenantOfBot(database, botId),
    // In the owner's own frame (device store), whoever's turn asked.
    devicesOf: (tenantId: string) => deviceStore.list(tenantId),
    isReachable: (target: DispatchTarget) => deviceChannel.isReachable(target),
    movedTo: (tenantId: string, place: string) => chosenIn(tenantId, place),
  };
  const deviceSelector = createDeviceSelector(deviceSelection);
  // Cloud mode: the one machine of a person that all their coworkers see (desktop and local apps).
  const personDevices = createPersonDeviceSelector(deviceSelection);
  const callDevices = createCallDevices(deviceSelector);
  async function deviceForBot(botId: string): Promise<DispatchTarget> {
    return await callDevices.forCall(botId);
  }
  /** What a person calls this machine of theirs, for the approval card. */
  const machineName = async ({ tenantId, deviceId }: DispatchTarget) =>
    computerCalled(deviceId, await deviceStore.list(tenantId));

  /*
   * Story RES2: projects on the person's own machines. The context answers, per action, which project
   * a coworker works in on the machine the action resolved to (and refuses rather than falls back,
   * D9), and per run what its prompt says about it. Device mode only (D7): cloud mode has no machine.
   */
  const projectStore = createProjectStore(database);
  const projectContext = createProjectContext(database, {
    /*
     * The project's AGENTS.md (or CLAUDE.md) for its prompt (期五): the same `files.read` the file
     * tools send with the project's root, to the connected machine only and never queued, and given a
     * few seconds. A machine that is offline or slow means no instructions this run, not a late one.
     */
    readFile: runnerProjectFileReader(deviceChannel),
  });
  /*
   * A run's project for its prompt: the coworker's binding on the machine it would use, or, in a run
   * pinned to a project (a project wiki round, `projects/pin.ts`), that project on its own machine,
   * read in the Bot's owner's frame like the gateway's `resolvePinned` below.
   */
  const currentProjectOf = currentProjectForPrompt(projectContext, {
    machineOf: (agentId) => deviceForBot(agentId).catch(() => null),
    tenantOf: (agentId) => ownerTenantOfBot(database, agentId),
  });
  // A project's wiki book in its owner's knowledge base, and the coworker's direct write path into it.
  const projectWikiStore = createProjectWikiStore(database);
  /*
   * The run's project for its prompt, with the project wiki index when the run is the project's
   * owner's own (`project-wiki/current-project.ts`): a colleague's run of a Team Bot the owner
   * published goes to the owner's machine and is told the project, not the owner's wiki.
   */
  const loadCurrentProjectForActor: (actorId: string) => LoadCurrentProject =
    currentProjectLoader({
      tenantRuntime: config.tenantRuntime,
      forPrompt: currentProjectOf,
      machineOf: (agentId) => deviceForBot(agentId).catch(() => null),
      wiki: projectWikiStore,
    });
  /** The coworker's usable current project, asked by the project wiki tools on every call. */
  async function usableProjectOfBot(botId: string) {
    if (config.tenantRuntime !== "device") return null;
    const machine = await deviceForBot(botId).catch(() => null);
    return machine ? projectContext.currentOf(botId, machine) : null;
  }

  /**
   * The same answer in the one form the task board takes: a machine id, or nothing.
   *
   * Asked once when a task opens, with that task's own ref and the conversation it is for, so the card
   * names the machine the task picked, or its person said there, and the task's actions follow it there. Cloud mode records no machine and neither does a
   * tenant with none paired — a conversation that happened without a device still happened, so the
   * board says nothing rather than guessing (tickets 017 and 020).
   */
  async function deviceIdForBot(
    agentId: string,
    taskRef?: string,
    conversation?: string,
  ): Promise<string | null> {
    if (config.tenantRuntime !== "device") return null;
    return await callDevices.forWork(agentId, taskRef, conversation).then(
      (target) => target.deviceId,
      () => null,
    );
  }

  /** Where the computer tools act, so their descriptions tell the model the truth (G5, 2026-11-06). */
  const computerMachine =
    config.tenantRuntime === "device"
      ? ("device" as const)
      : ("workspace" as const);
  /** Whether a coworker gets the local-app and desktop tools: the owner's own runs alone. */
  const usesDeviceApps = createLocalToolsRule({
    onDevice: computerMachine === "device",
    ownerOf: deviceSelection.ownerOf,
    devicesOf: deviceSelection.devicesOf,
    onReadFailure: (agentId, error) =>
      console.error(
        JSON.stringify({
          type: "local-tools-unread",
          agentId,
          error: error instanceof Error ? error.message : String(error),
          timestamp: new Date().toISOString(),
        }),
      ),
  });
  /**
   * Whose computer a Bot runs on: the person it acts for, unless the Bot is isolated and its owner
   * still holds the switch (`runsIsolated`, agents/isolation.ts). A provider that cannot make a
   * computer for one Bot (the one shared computer) gives every Bot a seat for the person instead.
   *
   * Facts about the Bot, not anybody's data, and asked from whoever's frame the action runs in (a
   * teammate on a Team Bot reads its owner's switch): so as `platform`, like any "who is this".
   */
  const computerSeats = computerProvider
    ? createComputerSeatResolver({
        runsIsolated: (botId) =>
          asPlatform(() => runsIsolated(database, botId)),
        bot: (botId) => asPlatform(() => botOwnership(database)(botId)),
        canIsolate: computerProvider.isolation === "per-person",
      })
    : undefined;
  const computerGateway = computerProvider
    ? createComputerGateway({
        provider: computerProvider,
        ...(computerSeats ? { seats: computerSeats } : {}),
        // Who each person's computer belongs to, for the admin list. Identity rows, so as `platform`.
        people: async (ids) =>
          new Map(
            (
              await asPlatform(() =>
                database
                  .select({
                    id: users.id,
                    name: users.name,
                    email: users.email,
                  })
                  .from(users)
                  .where(inArray(users.id, ids)),
              )
            ).map((row) => [row.id, { name: row.name, email: row.email }]),
          ),
        // Only `{ref, name}` per app, as the machine's heartbeat reported them (MCP bridge §3.4).
        deviceApps: async (machine) =>
          (await deviceStore.list(machine.tenantId)).find(
            (device) => device.deviceId === machine.deviceId,
          )?.apps ?? [],
        // --- app discovery (sub-project 3) ---
        deviceReachable: (machine) => deviceChannel.isReachable(machine),
        deviceConnectedAt: (machine) => deviceChannel.connectedAt(machine),
        rememberDeviceApp: (machine, app) =>
          deviceStore.rememberApp(machine.tenantId, machine.deviceId, app),
        // --- end app discovery ---
        /*
         * Device mode carries every action to the tenant's own machine. Cloud mode keeps the browser,
         * the files and the shell on this deployment's computer, and reaches the owner's paired
         * machine for its desktop and local apps alone.
         */
        ...(config.tenantRuntime === "device"
          ? {
              transport: createRunnerTransport(deviceChannel),
              resolveDevice: deviceForBot,
              deviceTakeovers,
              // RES2: the frame's root is the coworker's current project, never the model's.
              projects: {
                resolve: projectContext.resolve,
                // A pinned run's project, by id, on its own machine, in the Bot's owner's frame.
                resolvePinned: async (projectId, botId) =>
                  projectContext.resolvePinned(
                    projectId,
                    botId,
                    await ownerTenantOfBot(database, botId),
                  ),
              },
            }
          : {
              ownersMachine: {
                resolve: personDevices.forBot,
                transport: createRunnerTransport(deviceChannel, {
                  connectedOnly: true,
                }),
              },
            }),
        machineName,
        /*
         * Story F1, stage 2: a 分身's read-only folders on its person's own machines. Always the
         * runner's transport, even when coworkers otherwise use this deployment's container, because
         * the folder is on the machine and nowhere else. Asked per call: a removed source, or a folder
         * the machine stopped reporting, is not read. The store is built further down; this runs
         * only once a turn is underway.
         */
        folders: {
          resolve: (botId, actorId, root) =>
            avatarSourceStore.folderFor(botId, actorId, root),
          transport: createRunnerTransport(deviceChannel),
        },
        auditStore: bootAuditStore,
        approvalGate: approvalService.gate,
        // Asked before a local app's tool list starts the app on the machine (MCP bridge §4).
        approvalRefusal: approvalService.refusal,
        // The team's words for desktop clicks, sent to the device with every desktop write.
        desktopActionWords: () => approvalService.desktopActionWords(),
        // The approval store keeps one request per tool call (approval_requests_action_idx).
        desktopOneApprovalPerCall: true,
        policy: () => policyStore.get(),
        // In Postgres, so the ref a click carries resolves against the snapshot that produced it even
        // when the snapshot was taken by another server. A Map here would be blank on every replica
        // but the one that snapshotted, and the boundary would decide with no element to look at.
        snapshots: createSnapshotStore(database),
        // So wiping a profile takes the pictures of its signed-in pages with it, which is what the
        // sentence on that button already promised.
        pageFrames: pageFrameStore,
        allowPrivateHosts: config.computer?.allowPrivateHosts,
        token: config.computer?.token,
      })
    : undefined;
  // From here a cloud employee's frames can find its computer (see `cloudLink`), and the link ends with the server.
  cloudComputers = computerGateway;
  startup.acquireSync(
    () => cloudLink,
    (link) => link.close(),
  );

  /**
   * What a Bot can reach beyond its own computer.
   *
   * Built here rather than beside the component store because it needs the policy, and it needs the
   * same policy the computer gateway enforces rather than one of its own. A deployment that has said
   * "this Bot may not change anything in Jira" has said one thing, and it should not matter whether
   * the change would arrive through a browser or through a tool call.
   */
  const sandboxedStore = createSandboxedStore(database, bootAuditStore);

  /**
   * Composio, built ONCE: the client the transport calls through and the broker behind the app
   * directory are the same client, and the store below and the routes further down share it.
   *
   * ONE CLIENT, TWO SEAMS, INSTALLED TWO DIFFERENT WAYS, because the two are reached two different
   * ways. The transport is reached as a MODULE — `transportFor` maps a kind to one, exactly as the
   * builtin routines transport above is reached — so there is no constructor to hand a client to and
   * the registry is built at IMPORT TIME, long before there is configuration to read. That is why the
   * actions seam is installed globally, from here, the one place that has the key. The broker has no
   * such problem: it is an ordinary argument, passed to the store and to `createApp`.
   *
   * A DEPLOYMENT WITH NO KEY INSTALLS NEITHER, which is the state the transport is written for rather
   * than an edge of it. The seam stays null and every Composio listing and call refuses saying the
   * connector is not configured here; the store gets no broker and the app directory says the same.
   * Installing a client built from an absent key would turn all of that into a vendor error at first
   * use, which sends an operator looking for a broken Composio instead of at their own configuration.
   */
  /*
   * X5：按配置选出唯一的连接应用提供商（`selectProviderWiring`）。只配 COMPOSIO_API_KEY、不设
   * XIONGBAO_BROKER_PROVIDER 时构造的就是以前那一个 Composio 客户端；指明了却没 key、或两个 key 都配了
   * 却没指明，服务起不来（只说变量名，不说值）。Arcade 时它的 broker 桥接成本产品的形状交给 store 与路由。
   */
  const brokerWiring = selectProviderWiring(config, {
    composio: (apiKey) => createComposioClient(apiKey),
    arcade: (apiKey, options) => createArcadeClient(apiKey, options),
  });
  const composio = brokerWiring.clients.composio;
  const arcade = brokerWiring.clients.arcade;
  if (composio) useComposioClient(composio.actions);
  if (arcade) useArcadeClient(arcade.actions);
  // 部署用的 broker：adapter 的 broker 加上逐个列账号；Arcade 时是桥接后的 broker。
  /*
   * 启动时要跨所有租户做的三件事，在同一个平台帧里（不新增平台入口），放在建 store 之前：
   *
   * 一、启用检查（`assertActivatable`）：另一个提供商还持有连接时拒绝启用这一个，直接换环境变量会
   * 留下谁也撤销不了的账号。要等，启动在它失败时停下。
   *
   * 二、这个部署的存储读写哪一家的连接（`storedProvider`）。这与「哪个 broker 是活动的」是
   * 两个问题：配置指明了就是它；一个 key 都没有（key 后来撤了）时由实际持有的行说它们属于谁，于是留下的
   * Arcade 连接仍读作 Arcade 的，页面如实显示，而不是被当成 Composio 的行读丢。两家都持有行而没有活动的
   * 提供商时拒绝启动：那样的部署里启用任何一边都会被第一条拒绝，所以这里说清楚手动的出路。store、账号
   * 模式与路由都拿这一个值。
   *
   * 三、自带应用的刷新与个人版的默认应用（下面那一段）要用建好的 store，所以它在这个帧里开始、等 store
   * 建好再往下走；之后每一步仍在平台帧里。不 await：启动不等它。
   */
  const storeBuilt = Promise.withResolvers<PluginStore>();
  const storedBrokerProvider = await runAsTenant("platform", async () => {
    if (brokerWiring.provider) {
      const other = brokerWiring.provider === "arcade" ? "composio" : "arcade";
      assertActivatable(
        brokerWiring.provider,
        await connectionsHeldBy(database, other),
      );
    }
    const stored = storedProvider(
      providerDecision(config),
      await connectionOwners(database),
    );
    void (async () => {
      const pluginStore = await storeBuilt.promise;
      /*
       * 「招聘与组群」这个应用：没有它，小管家的默认授予读不到工具。添加应用不授予任何人什么。团队版只在第一次
       * 添加，管理员之后删掉就不再加回来；个人版和 Routines 一样一直在。
       */
      await ensureStaffingServer(
        pluginStore,
        staffingAppMemory(database),
      ).catch((error: unknown) =>
        console.warn(
          "[plugins] 没能添加「招聘与组群」应用，小管家暂时不会招人：",
          error instanceof Error ? error.message : error,
        ),
      );
      if (currentEdition() !== "personal") {
        await pluginStore.refreshOwnListings();
        /*
         * 同一个库从个人版换成团队版时，个人默认写下的宽授予原样生效。只提醒，不删：删掉哪些是管理员的决定。
         */
        if (await personalGrantsLeftInTeam(database))
          console.warn(
            "[plugins] 这个库里还有个人版替每位员工写下的授予（granted_by 带系统前缀）。团队版由管理员逐个授予，请在插件页核对并收回不需要的。",
          );
        return;
      }
      startup.acquireSync(
        () => ({
          stop: startPersonalDefaultApps(
            pluginStore,
            personalDeps,
            personalDefaultAppsMemory(database),
          ),
        }),
        (resource) => resource.stop(),
      );
      return ensureAlwaysOnApp(pluginStore, personalDeps);
    })().catch((error: unknown) => {
      console.warn(
        "[plugins] The built-in apps' tools could not be brought up to date:",
        error instanceof Error ? error.message : error,
      );
    });
    /*
     * 团队员工只有管理员能发布（规格 §5.2a）：上线时把普通用户发布过的退回主人，只做一次（记号在
     * `enterprise_settings`）。在这个平台帧里读哪些员工发布了，每一位的退回在它主人自己的帧里做。不 await，
     * 出错只记日志，启动照常；没做完的下次启动再做。个人版唯一的人是管理员，没有可退回的。
     */
    if (currentEdition() !== "personal")
      void returnMembersTeamBots(database)
        .catch((error: unknown) => {
          console.warn(
            "[team-bots] 没能把普通用户发布的员工退回主人，下次启动再试：",
            error instanceof Error ? error.message : error,
          );
        })
        // 外部员工不再发布给团队，不论是谁发布的。
        .then(() => returnExternalEmployees(database))
        .catch((error: unknown) => {
          console.warn(
            "[team-bots] 没能把发布过的外部员工退回招它的人，下次启动再试：",
            error instanceof Error ? error.message : error,
          );
        });
    return stored;
  });
  if (!brokerWiring.provider && storedBrokerProvider !== "composio") {
    console.warn(
      `[plugins] 没有设置任何连接应用提供商的 API key，所以没有活动的 broker：连接应用现在既不能连接也不能断开。已有的连接读作 ${BROKERED_PROFILE[storedBrokerProvider].vendor} 的。`,
    );
  }

  /*
   * 单用户安装在 broker 那边自己的名字，在 store 解析任何人的账号之前定下。每台单用户安装的
   * 那个人都是 `dev-local-user`，没有这一步，共用一把 key 的每台安装在厂商那边共用一组账号。仍记在那个
   * 共享名下的连接在这里退役（只删本地行），从不在厂商那边结束。见 `ensureSingleUserIdentity`。
   * 要登录的部署这里什么也不写，换名函数原样交回每个人自己的 id。
   */
  const vendorNameOf = vendorNameFor(
    await startup.step(() =>
      ensureSingleUserIdentity(database, {
        singleUser: config.singleUser,
        provider: brokerWiring.provider,
      }),
    ),
  );
  const builtBroker = composio
    ? brokerWithAccounts(composio)
    : arcade
      ? asComposioBroker(arcade.broker)
      : undefined;
  // store 与路由拿到的是同一个换过名的 broker：路由自己发起的授权也以这台安装自己的名字发出。
  // 平台应用目录在进程里留一分钟（`./plugins/directory-cache`）：浏览、添加、市场读的是同一份，循环按添加
  // 也不会一直替站点去问平台（规格 §5.5）。
  const composioBroker = builtBroker
    ? withDirectoryCache(underOwnName(builtBroker, vendorNameOf))
    : undefined;
  if (arcade) {
    const notice = arcadeVerifierNotice(config.publicUrl, {
      ownsProject: ownsBrokerProject(config),
    });
    if (notice) console.warn(`[plugins] ${notice}`);
  }

  /**
   * The private sign-in form and the Passwords vault. A Bot asks to be signed in; the person answers
   * in a form outside the conversation; the computer types the login. See passwords/service.ts.
   */
  /**
   * A turn that waited on a person's answer at the computer, carried on once it came: the same
   * continuation an approval's is, through the group when the turn was a group's so the reply lands on
   * the row that was waiting (期九·三). Read when it runs, long after the runners below are made.
   */
  const continueWaitingTurn = (
    routineId: string,
    input: {
      ownerUserId: string;
      botId: string;
      snapshot: ApprovalContinuation;
      result: { content: string };
      messageId: string;
      waitKey: string;
    },
    hold: HoldConversation = holdConversation,
  ) =>
    groupConversations.continueWaiting(
      input.waitKey,
      (hooks) =>
        oneAtATime(
          hold,
          continuationRunner,
        )({
          ...(hooks?.onCustom ? { onCustom: hooks.onCustom } : {}),
          ...(hooks?.onToolCall ? { onToolCall: hooks.onToolCall } : {}),
          ...(hooks?.onReasoning ? { onReasoning: hooks.onReasoning } : {}),
          ownerUserId: input.ownerUserId,
          routineId,
          agentId: input.botId,
          threadId: input.snapshot.threadId,
          instruction: "",
          initiator: input.snapshot.initiator ?? PERSON_INITIATOR,
          continuation: {
            snapshot: input.snapshot,
            result: input.result,
            messageId: input.messageId,
          },
        }),
      {
        threadId: input.snapshot.threadId,
        runRef: input.snapshot.cardRef ?? input.snapshot.runId,
      },
    );
  /** What a carried-on turn said, written into the conversation it belongs to. */
  const recordWaitReply = async ({
    ownerUserId,
    channelId,
    botId,
    text,
    messageId,
  }: {
    ownerUserId: string;
    channelId: string;
    botId: string;
    text: string;
    messageId: string;
  }) => {
    await channelStore.recordActivity(
      await actorFor(ownerUserId),
      channelId,
      { text, agentId: botId, at: new Date() },
      { id: messageId },
    );
  };
  const passwordStore = createPasswordStore(database);
  // Everybody in a group reads its row, and why it ended is not theirs to know.
  const endGroupWait = (id: string) =>
    groupConversations.endWaiting(id, GROUP_WAITING_ENDED);
  const signInTurns = createSignInTurns({
    queue: createWorkQueue(database),
    owner: workOwner("sign-in-turn"),
    request: passwordStore.request,
    hold: (turn) => holdConversation(turn),
    standing: createWaitStanding(database),
    refused: async ({ id, ownerUserId }, arranged) => {
      const reason = (await accessLost(database, ownerUserId))
        ? WAITING_ACCESS_REVOKED
        : (await stoppedInQueue(ownerUserId)) ||
            (await signInOf(ownerUserId, arranged)).cut
          ? QUEUED_CUT_REASON
          : undefined;
      if (reason) await endGroupWait(id);
      return reason;
    },
    resume: (request, hold, failed) =>
      createSignInResumer({
        database,
        resumeResponsibility: responsibilityStore.resumeWaiting,
        continueTurn: (input) => continueWaitingTurn("sign-in", input, hold),
        recordReply: recordWaitReply,
        board: taskProjector,
        endGroupWait,
        failedUnheard: failed,
      })(request),
  });
  const signInService = computerGateway
    ? createSignInService({
        store: passwordStore,
        gateway: computerGateway,
        // The admin switch, read at call time; installed further down, and absent in scripts.
        passwordManagerEnabled: async (ownerUserId) =>
          (await enterpriseControls()?.capabilityFor(
            ownerUserId,
            "passwordManager",
          )) ?? true,
        encryptionKey: config.keyEncryptionKey,
        auditStore: bootAuditStore,
        notify: createSignInNotifier({
          database,
          appUrl: config.appUrl,
          notify: (scope, input) => deliveryNotifications(scope, input),
        }),
        onResolved: signInTurns.answered,
      })
    : undefined;

  /*
   * 个人版的默认（`plugins/personal-defaults.ts`，X4）：个人版里应用列出的每个工具给每位员工，新技能给每位
   * 员工，每位员工都参与自动学习。授予在那一个人（`DEV_ACTOR`）的帧里写。团队版里包装原样放行。
   */
  const personalDeps = personalDefaultsDeps(database, DEV_ACTOR.id);
  /*
   * 共享使用批准（X3）：谁可以驾驶用到 Shared 应用团队账号的运行。批准记在员工主人名下，
   * 闸门在主人帧里只读它（`plugins/shared-use-store.ts`）。职责的触发来源由同一个存储读，读不到的职责
   * 按外部输入处理。
   */
  const sharedUseStore = createSharedUseStore(database);
  const sharedAudience = createSharedAudience(
    database,
    sharedUseStore,
    bootAuditStore,
  );
  const storeWithoutDefaults = createPluginStore({
    database,
    auditStore: bootAuditStore,
    credentials: credentialStore,
    encryptionKey: config.keyEncryptionKey,
    policy: () => policyStore.get(),
    approvalGate: approvalService.gate,
    // A connector send to other people asks the owner first. See plugins/share-target.ts.
    privateShareCheck: createPrivateShareCheck({
      approvals: approvalService.store,
    }),
    /*
     * Where a vendor sends people back, for a vendor whose client this deployment registers itself.
     *
     * The same value the connect and callback routes build, from the same config field, because it has
     * to match what was registered character for character. Undefined without a public URL, which is
     * the honest state: there is nowhere for a consent flow to come back to, so there is nothing worth
     * registering.
     */
    redirectUri: config.publicUrl
      ? redirectUriFor(config.publicUrl)
      : undefined,
    /*
     * 自定义地址和成员自己的应用发出去的请求能不能去私有地址，取服务器配置，和模型接口同一个开关：只有本地开发能
     * 放开，生产环境配置直接拒绝启动（`config.ts` 的 `privateHostsAllowed`）。
     */
    customServerPrivateHosts: config.modelEndpointsAllowPrivateHosts,
    /*
     * The same client the transport seam above was installed with, never a second one. Enabling an
     * app writes the row here and creates the auth config at the vendor, and a store holding a
     * different client from the one the call goes out through is two deployments' worth of state
     * behind one screen. Undefined without a key, which leaves enabling an app refused rather than
     * attempted.
     */
    broker: composioBroker,
    // 只有单用户安装带上换名；要登录的部署不给这个选项，store 与以前完全一样。
    ...(config.singleUser ? { personVendorId: vendorNameOf } : {}),
    /*
     * Entra on-behalf-of, for a server an admin marked as reached as the signed-in person.
     * The framed door above: the person's sign-in and the tokens minted from it are identity
     * rows read as `platform`, while the call that asks runs in the person's own frame. With it go
     * the resources the deployment registered (MICROSOFT_OAUTH_OBO_RESOURCES) and XiongBao's own API,
     * so a scope is only ever minted for a registered resource and sent to its host (X6, I-2).
     */
    ...(entra && config.auth?.microsoft
      ? {
          entra: {
            tokenFor: entra.tokenFor,
            resources: config.auth.microsoft.oboResources ?? [],
            own: xiongBaoResources(
              config.auth.microsoft.clientId,
              config.auth.microsoft.apiScope,
            ),
          },
        }
      : {}),
    /*
     * The asker's consent for a call on their own Microsoft sign-in through somebody else's Team
     * Bot, asked against the row the token is sent for (X6, re-review N-1). `teamBots` is built
     * further down; this is only called once requests run.
     */
    entraConsent: ({ actorId, botId, serverId }) =>
      teamBots.ownSignInConsent(actorId, botId, serverId),
    // 只在不是 Composio 时给：只配 COMPOSIO_API_KEY 或什么都没配、也没有 Arcade 行的部署，store 与以前一样。
    ...(storedBrokerProvider === "arcade"
      ? { brokerProvider: "arcade" as const }
      : {}),
    sharedUse: sharedAudience.gate,
    sharedAdmits: sharedAudience.admitsPerson,
    responsibilitySources: sharedUseStore.sourcesOf,
  });
  /*
   * 小管家默认会招人、组群（`staffing/default-grant.ts`）：在这个人自己的运行帧里读小管家的授予时补一次，
   * 两个版本都一样，不跨租户。
   */
  const pluginStore = withStaffingDefault(
    withPersonalDefaults(storeWithoutDefaults, personalDeps, bootAuditStore),
    {
      database,
      disabled: (avatarId) =>
        approvalService.disabledTools(currentTenant(), avatarId),
    },
  );
  /*
   * 应用的账号模式 Personal ⇄ Shared（X1）：切到 Shared 时写「写之前先问」团队规则，团队账号
   * 的身份由部署 id 铸出。
   */
  const accountModes = createAccountModeSwitch({
    store: pluginStore,
    teamRules: storedApprovals.policy,
    deploymentId,
    audit: bootAuditStore,
    ...(storedBrokerProvider === "arcade"
      ? { provider: "arcade" as const }
      : {}),
  });

  // Logo metadata is optional; a vendor outage must not prevent the API from starting.
  if (composio) {
    void backfillComposioLogos(database, composio.broker).catch(() => {
      console.warn(
        "Composio app logos could not be updated. Existing icons remain available; missing logos will be retried on the next restart.",
      );
    });
  }

  /*
   * 个人版：先替还没做过选择的人把「改动之前先问」打开，再开始任何授予（下面的常开应用与默认应用）。写不进去
   * 只记警告：之后每一次给员工应用动作之前都会再写一次，写不进去那次就不给。
   */
  await ensurePersonalAskBeforeChanges(personalDeps).catch((error: unknown) =>
    console.warn(
      `[plugins] 没能在启动时打开「改动之前先问」，给员工应用动作之前会再试：${error instanceof Error ? error.message : String(error)}`,
    ),
  );
  /*
   * 自带应用（Routines、Google Drive、百度网盘）保存的工具，刷新到这一版的代码（见
   * `refreshOwnListings`）。跨所有租户读 `mcp_servers`、按每台服务器的 tenant 写 `mcp_tools`，所以
   * 在平台帧里跑。不 await：启动不等它，失败只记日志，保存的清单照常可用，下次启动再试。
   *
   * X5：同一个平台帧里先做连接应用提供商的启用检查（`assertActivatable`）：另一个提供商还持有
   * 连接时拒绝启用这一个，直接换环境变量会留下谁也撤销不了的账号。这一步要等，启动在它失败时停下。
   *
   * 个人版里还要在刷新之后把 Routines 加上（没有时）并把每个应用的全部工具给每位员工
   * （`ensureAlwaysOnApp`，先刷新、后授予，所以这一版新加的工具同一次启动就到每位员工手上）。两件事放在
   * 同一条链上，不会有两次刷新同时替换同一个应用的工具行。
   *
   * 个人版的默认应用（Parallel 联网搜索）也在这同一个平台帧里开始：添加应用、要它的工具都是写 `team` 行的
   * 服务器级的事；重试的计时器在这一帧里排下，之后每一次重试仍在平台帧里。授予由 `personalDeps` 在那个人
   * 自己的帧里写。
   */
  // 平台帧在上面（建 store 之前）已经打开，里面那一段等的就是这一下：store 建好了，开始刷新与默认应用。
  storeBuilt.resolve(pluginStore);

  if (currentEdition() === "personal") {
    /*
     * 个人版的技能与学习（X4）。每一步失败都只是警告：每位员工第一次被列出或运行时会再查一次，下一次启动
     * 也会再试。它们只碰那个人自己的行和部署的学习设置，在他自己的帧里做。
     */
    const warnPersonal = (what: string) => (error: unknown) =>
      console.warn(
        `[plugins] ${what}，下一次启动会再试：${error instanceof Error ? error.message : String(error)}`,
      );
    await ensurePersonalSkills(pluginStore, personalDeps).catch(
      warnPersonal("没能在启动时把技能给每位员工"),
    );
    await ensurePersonalSkillsOwned(database, DEV_ACTOR, bootAuditStore).catch(
      warnPersonal("没能把你写的技能记为你的"),
    );
    await ensurePersonalLearning(personalDeps, bootAuditStore).catch(
      warnPersonal("没能让每位员工都参与自动学习"),
    );
  }

  /*
   * 工具按旧版清单读法存下的 Composio 应用，重新列一次，让升级上来的部署记下和全新安装一样的东西
   * （见 `relistOutdatedBrokeredApps`）。只有配置了 Composio 才启动。不 await；还有应用落后就按退避
   * 间隔重试，退避表每一档都走到，在最长一档上连续失败 3 次才放弃；同一个应用只报一次。每一轮跨所有租户读写 `mcp_servers`/`mcp_tools`，所以在平台帧里跑。
   */
  if (composio) {
    startup.acquireSync(
      () => ({
        stop: startBrokeredRelist({
          relistOutdatedBrokeredApps: (options) =>
            runAsTenant("platform", () =>
              pluginStore.relistOutdatedBrokeredApps(options),
            ),
        }),
      }),
      (resource) => resource.stop(),
    );
  }

  /**
   * Routines, and the one moment its tools are told what to act on.
   *
   * The builtin transport is reached as a MODULE — `transportFor` maps a kind to one — so there is no
   * constructor to hand a store to and no request-time seam either: the transport registry is built at
   * import time, long before there is a database. So the store is installed here, once, from the place
   * that already owns building stores. Without this call the four tools are advertised and every one of
   * them refuses, which is the honest behaviour for a deployment that never wired it, and would be a
   * silent outage for this one.
   */
  const routineStore = createRoutineStore(database);
  useRoutineTools(routineStore);
  // 个人版的常开应用、技能与学习在上面 `ensureAlwaysOnApp` 一段里接上（X4）。
  const responsibilityStore = createResponsibilityStore(database, {
    resolveTarget: async (ownerUserId, agentId, channelId) => {
      const actor = await actorFor(ownerUserId);
      const [bot, channel] = await Promise.all([
        agentProfileStore.get(actor, agentId),
        channelStore.get(actor, channelId),
      ]);
      return bot && channel?.active && channel.agentIds.includes(agentId)
        ? { threadId: channel.threadId }
        : null;
    },
  });
  const responsibilityBindings = createResponsibilityBindingStore(database, {
    store: credentialStore,
    reader: credentialStore,
    encryptionKey: config.keyEncryptionKey,
  });
  /*
   * Event triggers. Every kind authenticates with its vendor's own scheme and then goes through the
   * responsibility engine's one ingest (event + run + queue in one transaction), so dispatch is the
   * same headless AG-UI path as every other responsibility run. `responsibilityEngine` is read at
   * delivery time, long after it is constructed further down.
   */
  /*
   * Slack access: the owner's own linked Slack identity comes from the delivery bindings (read at call
   * time; `deliveryStore` is built further down), and channel membership from the Slack pairing via
   * `useSlackChannelMembership`. Until the pairing installs that, Slack triggers are refused.
   */
  const slackAccess = slackAccessFrom(async (ownerUserId, teamId) => {
    const bindings = await deliveryStore.listBindings(ownerUserId);
    return (
      bindings.find(
        (binding) =>
          binding.transport === "slack" &&
          binding.realm === teamId &&
          binding.enabled,
      )?.identity ?? null
    );
  });
  const responsibilityTriggerStore = createTriggerStore(
    database,
    {
      store: credentialStore,
      reader: credentialStore,
      encryptionKey: config.keyEncryptionKey,
    },
    { slackAccess },
  );
  const triggerIngressDeps = {
    directory: responsibilityTriggerStore.directory,
    ingest: (event: unknown) => responsibilityEngine.ingest(event),
    auditStore: bootAuditStore,
  };
  const inboundEmail = inboundEmailConfigFromEnv(process.env);
  const responsibilityTriggers = {
    store: responsibilityTriggerStore,
    emailDomain: inboundEmail?.domain ?? null,
    ingressRoutes: createTriggerIngressRoutes(triggerIngressDeps),
    emailRoutes: inboundEmail
      ? createEmailTriggerRoutes({
          ...triggerIngressDeps,
          config: inboundEmail,
          verify: createSnsVerifier(fetchSnsText),
          confirmSubscription: fetchSnsText,
        })
      : null,
  };
  // The Slack pairing calls `ingestSlackEvent` from responsibilities/slack.ts; this installs it.
  useSlackTriggerIngest(
    createSlackTriggerIngest({ ...triggerIngressDeps, slackAccess }),
  );
  // Bots manage triggers from chat through the builtin Routines transport; keys never reach the model.
  useTriggerTools({
    triggers: responsibilityTriggerStore,
    responsibilities: responsibilityStore,
    publicUrl: config.publicUrl ?? null,
    emailDomain: inboundEmail?.domain ?? null,
  });
  // And goals, through the same transport: asked for a goal, a Bot makes one. See chat-tools.ts.
  useGoalTools({
    store: responsibilityStore,
    // Read when a goal is run, long after the engine further down is made.
    engine: { ingest: (event) => responsibilityEngine.ingest(event) },
    conversationFor: routineStore.conversationFor,
    linkRoutine: routineStore.linkGoal,
  });

  /**
   * Where a Bot handing work to another gets decided.
   *
   * The queue is the durable one, shared with the idle-computer culler and with routines: durable
   * work claimed by whichever replica gets to it, leased so a dead replica's work comes back. A hop is
   * that, because the Bot being addressed will very likely run on a different pod from the Bot that
   * addressed it, and a hop held in memory is lost the moment either is rescheduled.
   */
  const handoffDesk = createHandoffDesk({
    queue: markedAtCut(database, createWorkQueue(database)),
    profiles: agentProfileStore,
    // Read per hop and never held, so revoking a grant applies to the next hop rather than after a
    // restart.
    mayAddress: async (fromBotId, toBotId) =>
      (
        await pluginStore
          .botsReachableFrom(fromBotId)
          // A grant that cannot be read is not a grant. Failing closed here costs a hop; failing open
          // would let a Bot address one nobody gave it because the database blinked.
          .catch(() => [] as string[])
      ).includes(toBotId),
    // The same grants, listed, so a name that matches no Bot is answered with the ones it may ask.
    addressable: (fromBotId) => pluginStore.botsReachableFrom(fromBotId),
    computerChanged: (userId, deviceId, since) =>
      runAsTenant(userId, () =>
        computerChangedSince(database, userId, deviceId, since),
      ),
    /*
     * Deferred rather than passed directly, because `actorFor` is defined further down with the rest
     * of the run-building collaborators. It is only ever called during a hop, long after this module
     * has finished loading.
     */
    actorFor: (userId) =>
      // Null rather than a throw: see the seam's own note. A role that cannot be read is not a role,
      // and the hop is refused with a sentence rather than ending the run in silence.
      actorFor(userId).catch(() => null),
    auditStore: bootAuditStore,
    caps: config.handoff,
    // The asking conversation, told it is now waiting on the Bot it asked. See `onOffered`.
    onOffered: (threadId) => channelStore.signalWork(threadId),
  });

  // The deployment's own boot notes, so `platform`: unframed they were `system`, which every tenant's
  // trail shows (G01).
  void recordPlatformAuditEvent(bootAuditStore, {
    eventType: "computer.policy_loaded",
    targetType: "policy",
    initiator: DEPLOYMENT_INITIATOR,
    payload: {
      ...policyStore.get(),
      source:
        policySource === "the database"
          ? "an administrator, saved in this deployment"
          : config.computer?.policy
            ? "configuration"
            : "the built-in default",
      note:
        policySource === "the database"
          ? "Set while running and kept. A restart returns to this."
          : "The deployment default. Anything an administrator sets from here is kept.",
    },
  }).catch(() => undefined);

  /*
   * Record whether each Bot has a computer of its own.
   *
   * A shared provider is a fine way to run on a laptop, but the shared isolation state must be visible
   * rather than inferred.
   */
  const isolation = describeComputerIsolation(computerProvider);

  void recordPlatformAuditEvent(bootAuditStore, {
    eventType: "computer.isolation_loaded",
    targetType: "computer",
    initiator: DEPLOYMENT_INITIATOR,
    payload: {
      isolation: isolation.isolation,
      note: isolation.note,
    },
  }).catch(() => undefined);

  console.info(
    JSON.stringify({
      type: "computer-isolation",
      provider: computerProvider ? computerProvider.name : "none",
      isolation: isolation.isolation,
      ...(isolation.warning ? { warning: isolation.warning } : {}),
    }),
  );
  // Which computer a coworker acts on, and why, once per boot. Production with TENANT_RUNTIME unset
  // is `device` (F6), so a deployment whose Bots now ask for a paired machine can see the reason here.
  console.info(
    JSON.stringify({
      type: "tenant-runtime",
      runtime: config.tenantRuntime,
      reason: config.tenantRuntimeReason,
    }),
  );
  /**
   * One Bot's endpoint must not take down the platform.
   *
   * Restarting a remote agent while a run is in flight resets the socket. The rejection reaches the top
   * of the process, and Bun kills the whole server: every other person's conversation, every other Bot
   * and the admin surface go with it, because somebody redeployed their own agent.
   *
   * That blast radius is created by design the moment people can register their own endpoints,
   * so it belongs to that feature. A remote agent is untrusted infrastructure: it will restart, it will
   * time out, it will close a stream halfway through, and none of that is exceptional.
   *
   * Logged loudly rather than swallowed. A process that hides unhandled rejections is worse than one
   * that dies, so this prints the full reason and keeps serving; what it must never do is stay quiet.
   */
  process.on("unhandledRejection", (reason) => {
    console.error(
      JSON.stringify({
        type: "unhandled-rejection",
        message: reason instanceof Error ? reason.message : String(reason),
        code:
          reason && typeof reason === "object" && "code" in reason
            ? String((reason as { code: unknown }).code)
            : undefined,
        note: "The server kept running. A remote agent's connection failing must not stop everyone else.",
      }),
    );
  });

  /**
   * The watch on Bot streams, built once and shared by every run.
   *
   * It has to outlive the request that opens a stream: the sweep that notices a silent one is still
   * running long after the run request has been answered, because in Intelligence mode that request is
   * answered in about a second and the Bot keeps writing for as long as it has something to say.
   *
   * The same audit store as everything else, so a Bot that hangs is recorded beside what Bots do.
   */
  const stallGuard = createStallGuard({
    stallMs: config.agentStallTimeoutMs,
    auditStore: bootAuditStore,
  });

  // Before anything reads the model environment: blank base URLs removed, Anthropic given its `/v1`.
  normalizeModelBaseUrls();
  // DeepSeek 的思考模式（期三）：员工对话默认开着，`DEEPSEEK_THINKING=disabled` 关掉，由员工的模型自己写明；
  // 这里装的只管没写 `thinking` 的辅助请求（路由、起标题），`DEEPSEEK_THINKING=enabled` 时不装。
  // 见 models/deepseek-thinking.ts。
  const auxiliaryThinkingOff = installDeepSeekThinkingOff();
  console.info(
    JSON.stringify({
      type: "deepseek-thinking",
      thinking: deepSeekThinkingOff() ? "disabled" : "enabled",
      auxiliary: auxiliaryThinkingOff ? "disabled" : "enabled",
    }),
  );
  const runtimeModel = runtimeModelForEnvironment(tenantPackage.model);
  // And before any Bot's model is resolved: behind a gateway, the API that model takes tools on (chooseOpenAIApi).
  if (chooseOpenAIApi(runtimeModel) === "responses")
    console.info(
      JSON.stringify({
        type: "openai-api",
        api: "responses",
        model: runtimeModel.defaultModel,
        message: `${runtimeModel.defaultModel} takes tools only through the Responses API, so the built-in Bots call /responses at OPENAI_BASE_URL. Set XIONGBAO_OPENAI_API=chat to call /chat/completions instead.`,
      }),
    );

  /** The deployment's model key, resolved per call so a credential rotated a moment ago is used next. */
  const resolveRuntimeModelApiKey = () =>
    resolveModelApiKey({
      encryptionKey: config.keyEncryptionKey,
      reader: credentialStore,
      provider: runtimeModel.provider,
      keyId: tenantPackage.model.credentialSecretRef,
      environment: process.env,
    });
  /*
   * 部署默认模型的凭据从哪儿来（F03）：就绪检查和开卡前的预检按这一份判断，和运行读的是同一个密钥、同一个套餐。
   * 见 `models/run-credential.ts`。
   */
  const deploymentCredential: DeploymentCredential = {
    plan: () => Boolean(runtimeModel.plan),
    apiKey: resolveRuntimeModelApiKey,
    // 绑定算不算数，用运行自己的解析器：密钥解不开时运行回落到部署默认，这里也不算有绑定。
    // 严格读：读库出错不算「没绑定」，预检放行，交给运行自己判断（F03 复核）。
    bound: async (agentId) =>
      (await resolveNamedAgentModel(agentId, { strict: true })) !== null,
  };
  // 外部员工没有自己的模型时用的默认模型（期八·一，规格 §8.3）：和内置员工每轮解析的是同一个。
  agentModelDeployment = async () => {
    const key = await resolveRuntimeModelApiKey();
    return key ? deploymentModel(runtimeModel, key) : undefined;
  };

  /*
   * Kept, with a stamp naming the key it asked about, so the setup checklist can repeat the answer
   * for that key and say "not checked yet" for any other: whether the key can call the model the Bots
   * run on. A key without access to it otherwise passes every start-up check and fails at the first
   * message, in front of whoever sent it. The checklist's "Check again" asks again through the same
   * function. Never rejects: a failed read reads as not checked.
   */
  const checkModelAvailability = () =>
    reportModelAvailability({
      provider: runtimeModel.provider,
      model: runtimeModel.defaultModel,
      apiKey: resolveRuntimeModelApiKey,
    });
  /*
   * Where nobody is behind a read of the deployment's own model key, it is read as `platform` (G01):
   * the check at boot, and the model list's reads at boot, on its timer and on a provider's refusal.
   * The key is the deployment's (`credentialSecretRef`, a `system` row), never a person's.
   */
  const asDeployment = <T>(work: () => T): T => asPlatform(work);
  // At boot there is nobody to act as: the deployment's own key is read as `platform` (G01).
  const modelCheckAtBoot = asDeployment(async () => {
    const { stamp } = await modelKeyOf({
      plan: Boolean(runtimeModel.plan),
      provider: runtimeModel.provider,
      keyId: tenantPackage.model.credentialSecretRef,
      credentials: credentialStore,
      environment: process.env,
    });
    return { outcome: await checkModelAvailability(), stamp };
  }).catch(() => undefined);

  const intentRouter = createIntentRouter({
    complete: createModelCompleter({
      model: runtimeModel,
      /*
       * Picking a Bot sits between send and the conversation opening; see `routingModelFor`. Never a
       * model the admin's allowlist leaves out: the router then stays on the deployment's own model,
       * which the allowlist already governs for every run.
       */
      fastModel: () => {
        const fast = routingModelFor(runtimeModel, process.env);
        const allowlist =
          enterpriseControls()?.snapshot()?.settings.modelAllowlist;
        return fast &&
          (!allowlist?.enabled ||
            allowlist.models.includes(`${runtimeModel.provider}/${fast}`))
          ? fast
          : undefined;
      },
      resolveApiKey: resolveRuntimeModelApiKey,
    }),
  });

  /**
   * Pass one of tool selection, on the model the built-in Bots run on: their key, or their plan's
   * harness. See `createSkillChooser`. Built once rather than per request, because it holds nothing
   * about a person.
   */
  const chooseSkills = createSkillChooser(
    runtimeModel,
    resolveRuntimeModelApiKey,
  );

  /**
   * The approval reviewer's model: the deployment's own, with its key or on its plan's harness (see
   * `createModelCompleter`). It fails closed on an error or a timeout (`reviewAction`).
   */
  const reviewActions = createModelCompleter({
    model: runtimeModel,
    resolveApiKey: resolveRuntimeModelApiKey,
  });

  /**
   * M5: a read for one of admin drafting routes, across every person when the request
   * holds the admin capability (`requireAdminUser` in app.ts mounts it), as the audit list reads as
   * `platform` (G01-E P7). Anyone else reads in their own frame; the routes answer them with
   * `requireAdmin` before any read.
   */
  const adminRead = <T>(work: () => T): T =>
    capabilityFor(currentTenant()) === "admin" ? asPlatform(work) : work();

  /**
   * Writes a boundary from an admin's description, and reads it back (computer/policy-translate.ts),
   * and likewise team approval rules, a Bot's actions in one app, the network allowlist and the
   * guidance for auto-review. The deployment's own
   * model, with longer to answer than the router: an admin pressed a button and is waiting for a rule,
   * which is a longer answer than a router's one name, and a reasoning model spends seconds before it
   * starts.
   */
  const writeBoundaries = createModelCompleter({
    model: runtimeModel,
    resolveApiKey: resolveRuntimeModelApiKey,
    timeoutMs: 45_000,
    // Room for the thinking a current Claude model does before it answers, which counts against it.
    maxTokens: 16_000,
  });

  /**
   * Reads an admin's question about the audit trail as filters, and reads the filters back
   * (audit-ask.ts). The deployment's own model, given as long as a boundary's writer
   * for the same reason: an admin pressed Ask and is waiting.
   */
  const askTheAuditTrail = createModelCompleter({
    model: runtimeModel,
    resolveApiKey: resolveRuntimeModelApiKey,
    timeoutMs: 45_000,
    maxTokens: 16_000,
  });

  /** Reads "what would happen if…" as one action (what-if.ts), for an admin who pressed Ask. */
  const readWhatIfQuestions = createModelCompleter({
    model: runtimeModel,
    resolveApiKey: resolveRuntimeModelApiKey,
    timeoutMs: 45_000,
    maxTokens: 16_000,
  });

  /**
   * The models a person may pick for a Bot's run, and how hard each can think, asked of whatever
   * serves the model: the provider, the gateway in OPENAI_BASE_URL, or a signed-in plan's own listing.
   * One person on their own machine picks from all of them; in a team, people pick among the models an
   * admin allowed (Admin, Providers), and get the default until there are any. Read now and then every
   * few hours in the background, and early when a provider refuses a model; never per message.
   */
  const modelCatalogue = createModelCatalogue({
    model: runtimeModel,
    // A picker or a run reads in its own request's frame; the background reads have none.
    apiKey: () =>
      isTenantFramed()
        ? resolveRuntimeModelApiKey()
        : asDeployment(resolveRuntimeModelApiKey),
    ...(config.singleUser
      ? {}
      : {
          allowlist: () =>
            enterpriseControls()?.snapshot()?.settings.modelAllowlist,
        }),
  });
  startup.acquireSync(
    () => modelCatalogue.start(),
    (stop) => stop(),
  );
  // 一轮之内的压缩问模型窗口时读这里（期七，`models/context-window.ts`）。
  configureContextWindowSource((provider, modelName, baseUrl) =>
    modelCatalogue.contextWindowFor(provider, modelName, baseUrl),
  );
  // 桌面截图要不要当图片交给模型时读这里（`models/image-input.ts`）。
  configureImageInputSource((provider, modelName, baseUrl) =>
    modelCatalogue.acceptsImagesFor(provider, modelName, baseUrl),
  );

  // 模型库和平台体验模型里的一条、员工设置里选的部署模型，这一次能不能用、叫什么（`models/model-picks.ts`）。
  const modelPicks = createModelPicks({
    database,
    allowed: async () =>
      (await modelCatalogue.read()).models.map((model) => model.id),
    ...(config.singleUser
      ? {}
      : {
          allowlist: () =>
            enterpriseControls()?.snapshot()?.settings.modelAllowlist,
        }),
    plan: Boolean(runtimeModel.plan),
  });
  /**
   * 员工平时用的部署模型：它设置里选的那一个，没选就是部署默认的。不经过一次运行的调用（压缩、本地学习、
   * 抽记忆）按它构建，免得员工设置里选了便宜的，背后还在用默认的。在员工主人的租户帧里问。
   */
  const deploymentModelFor = async (agentId: string) => {
    const key = await resolveRuntimeModelApiKey();
    if (!key) return undefined;
    const own = await modelPicks.employeeModel(agentId);
    return deploymentModel(
      own ? { ...runtimeModel, defaultModel: own } : runtimeModel,
      key,
    );
  };

  /** 期七：子代理指定了模型的线程（线程编号 → 模型名），只在那一次运行期间有。`createSubagents` 写，选模型时读。 */
  const subagentModelPins = new Map<string, string>();

  /** Each person's pick per conversation, saved through `/api/channels/:id/model` and read per run. */
  const modelChoices = createModelChoices({
    database,
    model: runtimeModel,
    catalogue: modelCatalogue,
    binding: (value) => modelPicks.binding(value, "person"),
  });

  /** 没绑模型的员工在这个对话里用哪个模型：运行前的检查和开卡前的预检问同一个。 */
  const unboundModelOf = createUnboundModelOf({
    asActor: runAsTenant,
    employeeModel: modelPicks.employeeModel,
    forRun: modelChoices.forRun,
    resolve: (agentId, options) => resolveNamedAgentModel(agentId, options),
  });

  const hostAccessBroker = createHostAccessBroker(Date.now, {
    approvalGate: approvalService.gate,
    commandPolicy: (actorId) => approvalService.hostCommandPolicy(actorId),
  });

  // Tools run here, not in the browser. Each connector still executes through the plugin store, so the
  // grant, the policy and the audit row are exactly where they were. Host-folder tools are also
  // server-dispatched: the selected Bot and the signed-in owner are bound here, then the desktop worker
  // receives only opaque grant ids and relative paths.
  // A person's memory, in XiongBao's own tables; see memory/store.ts.
  const personalMemoryStore = createMemoryStore(database);
  // A person's knowledge base (D08): read by their bound Wakers through two tools, edited at /api/knowledge.
  const knowledgeStore = createKnowledgeStore(database);
  // Its generate and update jobs: queued here, run by the project wiki runner.
  const projectWikiJobStore = createProjectWikiJobStore(database);
  const memoryIngestion = createMemoryIngestion({
    store: personalMemoryStore,
    plugins: pluginStore,
    // 按语义挑记忆（`XIONGBAO_EMBEDDING_*`，没配就按词挑）：出站和模型地址同一道校验。
    vectors: createMemoryVectors({
      store: createEmbeddingStore(database),
      embed: { outbound: modelOutbound },
    }),
    canUseBot: async (owner, bot) =>
      (await pluginStore.agentOwner(bot)) === owner ||
      (await agentProfileStore.get(await actorFor(owner), bot)) !== null,
  });
  /*
   * Memory sources and background research, on by default for each person and Bot, and never switched
   * back on once the person turns one down. See memory/defaults.ts. Each entry runs as the person it
   * is for, whose rows the defaults are (G01).
   */
  const memoryDefaults = createMemoryDefaults({
    database,
    ingestion: memoryIngestion,
    sources: config.memoryDefaults.sources,
    research: config.memoryDefaults.research,
    edition: config.edition,
    channelBots: async (ownerUserId, channelId) =>
      (await channelStore.get(await actorFor(ownerUserId), channelId))
        ?.agentIds ?? null,
    // The same rule research delivery uses, read when a person speaks (long after it is defined).
    canDeliver: async (ownerUserId, channelId, agentId) =>
      (await deliveryScopeFor(ownerUserId, channelId, agentId)) !== null,
    mintThreadId: () => threadIdentity.mint(),
    // Read when a Bot turn starts, long after `teamBots` below is defined.
    publishedByAnother: (ownerUserId, agentId) =>
      teamBots.publishedByAnother(ownerUserId, agentId),
  });
  personSpoke = (ownerUserId, channelId) =>
    runAsTenant(ownerUserId, () =>
      memoryDefaults.personSpoke(ownerUserId, channelId),
    );
  /*
   * Nothing of it in the personal edition: no memory in a turn, no sync. See memory/runtime.ts. A
   * Bot's turn switches on its memory sources as the person it is for (G01); the sweep runs as
   * `platform` and each person's rows are synced and mirrored as that person (memory/store.ts).
   */
  const memoryRuntime = createMemoryRuntime({
    edition: config.edition,
    defaults: {
      botTurn: (ownerUserId, botId) =>
        runAsTenant(ownerUserId, () =>
          memoryDefaults.botTurn(ownerUserId, botId),
        ),
    },
    ingestion: memoryIngestion,
  });
  /** Whether a thread is a chat app group thread's own conversation, which is never given memory. */
  const isImThread = createImThreadCheck(database);
  const loadMemoryForActor = memoryRuntime.loadForActor;
  startup.acquireSync(
    () => repeatAfterEach(memoryRuntime.sweep, 60_000),
    (resource) => resource.stop(),
  );
  // Follow-ups a Bot schedules for itself, on the shared work queue. See agents/wake-up.ts.
  const wakeUpStore = createWakeUpStore(database, {
    auditStore: bootAuditStore,
  });
  // 心跳：员工隔一段时间自己醒来、照清单检查（期 3·3.1）。下一次醒来排在共用的队列上。见 heartbeat/。
  const heartbeatStore = createHeartbeatStore(database, {
    queue: createWorkQueue(database),
  });
  /** Team Bots: published Bots, their audiences, and teammates' consent to their own accounts. */
  const teamBots = createTeamBots({
    database,
    connectedServers: async (userId) =>
      new Set(
        [
          ...(await pluginStore.connectionsFor(userId)),
          ...(await pluginStore.brokeredConnectionsFor(userId)),
        ].map((connection) => connection.serverId),
      ),
  });
  /*
   * What a check-in may read: the apps each person connected with their own account, through the
   * tools that say they only read, and never another person's account through a Team Bot. See
   * proactive/scope.ts and proactive/restriction.ts. Read afresh per question, so a connection
   * withdrawn or a label changed applies on the next call.
   *
   * M3: plugin store says per server whose credential it runs on (`ownCredential`) and per
   * tool whether its catalogue labels it a read (`labelledRead`), and lists a person's own connections
   * (`ownConnections`). Until the plugins session brings those, they are read from what this store
   * has: a server is the person's own where they hold a connection to it (their OAuth grant or their
   * brokered account), and a tool reads where it is recorded as a read and not destructive.
   */
  const ownConnections = async (userId: string) =>
    new Set(
      [
        ...(await pluginStore.connectionsFor(userId)),
        ...(await pluginStore.brokeredConnectionsFor(userId)),
      ].map((connection) => connection.serverId),
    );
  const checkInScope = createCheckInScope({
    catalogue: checkInCatalogue(pluginStore),
    ownConnections,
    unaskedOwnAccount: (ownerUserId, agentId) =>
      teamBots.unaskedOwnAccount(ownerUserId, agentId),
  });

  /*
   * Every tool a run is granted, less the ones disabled for this person and Bot (SEC1 D4): a `deny`
   * in the team's, the Bot owner's or the person's own rules leaves it out of what the model is
   * offered, and the approval gate behind each one still refuses it if it is called anyway.
   */
  const loadToolsForActor =
    (actorId: string, initiator: AuditInitiator = PERSON_INITIATOR) =>
    async (botId: string) => {
      const [tools, disabled] = await Promise.all([
        loadGrantedToolsForActor(actorId, initiator, botId),
        approvalService.disabledTools(actorId, botId),
      ]);
      // 关掉 `accept_task` 就是这位员工不走三步：交付和延期跟着不给。关掉 `generate_video` 也不给 `check_video`。
      return offeredMediaTools(
        offeredDeliveryTools(tools.filter((tool) => !disabled(tool.ref))),
      );
    };
  /**
   * 交付待验收的通知（`tasks/briefing.ts` `createTaskNotices().handin`）：通知出口要等投递路由建好才有，所以
   * 在下面 `taskNotices` 建好时接上。
   */
  let handInNotice:
    | ((tenantId: string, taskId: string) => Promise<unknown>)
    | undefined;
  /**
   * The delivery loop's followed cards and the gate a hand-in passes (spec 2026-11-15-delivery-loop). A
   * hand-in that moves a card to 等验收 tells the person (`notifyOnHandIn`), the coworker's own and an
   * external employee's alike.
   */
  const deliveryLoop = notifyOnHandIn(
    createDelivery(database),
    async (tenantId, taskId) => handInNotice?.(tenantId, taskId),
  );
  const evidenceGate = createEvidenceGate(database, {
    fileProbe: computerGateway
      ? async ({ tenantId, agentId, path }) =>
          computerGateway.statFile(
            await computerGateway.seatFor(agentId, tenantId),
            { path, allowDevice: true },
          )
      : undefined,
    // The delivery checks read a structured file or a summary's source (`tasks/file-evidence.ts`).
    fileReader: computerGateway
      ? async ({ tenantId, agentId, path, signal }) =>
          computerGateway.readForCheck(
            await computerGateway.seatFor(agentId, tenantId),
            { path, maxBytes: CHECK_READ_MAX, allowDevice: true },
            signal,
          )
      : undefined,
    // Office files (.xlsx/.docx/.pptx) are read whole for their structure check (`tasks/file-integrity.ts`).
    contentReader: computerGateway
      ? createGatewayFileReader(computerGateway)
      : undefined,
    appProbe: computerGateway ? createAppProbe(computerGateway) : undefined,
  });
  /*
   * 交付时把工作区文件另存一份（`tasks/delivery-copies.ts`）。只读部署自己的电脑：在本人自己电脑上干活的员工，
   * 文件不搬到服务器上来（不带 `allowDevice`），交付卡照实写没有留底。
   */
  const deliveryCopies = computerGateway
    ? createDeliveryCopies(
        database,
        ({ tenantId, agentId, path, maxBytes, signal }) =>
          runAsTenant(tenantId, async () =>
            computerGateway.readForCheck(
              await computerGateway.seatFor(agentId, tenantId),
              { path, maxBytes },
              signal,
            ),
          ),
      )
    : undefined;
  // 一轮没交付就结束、带着写过的文件进等验收的卡，也留底。
  const closingBoard = deliveryCopies
    ? withDeliveryCopies(taskProjector, deliveryCopies)
    : taskProjector;
  /*
   * External employees walk the same three steps, the server walking them for them (spec §9,
   * `agents/acp/delivery.ts`): their 「预计 16:00」 is read on the person's saved zone.
   */
  const acpDelivery = createAcpDelivery({
    delivery: deliveryLoop,
    gate: evidenceGate,
    // Work handed to an external employee with `@` (派活) is followed; a question in its own chat is not.
    dispatched: channelDispatched(database),
    timeZone: async (tenantId) =>
      (await readWorkHours(database, tenantId)).timeZone,
  });
  const acpRuntimeForDelivery = deviceAcpRuntime();
  if (acpRuntimeForDelivery) acpRuntimeForDelivery.delivery = acpDelivery;
  /*
   * 联网搜索与爬虫服务（期五 B）：开机读一次 `XIONGBAO_SEARCH_*`、`XIONGBAO_CRAWL_*`。没配也照样给员工工具，
   * 工具调用时用中文说明没配置（单镜像部署默认就是这样）。
   */
  const webSearchSetup = resolveSearchProvider();
  const webCrawlSetup = resolveCrawlService();
  if (webSearchSetup.problem) console.info(`[web] ${webSearchSetup.problem}`);
  if (webCrawlSetup.problem)
    console.info(
      `[web] ${webCrawlSetup.problem}web_crawl 使用进程内的简易爬取。`,
    );
  /**
   * Where a long output is kept for a Bot: its own workspace, written through the computer gateway. Asked
   * at the call, not here, whether this Bot has a computer this person may use; without one it writes
   * nothing and the caller falls back. Held by the web tools and by a subagent's answer alike.
   */
  const workspaceSinkFor = (
    actorId: string,
    botId: string,
    initiator: AuditInitiator,
  ) =>
    lazyWorkspaceOutputSink(() =>
      runAsTenant(actorId, async () => {
        if (!computerGateway) return undefined;
        const actor = await actorFor(actorId);
        const profile = await agentProfileStore.get(actor, botId);
        if (!profile || !canUseComputer(profile, actor)) return undefined;
        return {
          gateway: computerGateway,
          seat: await computerGateway.seatFor(botId, actor.id),
          actor: { id: actor.id, userId: actor.id, initiator },
        };
      }),
    );
  /** What `save-tool.ts` needs for one person's one employee. */
  const selfSkillDepsFor = (ownerUserId: string, agentId: string) => ({
    database,
    plugins: pluginStore,
    ownerUserId,
    agentId,
  });
  /** 授予这位员工的应用工具（连接器）。每一轮的工具列表和 `open_pull_request` 找 GitHub 连接器都读它。 */
  const appToolsFor = async (
    actorId: string,
    initiator: AuditInitiator,
    botId: string,
  ) =>
    grantedTools({
      store: pluginStore,
      botId,
      actorId,
      initiator,
      // A Team Bot reaches its owner's accounts, and a teammate's own only with their consent.
      credentialActorFor: teamBots.credentialActorFor(actorId, botId),
      // 账号可选只告诉在用自己账号的人；别人的 Team Bot 不告诉，读法不花同意。
      offersAccountsOf:
        (await teamBots.unaskedOwnAccount(actorId, botId)) === null
          ? actorId
          : null,
    });
  /**
   * 授予这位员工的应用工具，加上读技能附件的两个工具：持有带附件的技能就自动给，不必管理员单独授予，也不写进授予表
   * （`skills/asset-offer.ts`，v0.2.21 验收第 07 条）。已经明确授予的那个不再给第二份；每次调用照旧复查这位员工持有它
   * 点名的那条技能（`skills/read-tool.ts`），调用前和明确授予时一样先过审批闸门。
   */
  const withSkillAssetTools = async (
    apps: GrantedTool[],
    actorId: string,
    initiator: AuditInitiator,
    botId: string,
  ): Promise<GrantedTool[]> => [
    ...apps,
    ...(await skillAssetToolsFor({
      database,
      botId,
      actorId,
      initiator,
      already: apps,
      // 和明确授予时插件商店问的同一道闸门：给这两个工具设的「先问」规则照样生效。
      approvalGate: approvalService.gate,
    })),
  ];
  /**
   * 员工的 Git 工作流工具（`computer/git-tools.ts`，期 4）：在这位员工自己的工作区里跑 git，命令走电脑网关的
   * `runCommand`，审批和审计与 `computer_run_command` 同一套。到调用时才查这位员工有没有电脑可用；开 PR 从
   * 授予这位员工的应用工具里找 GitHub 连接器的「创建 PR」。命令是写给 bash 的，接了本人电脑的部署不提供。
   */
  const gitToolsFor = (
    actorId: string,
    initiator: AuditInitiator,
    botId: string,
  ) =>
    computerGateway && computerMachine === "workspace"
      ? gitTools({
          computer: () =>
            runAsTenant(actorId, async (): Promise<GitComputer | undefined> => {
              const actor = await actorFor(actorId);
              const profile = await agentProfileStore.get(actor, botId);
              if (!profile || !canUseComputer(profile, actor)) return undefined;
              const seat = await computerGateway.seatFor(botId, actor.id);
              const acting = { id: actor.id, userId: actor.id, initiator };
              return {
                run: (command, signal) =>
                  showingCommand(command, () =>
                    runAsTenant(actorId, () =>
                      computerGateway.runCommand(
                        seat,
                        acting,
                        { command, timeoutMs: commandTimeoutMs(60_000) },
                        signal,
                      ),
                    ),
                  ),
                read: (path, signal) =>
                  runAsTenant(actorId, async () => {
                    try {
                      // 复核批准时不把这次读当成被批准的那条命令（见 `outsideRecheck`）。
                      const file = await outsideRecheck(() =>
                        computerGateway.readFile(
                          seat,
                          acting,
                          { path },
                          signal,
                        ),
                      );
                      return {
                        text: file.text,
                        truncated: file.truncated,
                        bytes: file.bytes,
                      };
                    } catch (error) {
                      // 删掉的文件读不到：交给 git 判断，不当成错误。
                      if (
                        error instanceof Error &&
                        /There is no file/i.test(error.message)
                      )
                        return null;
                      throw error;
                    }
                  }),
              };
            }),
          connectorTools: () => appToolsFor(actorId, initiator, botId),
        })
      : [];
  const loadGrantedToolsForActor = async (
    actorId: string,
    initiator: AuditInitiator,
    botId: string,
  ) => [
    // 计划清单（`update_plan`）：每位员工默认都有，工具权限里关掉 `bot/update_plan` 即不给。
    ...updatePlanTools(),
    /*
     * 联网搜索、读网页、爬网站（`web_search`、`web_fetch`、`web_crawl`）：每位员工默认都有，工具权限里关掉
     * `bot/web_search`、`bot/web_fetch`、`bot/web_crawl` 即不给。爬下的全文按这个人和这位员工隔开存。
     */
    ...webTools({
      search: webSearchSetup,
      crawl: webCrawlSetup,
      scope: `${actorId}:${botId}`,
      /*
       * 期七：超长的网页正文存进这位员工自己的工作区，回传里只给头尾和路径。到调用时才查这位员工有没有
       * 电脑（同下面的生成图片）：没有就截断并说明。
       */
      ...(computerGateway
        ? { saveOutput: workspaceSinkFor(actorId, botId, initiator) }
        : {}),
    }),
    /*
     * 生成图片和视频（期五 C）：每位员工默认都有，工具权限里关掉 `bot/generate_image`、`bot/generate_video`
     * 即不给。生成服务按环境变量配置（`media/config.ts`），没配时工具照实说缺哪几项。文件存给这一轮的人。
     */
    ...mediaTools({
      config: mediaConfig,
      store: mediaStore,
      ownerUserId: actorId,
      agentId: botId,
      outbound: modelOutbound,
      auditStore: bootAuditStore,
      initiator,
      // A group chat's media is read by the group (migration 0231).
      channelOf: mediaChannelOf(database),
      /*
       * A picture is also written into the coworker's own computer, where its scripts can open it. Looked
       * up at the call, like the computer tools are: a coworker this person may not drive has none, and
       * the answer is then the link alone.
       */
      ...(computerGateway
        ? {
            workspace: workspaceMedia({
              gateway: computerGateway,
              resolve: () =>
                runAsTenant(actorId, async () => {
                  const actor = await actorFor(actorId);
                  const profile = await agentProfileStore.get(actor, botId);
                  if (!profile || !canUseComputer(profile, actor))
                    return undefined;
                  return {
                    seat: await computerGateway.seatFor(botId, actor.id),
                    actor: { id: actor.id, userId: actor.id, initiator },
                  };
                }),
            }),
          }
        : {}),
    }),
    ...wakeUpTools({
      store: wakeUpStore,
      ownerUserId: actorId,
      agentId: botId,
      initiator,
    }),
    /*
     * 按引用再读这段对话里早先附带的文件（`read_attachment`）：对话压缩后摘要里只留了附件的引用，长文本每轮也只
     * 放得进开头一段。每位员工默认都有，工具权限里关掉 `bot/read_attachment` 即不给。以这一轮的人、在这一轮的
     * 对话里读，和这一轮自己的附件同一个加载器。
     */
    ...readAttachmentTools({
      load: (id, threadId) =>
        runAsTenant(actorId, () =>
          loadAttachmentForTurn(database, { actorId, threadId }, id),
        ),
    }),
    /*
     * 在这段对话的原消息里找原话（`search_conversation`）：压缩后摘要只留要点，原消息还在线程存储里。每位员工
     * 默认都有，工具权限里关掉 `bot/search_conversation` 即不给。只读这一轮所在的对话，以这一轮的人读，和压缩读
     * 的是同一份线程存储。
     */
    ...searchConversationTools({
      load: (threadId) =>
        runAsTenant(actorId, async () => {
          await localThreadRunner.hydrate(threadId);
          return localThreadRunner.getThreadMessages(threadId);
        }),
      compactedUpTo: async (threadId) =>
        (
          await latestCompaction(database, {
            tenantId: actorId,
            threadId,
            agentId: botId,
          })
        )?.uptoMessageId ?? null,
    }),
    // 心跳清单（`update_heartbeat_checklist`）：每位员工默认都有，工具权限里关掉 `bot/update_heartbeat_checklist` 即不给。
    ...heartbeatTools({
      store: heartbeatStore,
      ownerUserId: actorId,
      agentId: botId,
    }),
    ...offeredMemoryTools(config.edition, {
      store: personalMemoryStore,
      ingestion: memoryIngestion,
      ownerUserId: actorId,
      agentId: botId,
    }),
    /*
     * 员工自己写技能（`save_learned_skill`、`refine_skill`，期 2）：每位员工默认都有，工具权限里关掉
     * `bot/save_learned_skill`、`bot/refine_skill` 即不给。和浏览器里那个请本人保存技能的 `save_skill`
     * 是两件事，名字分开，持有 `skill-creator` 技能的员工两个都有。
     */
    ...selfSkillTools(selfSkillDepsFor(actorId, botId)),
    /*
     * Git 工作流（`git_branch`、`git_commit`、`git_diff_summary`、`open_pull_request`，期 4）：每位员工默认都有
     * （没有电脑时工具照实说），工具权限里关掉 `bot/git_branch` 等即不给。排在 `search_tools` 后面按需检索。
     */
    ...gitToolsFor(actorId, initiator, botId),
    /*
     * 交付闭环的三步（接活、交付、延期）：每位员工默认都有，工具权限里关掉 `accept_task` 即不走三步
     * （见上面的 `offeredDeliveryTools`）。卡片的租户是这一轮的人。
     */
    ...deliveryTools({
      delivery: deliveryLoop,
      gate: evidenceGate,
      board: taskProjector,
      ownerUserId: actorId,
      agentId: botId,
      // A round with no browser behind it (a nudge, a hand-over) reads times on the person's saved zone.
      savedTimeZone: async () =>
        (await readWorkHours(database, actorId)).timeZone,
      /*
       * The seat the evidence gate looks for the files on, kept on the card: what its preview reads from
       * (`computer/artifact-access-store.ts`), worked out in the card person's frame as it is there.
       */
      seatOf: computerGateway
        ? () =>
            runAsTenant(actorId, async () =>
              computerKeyText(
                (await computerGateway.seatFor(botId, actorId)).key,
              ),
            )
        : undefined,
      copies: deliveryCopies,
      /*
       * 交付时复跑核对命令（`tasks/rerun-gate.ts`）：在员工自己的座位上、以这一轮的人的身份执行，和电脑工具一样
       * 先问这个人能不能用这台电脑；先用审批服务只读预判，真执行时也不开审批请求。没有电脑时都记「未复核」。
       */
      // 汇总表核算对不上挡回的次数（`tasks/recompute-check.ts`）：满两次后照收，记「核算不一致」。
      recomputeBounces: (tenantId, taskId) =>
        rerunBouncesOf(database, tenantId, taskId, RECOMPUTE_BOUNCE_KEY),
      rerun: {
        cardHistory: (tenantId, taskId) =>
          evidenceGate.cardHistory(tenantId, taskId),
        rerunBounces: (tenantId, taskId) =>
          rerunBouncesOf(database, tenantId, taskId),
        ...(computerGateway
          ? createRerunRunner({
              gateway: computerGateway,
              resolve: () =>
                runAsTenant(actorId, async () => {
                  const actor = await actorFor(actorId);
                  const profile = await agentProfileStore.get(actor, botId);
                  if (!profile || !canUseComputer(profile, actor))
                    return undefined;
                  return {
                    seat: await computerGateway.seatFor(botId, actor.id),
                    actor: { id: actor.id, userId: actor.id, initiator },
                  };
                }),
              wouldAllow: (candidate) => approvalService.wouldAllow(candidate),
              withoutAsking,
            })
          : {
              canExecute: async () => false,
              wouldAllow: async () => false,
              run: async () => {
                throw new Error("这里没有电脑。");
              },
            }),
      },
    }),
    // 每位员工的 `show_app_access` 放在下面 `request_app_access` 旁边（X2）。
    /*
     * Held by every Bot: offering a check-in on what the person just looked at, which the card turns
     * on only if they accept. A read; see the file. The engine is made further down, and a tool is
     * only ever built for a run, long after.
     */
    ...checkInOfferTools({
      ownerUserId: actorId,
      agentId: botId,
      allowed: (owner) => proactiveEngine.allowed(owner),
      list: (owner) => proactiveStore.list(owner),
    }),
    ...(await knowledgeTools({
      store: knowledgeStore,
      ownerUserId: actorId,
      agentId: botId,
    })),
    // 项目说明书（读页、搜索、记经验）：只给项目主人本人的运行，当前项目有说明书才挂上，每次调用再查一遍。
    ...(await projectWikiTools({
      wiki: projectWikiStore,
      database,
      ownerUserId: actorId,
      agentId: botId,
      currentProject: () => usableProjectOfBot(botId),
    })),
    ...(await withSkillAssetTools(
      await appToolsFor(actorId, initiator, botId),
      actorId,
      initiator,
      botId,
    )),
    // 申请访问：用不了某个应用时替对方向管理员申请（迁移 0153）。只建一条本租户的申请，不碰应用。
    // 类型与浏览器入口同一个判定，broker 应用的状态要知道 Composio 配没配，否则 broker 应用会被读成没打开。
    ...appAccessTools({
      store: pluginStore,
      botId,
      actorId,
      composioConfigured: Boolean(composioBroker),
      ...(composioBroker ? { directory: () => composioBroker.listApps() } : {}),
    }),
    // 看应用权限（X2，`show_app_access`）：把一个应用对这个人是什么画成卡片。只读，不建申请。
    ...showAppAccessTools({
      store: pluginStore,
      botId,
      actorId,
      composioConfigured: Boolean(composioBroker),
      ...(composioBroker ? { directory: () => composioBroker.listApps() } : {}),
    }),
    // 连接自己的电脑：员工用的那台没连着时才有（没配对过、关着、换了电脑、几台里还没选过），给主人看一张卡片。只读，什么都不连接。
    ...(await connectComputerTools({
      botId,
      actorId,
      ownerOf: deviceSelection.ownerOf,
      // 只看员工用的那一台：它不在、或者几台里还没选过，别的连着也不自己换过去，要问他。设备模式里他在这段对话
      // 选过一台的，也只看那一台：这段对话里的活去的就是它。
      devicesOf: async (tenantId, here) => {
        const machines = await deviceStore.list(tenantId);
        return computerMachine === "device"
          ? await deviceSelector.couldGoTo(tenantId, here, machines)
          : machines.filter((each) => each.inUse);
      },
      here: conversationUnderWay,
      // 备工具时还不知道是哪段对话：这位员工有哪段对话选的那台关着，就先备上，用的时候再按那段对话看一遍。
      awaySomewhere: async (tenantId) => {
        if (computerMachine !== "device") return false;
        const chosen = await runAsTenant(tenantId, () =>
          chosenWith(database, tenantId, botId),
        );
        return (
          chosen.length > 0 &&
          (await deviceStore.list(tenantId)).some(
            (each) => !each.online && chosen.includes(each.deviceId),
          )
        );
      },
    })),
    ...offeredHostAccessTools({
      sharesFolders: Boolean(process.env.XIONGBAO_DESKTOP_HOST_TOKEN),
      broker: hostAccessBroker,
      botId,
      actorId,
      auditStore: bootAuditStore,
      initiator,
    }),
  ];

  /** One person's standing instructions, for both the /api/settings routes and every run they start. */
  const userInstructionsStore = createUserInstructionsStore(database);

  /*
   * What this person has told every built-in coworker they run.
   *
   * Per actor and read per build, for the reason every other per-person fact here is: somebody who
   * edits their instructions and sends a message expects the message to land on the new ones, and a
   * value captured at boot would serve the whole deployment whatever the first person to sign in had
   * written.
   */
  const loadInstructionsForActor = (actorId: string) => () =>
    userInstructionsStore.read(actorId);

  /*
   * The information sources a person declared for their 分身 (story F1), read per build for the
   * reason the instructions above are: a source added or removed applies to the next run. Answered
   * only for the asker's own 分身; every other Bot gets none without a read.
   */
  const avatarSourceStore = createAvatarSourceStore(database, {
    /*
     * Stage 3 (S3, S4): a notebook is attached through the person's knowledge base and a connector
     * through the plugin store, so the 分身 reads them with the knowledge tools and the granted
     * connector tools above, under the same bindings, grants, SEC1 rules and approval gate.
     */
    knowledge: knowledgeStore,
    plugins: pluginStore,
    /*
     * Spec §6.5: removing a local folder's source also asks its machine to forget the folder. Only
     * while the machine is connected, so it is never parked for a machine that is away: the forget is
     * a courtesy on top of the real guarantee, which is that the gateway no longer reads through a
     * removed source at all. A machine that was away still offers the folder on its own screen, and
     * nothing can read it through this source.
     */
    onFolderRevoked: ({ tenantId, deviceId, rootRef }) => {
      const target = { tenantId, deviceId };
      if (!deviceChannel.isReachable(target)) return;
      void deviceChannel
        .dispatch(
          target,
          "roots.forget",
          { ref: rootRef },
          15_000,
          `roots.forget/${rootRef}`,
        )
        .catch(() => undefined);
    },
  });
  const loadAvatarSourcesForActor = avatarSourcesForActor(avatarSourceStore);

  /*
   * The file behind an attachment reference, read when a turn turns out to name one.
   *
   * Read per turn rather than held, for the reason the bytes are in the database at all: a message
   * carries a `/api/attachments/<id>` URL, and a model provider is not going to go and fetch it. The
   * row is fetched here and the bytes go up inline, so the Bot sees the file the person attached
   * instead of a link it cannot follow.
   *
   * Built per actor and passed to both turn paths — the request path through `mountCopilotRuntime` and
   * a routine's turn through `buildAgentFor` — so a routine firing at three in the morning inlines
   * exactly as a person's chat turn does, on exactly the same footing.
   *
   * NARROWED BY ACTOR AND BY CONVERSATION, and not silent. The reference reaches the loader out of
   * browser-supplied message content, so a turn can name an attachment in a channel the asker was
   * never in — or in one they ARE in but which is not the channel this turn is running in.
   * `loadAttachmentForTurn` answers both with the same membership join the fetch route uses plus the
   * run's own thread, and null when there is no row this person may see here.
   * `resolveAttachmentParts` fails the turn on that null rather than letting a Bot read a file back
   * to somebody who cannot open it.
   *
   * The thread is the CLOSURE'S ARGUMENT rather than something baked in beside the actor, because one
   * of these is built per actor per request and then used for however many runs that request makes;
   * a thread captured here would be the first run's, silently, for all of them.
   *
   * A PURE READ. `attachedAt` is written by the send rather than by anything here; see
   * `markAttachmentsSentForActor` below.
   */
  const loadAttachmentForActor =
    (actorId: string) => (id: string, threadId: string) =>
      loadAttachmentForTurn(database, { actorId, threadId }, id);

  /**
   * That the files on a message went out in it, recorded when a turn turns out to be a send.
   *
   * Bound per actor and handed to the same two turn paths as the reader above, so a routine's send at
   * three in the morning is recorded exactly as a person's chat turn is. `inlineAttachments`
   * (copilot.ts) calls it with the ids on the message being asked about and no others: history is
   * replayed on every turn and by whoever is running it, so nothing behind that message is evidence
   * of a send.
   *
   * NARROWED BY ACTOR, and more strictly than the reader is. Reading is scoped to channel
   * membership, because members are meant to see each other's sent files; recording a send is scoped
   * to the UPLOADER, because `attachedAt` is what the sweeper, the upload cap and the withdrawal
   * route all read as "this file rode in a message somebody sent" — and a member who could write it
   * on a colleague's staged row would freeze that colleague's own withdrawal at 409 and leave the row
   * unsweepable. See `markAttachmentsSent` in channels/attachments.ts.
   *
   * AND NARROWED BY CONVERSATION, taking the thread as an argument for the reason the reader does.
   * A stamp written against a channel that never saw the file freezes the row the same way, and is
   * reached without any colleague being involved: one person, two channels of their own, a file
   * named from the wrong one.
   */
  const markAttachmentsSentForActor =
    (actorId: string) => (ids: readonly string[], threadId: string) =>
      markAttachmentsSent(database, { actorId, threadId }, ids);

  const signRunForActor = createRunSigner(config.keyEncryptionKey);

  /*
   * Which vendors this deployment connects to, held by a Bot or not.
   *
   * A Bot holding no grants used to be told nothing about connectors at all, so it treated a
   * connected vendor as an ordinary website and browsed to it: a Bot with no Drive grant opened
   * Google's sign-in page and asked a person to sign in to an account the deployment had already
   * connected. Naming them lets it say which one it has not been granted instead.
   *
   * Only the ones whose tools were listed: an app whose sign-in never finished is not connected, and
   * was being named to every Bot as one an administrator could grant (`connectedSystems`,
   * which this product's plugins/tools.ts does not have yet, so the same filter is written out here).
   *
   * Read per request rather than held, because a connector added a minute ago has to count.
   * Let failures reach buildAgents, which reports the missing guidance once and keeps the run usable.
   */
  const loadVendors = async () =>
    (await pluginStore.listServers())
      .filter((server) => server.tools.length > 0)
      .map((server) => server.id);

  /*
   * How a run's tools are narrowed to the ones it is about.
   *
   * A model picks the right tool reliably out of about ten, and a deployment of this template
   * clears that as soon as it connects a second vendor. Past it the wrong tool gets called, or
   * none does and the answer comes from memory, and neither says so. So a Bot holding more than a
   * handful is offered the tools of the skills that match the message rather than everything at
   * once. See `plugins/selection.ts`.
   *
   * This narrows the offer and nothing else. What a Bot may call is the grant, checked in
   * `callTool` with the policy and the audit row exactly as before, so every path through here can
   * be wrong without a Bot gaining anything. That is also why every failure below is silent and
   * lands on the whole catalogue: the narrowing is worth an accuracy point, never a capability.
   */
  const selectionForActor = (actorId: string): ToolSelection => ({
    /*
     * 员工自己写的技能里，最近 30 天没用过的降权：排到后面、摘要后加一句说明（`skills/usage.ts`）。
     * 查不到使用情况就原样给，挑选不因此失败。
     */
    loadSkills: async (botId) => {
      const held = await grantedSkills({ store: pluginStore, botId });
      try {
        return await runAsTenant(actorId, async () =>
          demoteStaleSkills(
            // 来源请求的指纹：让同类请求认得出复盘写的那条泛泛的技能（`skills/source-fingerprint.ts`）。
            await withSourceFingerprints(database, held),
            await learnedUsageOf(database),
            new Date(),
          ),
        );
      } catch {
        return held;
      }
    },
    // The deployment's own model and key, the same pair the intent router uses, so selection is
    // never a second thing to configure. It throws on a missing key, which reads as "could not
    // choose" and leaves the whole catalogue offered.
    choose: chooseSkills,
    record: async (botId, selection) => {
      await recordAuditEvent(bootAuditStore, {
        eventType: "mcp.tools_discovered",
        targetType: "bot",
        targetId: botId,
        actorUserId: actorId,
        payload: {
          bot: botId,
          reason: selection.reason,
          granted: selection.granted,
          offered: selection.offered.length,
          skills: selection.skills,
          // M3: `limit` is not recorded yet, for when the offer was cut to what one request may carry
          // (`fitToolLimit`); This product's plugins/selection.ts does not cut it yet.
        },
      });
    },
  });

  // Every run dials the stored endpoint again, so the check that was applied when it was
  // registered has to be applied to wherever it redirects now.
  // Absent computer configuration means nothing opted into private hosts, which is the safe
  // reading and the same one `createApp` takes.
  const agentFetch = createAgentFetch({
    allowPrivateHosts: config.computer?.allowPrivateHosts === true,
    // Named addresses are reachable on every hop, not only the one that was registered.
    allowedHosts: config.agentEndpointAllowedHosts,
    // The deployment's own agent, at exactly its configured addresses: a local deployment keeps it
    // on loopback, which the private-network check would otherwise refuse on every run.
    managedEndpoints: [
      config.managedAgent?.endpoint,
      config.managedAgent?.alsoRun,
    ].filter((url): url is URL => url !== undefined),
    // An agent the person runs on their own loopback, reached from this server's container.
    ...(config.thisMachineHost
      ? { thisMachineHost: config.thisMachineHost }
      : {}),
    // The refusal is what the run already knows; this is what the deployment knows. Written here
    // rather than in `endpoint.ts` so that file keeps deciding and nothing else, the way the
    // target check it reuses does.
    onRefusal: ({ address, reason }) => {
      void recordAuditEvent(bootAuditStore, {
        eventType: "agent.dial_refused",
        targetType: "agent_endpoint",
        targetId: address,
        payload: { address, reason },
      }).catch((error) => {
        // A trail that cannot be written must not take a refusal down with it: the request is
        // already refused by the time this runs, and the alternative to a logged failure here is
        // an unhandled rejection.
        console.error("Could not record a refused agent dial.", error);
      });
    },
  });

  /**
   * Who a routine acts as, resolved the way {@link resolveRequestActor} resolves it.
   *
   * THE ROLE IS READ, NOT ASSUMED. Which coworkers exist is decided per person and an administrator
   * sees Bots a user does not, so hardcoding `role: "user"` here would hide an administrator's own Bots
   * from their own routine — the routine would fail with "that Bot is no longer registered" for a Bot
   * sitting in front of them in chat. This asks the same repository the request path asks, so a routine
   * sees exactly the coworkers its owner sees.
   */
  /** Who acts in which role with nobody at the keyboard; `actorFor` and the group upgrade both ask it. */
  const roleOf = createRoleOf({
    singleUser: config.singleUser,
    roles: roleRepository,
  });
  const actorFor = async (ownerUserId: string): Promise<AgentActor> => {
    // One person, and they are an administrator (`roleOf`). The id stays the routine owner's rather
    // than being rewritten to DEV_ACTOR's: in this mode they are the same person, and if they ever
    // were not, silently borrowing the dev actor's identity would be worse than finding nothing.
    const role = await roleOf(ownerUserId);
    if (!role) throw new Error("A routine requires an authorized owner.");
    return { id: ownerUserId, role };
  };

  const { channelSourceForRun, sourceForCoordinationRun } =
    runSources(database);
  /*
   * Bots coordinating with each other and with people: handing work on, asking a person a question,
   * and the per-run tools a Bot is given for both (agents/coordination-wiring.ts).
   */
  const { coordination, coordinationForActor } = wireCoordination({
    handoffDesk,
    config,
    approvalService,
    agentProfileStore,
    actorFor,
    channelSourceForRun,
    database,
    pluginStore,
    bootAuditStore,
    peopleStore,
    sourceForCoordinationRun,
    channelStore,
    // Assigned further down, once delivery is wired.
    notify: (scope, input) => deliveryNotifications(scope, input),
  });

  /**
   * One Bot, built for a routine's turn, as its owner.
   *
   * Per turn rather than per boot, for the same reason the request path rebuilds: a Bot registered or
   * edited since the last firing has to count, and a private coworker must be absent for everybody but
   * its owner. No header and no request are involved — the owner is asserted by construction, from the
   * routine row — which is the whole point of doing it here rather than adding an impersonation path to
   * a public route.
   */
  const buildAgentFor = async ({
    ownerUserId,
    agentId,
    initiator,
    depth,
    subagent,
    toolAllowList,
    threadId,
  }: {
    ownerUserId: string;
    agentId: string;
    initiator: AuditInitiator;
    depth?: number;
    /** A subagent's run: the same Bot with no coordination. See agents/subagent.ts. */
    subagent?: boolean;
    /** Only these of the Bot's tools, and no coordination (a project wiki round). */
    toolAllowList?: ReadonlySet<string>;
    /** The conversation the turn runs in: a chat app group thread's is built without private context. */
    threadId?: string;
  }) => {
    const actor = await actorFor(ownerUserId);
    let agent: AbstractAgent | undefined;
    try {
      // In the owner's frame, the whole build: the roster, what the Bot holds, its model binding.
      agent = await runAsTenant(actor.id, async () =>
        actorAgentResolver.resolveAgentForActor(actor, agentId, {
          initiator,
          depth,
          ...(subagent ? { subagent } : {}),
          ...(toolAllowList ? { toolAllowList } : {}),
          ...(threadId && (await isImThread(threadId))
            ? { imThread: true }
            : {}),
        }),
      );
    } catch (error) {
      if (!(error instanceof CoworkerUnavailableError)) throw error;
    }
    if (!agent) {
      /*
       * Named, and raised rather than swallowed. The routine's Bot was deleted, or made private by
       * somebody else, or the owner lost the role that could see it. The runner turns this into a
       * failed run row with this sentence on it, the first failure is said once in the channel, and
       * the fatigue rule switches the routine off after ten — which is exactly the right handling for
       * a routine pointed at something that is not coming back.
       */
      const error = new Error(
        `That Bot is no longer registered, so this routine has nothing to run: ${agentId}.`,
      );
      error.name = "RoutineBotNotRegistered";
      throw error;
    }
    return agent;
  };

  /*
   * The thread store and the turn runner are the same object, built once from this deployment's database:
   * the store behind a runner is a process singleton, so a second runner would be a second view of one
   * conversation. The "platform" a headless turn asks its five questions of (create the thread, read it,
   * take / renew / give back its lock) is the stand-in in `threads/local-platform.ts`, answering them
   * out of that runner and these tables. A routine's turn therefore lands in the same conversation a
   * person's chat turn does, and is read back by the same code that reads a person's.
   */
  const localThreadRunner = new PostgresAgentRunner(
    database,
    taskProjector,
    quota,
    // The board records a machine when the coworker has one, and nothing in cloud mode:
    // a conversation that happened without a device still happened (ticket 017).
    deviceIdForBot,
    undefined,
    /*
     * F03：内置员工这一轮没有模型可调（没绑定带密钥的模型，部署也没有密钥或套餐）时，在开卡、扣本月任务额度
     * 之前就拒绝，说同一句中文。和就绪检查同一个判断。
     */
    async (agentId, run) =>
      // 先问同意没同意协议：没同意的什么都不开始，网页、聊天软件、手机和后台派来的都一样。
      (await consentDue(run.ownerUserId))
        ? new LegalConsentRequiredError()
        : modelNotConnected(
            database,
            agentId,
            deploymentCredential,
            async () =>
              typeof (await unboundModelOf(
                run.ownerUserId,
                run.threadId,
                agentId,
                { strict: true },
              )) === "object",
          ),
  );
  /*
   * What the server starts by itself takes its conversation first and waits when it is in use
   * (`threads/one-at-a-time.ts`). A person's own message does not go through here: the runner lets it ahead of
   * such work, and keeps it from cutting short what they asked for before.
   */
  const holdConversation: HoldConversation = (turn) =>
    localThreadRunner.hold(turn);
  remoteStopHandler = (signal) => localThreadRunner.stopFromRemote(signal);
  localThreadRunner.setRemoteStopPublisher((target) =>
    replicaCoordinator
      ? replicaCoordinator.publishRunStop(database, target)
      : Promise.resolve(false),
  );

  /*
   * A queued device action's outcome, posted by its Bot into the conversation that queued it, through
   * this same runner so it is an ordinary turn of that conversation. The roster is bumped the way a
   * relayed handoff answer bumps it.
   */
  const postThreadResult = createThreadResultPoster({
    database,
    runner: localThreadRunner,
    announce: async ({ origin, text }) => {
      const [mapped] = await database
        .select({ channelId: intelligenceChannelMappings.channelId })
        .from(intelligenceChannelMappings)
        .where(eq(intelligenceChannelMappings.threadId, origin.threadId))
        .limit(1);
      if (!mapped) return;
      const actor = await actorFor(origin.actorId).catch(() => null);
      if (!actor) return;
      await channelStore.recordActivity(actor, mapped.channelId, {
        text,
        agentId: origin.botId,
        at: new Date(),
      });
    },
  });
  queuedResults = createQueuedResultNotices({
    queue: deviceQueue,
    post: postThreadResult,
    toldIn: (tenantId, threadId) =>
      runAsTenant(tenantId, () => toldIn(database, tenantId, threadId)),
    sayInGroup: ({ tenantId, ...line }) =>
      runAsTenant(tenantId, () => groupConversations.sayFixed(line)),
  });
  /** One line of a Bot in its own conversation, no model asked. False: the conversation is mid-run. */
  const sayAsBot = async (input: {
    tenantId: string;
    agentId: string;
    threadId: string;
    id: string;
    text: string;
  }) => {
    // Not the turn it speaks about: said from a queue item that may start no turn any more.
    const outcome = await withWorkSignIn(input.tenantId, "unknown", () =>
      postThreadResult({
        tenantId: input.tenantId,
        origin: {
          botId: input.agentId,
          actorId: input.tenantId,
          threadId: input.threadId,
        },
        runId: input.id,
        text: input.text,
      }),
    );
    // Nobody is told, and nobody tries again: a conversation that was deleted, or none at all.
    if (outcome === "gone")
      console.warn(
        JSON.stringify({
          type: "bot-line-nowhere",
          line: input.id,
          threadId: input.threadId,
        }),
      );
    return outcome !== "busy";
  };
  /** The same, in the group when that is where it was asked: a Bot's thread there is read by nobody. */
  const sayWhereAsked = async (line: Parameters<typeof sayAsBot>[0]) =>
    (await runAsTenant(line.tenantId, () =>
      groupConversations.sayFixed(line),
    )) || (await sayAsBot(line));
  tellDroppedTurns = createDroppedTurnNotices({
    database,
    closeCard: (tenantId, runRef) =>
      taskProjector.finished({
        tenantId,
        runRef,
        failed: true,
        onlyUnsettled: true,
      }),
    giveUpCard: endFollowedCard(deliveryLoop),
    tell: sayWhereTurnWasAsked(database, sayWhereAsked),
    endOnCard: (turn, error) =>
      endOnCard({ database, delivery: deliveryLoop }, turn, error, {
        begun: false,
      }),
  });
  const bringHandedWorkBack = handedWorkComesBack(database);
  /** Of an external employee's work, in the conversation it was given in with @ too, which is another's. */
  const sayInWhosever = sayWhereHopWasAsked(database, sayWhereAsked);
  closeLeftWork = createLeftWork({
    database,
    delivery: deliveryLoop,
    bringBack: handedWorkEnds(database),
    say: (line) => sayInWhosever({ ...line, handedTo: line.agentId }),
  });
  // What colleagues had queued at an external employee while it could be published: no computer takes it.
  void dropTurnsOfOthers(database)
    .then(async (people) => {
      for (const tenantId of people) await tellDroppedTurns?.(tenantId);
    })
    .catch((error: unknown) =>
      console.error("work no computer takes could not be given up", error),
    );

  /*
   * An external employee's turn that waited for its computer, posted into its own thread through this
   * same runner. Its answer then reaches the conversation as a relayed answer does: into a group's
   * shared transcript for a group thread, else the roster is bumped like a queued action's outcome.
   */
  startAcpTurn = createAcpTurnStarter({
    database,
    turns: acpTurnStore,
    runner: localThreadRunner,
    employeeFor: (row) => loadDeviceAcpEmployee(database, row.agentId),
    accessLost: (userId, since) => accessLost(database, userId, since),
    // A turn that will now never run, whose card the queueing run left open.
    abandoned: async (row, runRef, why) => {
      if (why === "gone")
        return closesAbandoned(externalTurnClosed)(row, runRef);
      await taskProjector.finished({
        tenantId: row.tenantId,
        runRef: cardOfTurn(row.turnId, runRef),
        failed: true,
        onlyUnsettled: true,
        voided: "not begun",
      });
    },
    announce: async ({
      tenantId,
      threadId,
      agentId,
      ownerUserId,
      runRef,
      text,
      goesOn,
    }) => {
      // Work another employee handed to it is waited for in that one's conversation, not in this thread.
      if (await bringHandedWorkBack({ tenantId, runRef, text, goesOn })) return;
      if (!text) return;
      if (
        await groupConversations.announceExternal({ threadId, agentId, text })
      )
        return;
      const line = await rosterLineFrom(database)({ threadId, agentId, text });
      if (!line) return;
      const actor = await actorFor(ownerUserId).catch(() => null);
      if (!actor) return;
      await channelStore.recordActivity(actor, line.channelId, {
        text: line.text,
        agentId: line.agentId,
        at: new Date(),
      });
    },
  });

  const routineIntelligence: ThreadPlatform = {
    ...createLocalThreadPlatform(localThreadRunner),
    // 问过本人的一步，结果没进对话的，不开页面的轮次从审批上补（`approvals/answer.ts`）。
    stepAnswers: async ({ threadId, userId, calls }) => {
      const answers =
        (await storedApprovals.stepAnswers?.(userId, threadId, calls)) ??
        new Map<string, string | null>();
      return answers.size && (await groupStore.isGroupThread?.(threadId))
        ? answersInGroup(answers)
        : answers;
    },
  };

  const routineAgentRunner: RunnerLike = localThreadRunner;

  /*
   * The computer tools a turn the server runs holds. One function for a group's turn and for a chat the
   * server carries on for the browser, so the two cannot drift: the tool list, the Bot's and the owner's
   * rules, the permissions that switch a tool off.
   */
  const computerToolsForTurn = createComputerToolsForTurn({
    gateway: computerGateway,
    actorFor,
    profileOf: (actor, agentId) => agentProfileStore.get(actor, agentId),
    auditStore: bootAuditStore,
    ...(signInService ? { signIn: signInService } : {}),
    machine: computerMachine,
    usesDeviceApps,
    disabledTools: (actorId, agentId) =>
      approvalService.disabledTools(actorId, agentId),
  });

  /**
   * The governed computer tools an unattended turn of this Bot holds, for its owner: none without a
   * gateway or for a Team Bot's teammate, whose turn uses the Bot and not its owner's computer.
   */
  const headlessComputerToolsFor = async (
    ownerUserId: string,
    agentId: string,
    initiator: AuditInitiator,
  ) => {
    if (!computerGateway) return [];
    const actor = await actorFor(ownerUserId);
    const profile = await agentProfileStore.get(actor, agentId);
    if (!profile) throw new Error("That Bot is not available to this owner.");
    // A Team Bot's teammate uses the Bot, not its owner's signed-in computer.
    if (!canUseComputer(profile, actor)) return [];
    return createHeadlessComputerTools({
      gateway: computerGateway,
      seat: await computerGateway.seatFor(agentId, actor.id),
      actor: { id: actor.id, userId: actor.id, initiator },
      auditStore: bootAuditStore,
      ...(signInService ? { signIn: signInService } : {}),
      machine: computerMachine,
      apps: await usesDeviceApps(agentId, actor.id),
      disabled: await approvalService.disabledTools(actor.id, agentId),
    });
  };

  /*
   * The unattended turn: one coworker, one instruction, no browser.
   *
   * Named rather than inlined because two features ask for exactly this and must not drift — a routine
   * firing, and one step of a crew's pipeline (ticket 021, ADR-0001 = A). Both are "the person is not in
   * the conversation, so every gate has to be met by the channel itself": the pause guard, the "Use Bots"
   * and model-allowlist refusals, the thread lock, the governed computer tools and the same audit trail.
   * A second copy of this wiring would be a place where one of those could be quietly missing.
   */
  const unattendedTurnRunner = createTurnRunner({
    // A routine, a card's round, an automation: real work, given the working turn's clock (期五).
    turnTimeoutMs: turnTimeoutFor("unattended"),
    maxToolSegments: toolSegmentsFor("unattended"),
    intelligence: routineIntelligence,
    runner: routineAgentRunner,
    components: headlessComponents,
    buildAgentFor,
    toolsForTurn: ({ ownerUserId, agentId, initiator }) =>
      headlessComputerToolsFor(ownerUserId, agentId, initiator),
  });

  /**
   * The read-only file tools of a project wiki round (list, glob, grep, read): the same governed
   * computer tools an unattended turn holds, and only those four. Built by the round's caller (Task 5)
   * and put in its scope (`project-wiki/turn-scope.ts`); the project they read is the pinned one.
   */
  const projectWikiReadTools = async (
    ownerUserId: string,
    agentId: string,
    initiator: AuditInitiator,
  ) => {
    const reads: ReadonlySet<string> = new Set(PROJECT_WIKI_READ_TOOLS);
    return (
      await headlessComputerToolsFor(ownerUserId, agentId, initiator)
    ).filter((tool) => reads.has(tool.definition.name));
  };

  /*
   * A project wiki round (`project-wiki/turn-scope.ts`): an unattended turn on the same clock, whose
   * Bot holds only the wiki's tools and no coordination, and whose tools are the ones the round's
   * caller put in its scope. Its initiator (`project-wiki:<jobId>`) makes it a light turn, and the
   * scope pins the project and asks nobody. No gallery components: a round draws nothing.
   */
  const projectWikiTurnRunner = createTurnRunner({
    turnTimeoutMs: turnTimeoutFor("unattended"),
    maxToolSegments: toolSegmentsFor("unattended"),
    intelligence: routineIntelligence,
    runner: routineAgentRunner,
    buildAgentFor: (input) =>
      buildAgentFor({ ...input, toolAllowList: PROJECT_WIKI_ALLOWED_TOOLS }),
    toolsForTurn: async () => [...(projectWikiTurnNow()?.tools ?? [])],
  });

  /*
   * 熊宝手机端派来的任务（`phone-tasks/`）：同一套无人值守的轮次，员工自己的工具一件都不带，只有这类任务的
   * 工具，由那一轮的调用方放进范围里。
   */
  const phoneTaskTurnRunner = createTurnRunner({
    turnTimeoutMs: turnTimeoutFor("unattended"),
    maxToolSegments: toolSegmentsFor("unattended"),
    intelligence: routineIntelligence,
    runner: routineAgentRunner,
    buildAgentFor: (input) =>
      buildAgentFor({ ...input, toolAllowList: new Set<string>() }),
    toolsForTurn: async () => [...phoneTaskToolsNow()],
  });

  /*
   * Generating and updating project wiki books (`project-wiki/runner.ts`): rounds of the Bot's own
   * unattended turn, on the project's own machine. Device mode only: a cloud deployment has no projects.
   */
  if (config.tenantRuntime === "device")
    projectWikiRunner = createProjectWikiRunner({
      wiki: projectWikiStore,
      jobs: projectWikiJobStore,
      projects: projectStore,
      devices: deviceStore,
      runTurn: projectWikiTurnRunner,
      readTools: projectWikiReadTools,
      isReachable: (target) => deviceChannel.isReachable(target),
      devicePaused: async (target) => (await deviceQueue.uncertain(target)) > 0,
      // The Bot's sensitive paths, the same list as the approval floor's, read in its owner's frame.
      securityOf: async (ownerUserId, agentId) =>
        (
          await runAsTenant(ownerUserId, async () =>
            storedApprovals.policy.employee?.(agentId),
          )
        )?.security ?? structuredClone(DEFAULT_EMPLOYEE_SECURITY),
      // Every model call of the round's thread, in its owner's frame; none reported is none.
      tokensOfThread: (ownerUserId, threadId) =>
        runAsTenant(ownerUserId, async () => {
          const [row] = await database
            .select({
              total:
                sql<number>`coalesce(sum(coalesce(${modelTokenCalls.totalTokens}, coalesce(${modelTokenCalls.inputTokens}, 0) + coalesce(${modelTokenCalls.outputTokens}, 0))), 0)`.mapWith(
                  Number,
                ),
            })
            .from(modelTokenCalls)
            .where(
              and(
                eq(modelTokenCalls.tenantId, ownerUserId),
                eq(modelTokenCalls.threadId, threadId),
              ),
            );
          return row?.total ?? 0;
        }),
      isWriter: async (ownerUserId, project, agentId) =>
        (await writersFor(database, ownerUserId, project)).agents.some(
          (agent) => agent.id === agentId,
        ),
    });

  /*
   * 每一轮首尾记员工电脑上的文件（`computer/turn-artifacts.ts`）：座位的取法和 `toolsForTurn` 一样，
   * 这一轮的人、这位员工；员工不能用电脑就不记。
   */
  configureTurnArtifacts(
    computerGateway
      ? {
          gateway: computerGateway,
          seatOf: async (botId, personId) => {
            const actor = await actorFor(personId);
            const profile = await agentProfileStore.get(actor, botId);
            if (!profile || !canUseComputer(profile, actor)) return null;
            return computerGateway.seatFor(botId, actor.id);
          },
        }
      : undefined,
  );

  const waitingFirings = createWaitingFirings({
    database,
    queue: createWorkQueue(database),
    owner: workOwner("routine-turn"),
    attempt: (firing, since) => routineRunner.attempt(firing, since),
  });
  const routineRunner = createRoutineRunner({
    conversation: { hold: holdConversation, keep: waitingFirings.keep },
    routineStore,
    channelStore,
    // An unattended firing is board work (ticket 020): the same projector a person's turn writes
    // through, the same monthly ceiling that refuses a fifty-first conversation, and the same machine
    // resolution — so a routine that ran on the laptop reads as having run on the laptop.
    board: taskProjector,
    quota,
    deviceIdOf: deviceIdForBot,
    // Spec J5: a ban freezes the queue. Asked here, at the firing, because nothing else on this path
    // consults `revoked_access` — the session and page layers do, a clock does not.
    accessRevokedOf: (userId: string, since?: number) =>
      accessLost(database, userId, since),
    signInOf,
    // F03：没有模型可调的触发在问额度、开卡之前跳过，和对话同一个判断。
    modelNotConnected: (agentId) =>
      modelNotConnected(database, agentId, deploymentCredential),
    // 交付前审计 F12：按属主的真实角色取会话，管理员不因不在某个部门组里被当成「会话不存在」。
    actorFor,
    runTurn: unattendedTurnRunner,
  });
  startup.acquireSync(
    () =>
      repeatAfterEach(async () => {
        try {
          // The turns run on their own; the tick has only started the ones whose conversation is free.
          await waitingFirings.tick();
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "routine-waiting-sweep-error",
              error: error instanceof Error ? error.message : String(error),
              timestamp: new Date().toISOString(),
            }),
          );
        }
      }, 2_000),
    (resource) => resource.stop(),
  );
  startup.acquireSync(
    () =>
      repeatAfterEach(
        async () => {
          await waitingFirings.purge().catch(() => 0);
        },
        60 * 60 * 1_000,
      ),
    (resource) => resource.stop(),
  );
  /*
   * Due routines, noticed and fired here (`routines/clock.ts`), so a deployment that is one container runs
   * them with nothing beside it. Off on Kubernetes, where the chart's CronJob does the same pass and
   * `routines.enabled` and `routines.suspend` are its switches.
   */
  if (config.routineSweep)
    startup.acquireSync(
      () =>
        startRoutineClock({
          routineStore,
          queue: createWorkQueue(database),
          owner: workOwner("routines"),
          runner: routineRunner,
          accessLost: (userId, since) => accessLost(database, userId, since),
        }),
      (clock) => clock.stop(),
    );

  /*
   * 重活分流（`agents/heavy-task.ts`，期 4）：大型编码任务的建议要用到的事实，每一轮按员工查一次：这位员工设置里的
   * 难任务模型，和这个人手上固定的 Codex、Claude Code 员工（只看他自己的、没删的）。读的是这一轮的人的租户。
   */
  configureHeavyTaskFacts(async (agentId) => {
    const person = currentTenant();
    const [row] = await database
      .select({ configuration: agents.configuration })
      .from(agents)
      .where(eq(agents.id, agentId))
      .limit(1);
    const saved = hardModelOf(row?.configuration);
    // 模型库或平台体验模型里的一条按名字说，用不了就当没设置（派过去也只会退回平时的模型）。
    const hardModel =
      saved && modelPickRef(saved)
        ? (await modelPicks.binding(saved, "employee", agentId))?.label
        : saved;
    const profiles = await agentProfileStore.list(await actorFor(person));
    return {
      ...(hardModel ? { hardModel } : {}),
      externalCoders: profiles.flatMap((profile) => {
        const harness = profile.externalRun?.harness;
        return profile.type === "device_acp" &&
          profile.ownerUserId === person &&
          (harness === "codex" || harness === "claude-code")
          ? [{ name: profile.name, harness }]
          : [];
      }),
    };
  });
  /**
   * Subagents: every Bot's way to give part of its work to a fresh run of itself (agents/subagent.ts).
   *
   * A subagent's turn is a background turn like a routine's, on the same runner and with the same
   * computer, built as a subagent so it holds no coordination. Its approval requests are withdrawn
   * without resuming its thread, because the action goes back to the conversation instead. It runs in
   * the frame of the run that asked, which is the person's.
   */
  const subagents = createSubagents({
    /*
     * 期七：`run_subagent` 的 `model`。可用的模型是对话里模型选择器那份目录（管理员的白名单已算在里面）；
     * "hard" 读这位员工 `agents.configuration.hardModel`；指定的模型记在子代理自己的线程上，只管那一次运行。
     */
    models: {
      allowed: async () =>
        (await modelCatalogue.read()).models.map((model) => model.id),
      hardModelOf: (ownerUserId, botId) =>
        runAsTenant(ownerUserId, async () => {
          const [row] = await database
            .select({ configuration: agents.configuration })
            .from(agents)
            .where(eq(agents.id, botId))
            .limit(1);
          return hardModelOf(row?.configuration);
        }),
      hardModelLabel: (ownerUserId, botId, value) =>
        runAsTenant(
          ownerUserId,
          async () =>
            (await modelPicks.binding(value, "employee", botId))?.label ?? null,
        ),
      pin: (threadId, model) => {
        subagentModelPins.set(threadId, model);
        return () => {
          subagentModelPins.delete(threadId);
        };
      },
    },
    turn: {
      admission: serverTurnAdmission,
      // The server's own ports, as every other headless turn has them (routines/run-turn.ts).
      modelNamedIn,
      answered: serverTurnAnswered,
      scope: serverTurnScope,
      intelligence: routineIntelligence,
      runner: routineAgentRunner,
      toolsForTurn: ({ ownerUserId, agentId, initiator }) =>
        approvalComputerTools(ownerUserId, agentId, initiator),
    },
    buildAgentFor: (input) => buildAgentFor({ ...input, subagent: true }),
    // A long answer is kept in the asking Bot's workspace, where its own file tools read it back.
    outputSinkFor: (parent) =>
      computerGateway
        ? workspaceSinkFor(parent.actorId, parent.botId, parent.initiator)
        : undefined,
    withdrawApprovals: async (ownerUserId, runId) =>
      approvalService.store.policy?.withdrawPending(
        ownerUserId,
        SUBAGENT_HANDED_BACK,
        (action) => action.runId === runId,
        { resume: false },
      ),
    asksEveryStep: async (ownerUserId, threadId) =>
      (await approvalService.store.asksEveryChange?.(ownerUserId, threadId)) ===
      true,
  });

  /*
   * Spec I6: may THIS person use THIS coworker — asked per step, and never substituted.
   *
   * The two ways a Bot can be the caller's are the ones the memory ingestion already asks, because a
   * crew is a grouping and not a grant: being listed beside a coworker cannot widen who may address it.
   * An administrator's ban freezes the work the same way it freezes a routine firing (spec J5), and the
   * monthly ceiling is asked by the store before the first card exists. Named once, because the
   * pipeline and the WakerFlow Save must ask the same question.
   */
  const canUseCoworker = async (ownerUserId: string, agentId: string) => {
    if (await isAccessRevoked(database, ownerUserId)) return false;
    return (
      (await pluginStore.agentOwner(agentId)) === ownerUserId ||
      (await agentProfileStore.get(await actorFor(ownerUserId), agentId)) !==
        null
    );
  };

  /**
   * The crew's pipeline (ticket 021): a template's ordered steps, run as unattended turns.
   *
   * No new execution channel is built here, which is the whole point of ADR-0001 = A — one step asks the
   * same runner a routine firing asks, so the pause gate, the allowlist, the thread lock and the audit
   * trail are the ones that already have suites.
   */
  const pipelineStore = createPipelineStore({
    database,
    board: taskProjector,
    executeStep: createPipelineStepRunner({ runTurn: unattendedTurnRunner }),
    // Spec I6, asked per step and never substituted: see `canUseCoworker` above.
    canUse: canUseCoworker,
    quota,
    // WF8: a WakerFlow run's state changes and questions, written with the change itself.
    events: flowRunEventWriter,
    /*
     * WF7 action steps: ADR-0001's 2026-11-04 exception, one fixed MCP call per step with no turn.
     * The same pause guard and headless controls a turn asks, then the plugin grant, then the
     * governed `callTool` with its approval gate. A refusal before the call writes its own row.
     */
    actions: createActionStepRunner({
      guardTurn: (input) => guardBotTurn(input),
      refusal: (input) => headlessTurnRefusal(input),
      granted: async ({ agentId, tool }) =>
        (await pluginStore.decide("mcp", tool, agentId)).allowed,
      callTool: (input) => pluginStore.callTool(input),
      audit: (event) =>
        recordAuditEvent(bootAuditStore, {
          eventType: "mcp.call_rejected",
          targetType: "mcp_tool",
          targetId: event.tool,
          initiator: event.initiator,
          payload: {
            actor: event.actorId,
            bot: event.botId,
            refusal: `wakerflow_action_${event.gate}`,
            reason: event.reason,
          },
        }),
    }),
  });

  /**
   * WakerFlow (spec D10): a saved plan compiles to a hidden crew and a template, and a run of it is
   * this same pipeline's run — the same step runner, the same governance, the same board cards. The
   * coworker check is the pipeline's own, asked again on every Save. The deployment's own model is
   * not offered for planning until that product decision is made.
   */
  const wakerFlowStore = createWakerFlowStore({
    database,
    pipeline: pipelineStore,
    board: taskProjector,
    canUse: canUseCoworker,
    models: createFlowModelResolver({
      database,
      encryptionKey: config.keyEncryptionKey,
      allowPlatformModel: false,
      outbound: modelOutbound,
    }),
    generator: createFlowGenerator(),
    quota,
    // WF7: an action step's tool is granted to its coworker and not disabled by SEC1.
    actionTool: async ({ actor, agentId, tool }) => {
      if (!(await pluginStore.decide("mcp", tool, agentId)).allowed)
        return `员工没有被授权使用工具 ${tool}。`;
      if ((await approvalService.disabledTools(actor, agentId))(tool))
        return `工具 ${tool} 已被设为禁用。`;
      return null;
    },
  });

  /*
   * Restart recovery (audit defect #10): close what a dead process left "in progress".
   *
   * Every replica runs this; the work-queue lease in `sweepAbandonedWork` lets one replica per
   * five-minute bucket do the work, and every phase is a conditional, database-clocked UPDATE that a
   * second runner would find nothing for. Nothing is replayed: abandoned routine firings are closed as
   * skipped, abandoned crew runs and their cards as failed, and stale routine/responsibility cards as
   * failed, each in the tenant recorded on its own row. Approved-action resume is NOT part of this —
   * it stays gated on a Root-attested release (see the `approval.resume` loop below).
   */
  const recoveryQueue = createWorkQueue(database);
  const recoveryOwner = workOwner("recovery");
  const recoveryPhases = abandonedWorkPhases({
    routineStore,
    reapPipelineRuns: (input) => pipelineStore.reapAbandoned(input),
    recoverFlowRuns: (input) =>
      recoverInterruptedFlowRuns(database, taskProjector, input),
    board: taskProjector,
  });
  startup.acquireSync(
    () =>
      repeatAfterEach(async () => {
        try {
          const report = await sweepAbandonedWork({
            queue: recoveryQueue,
            owner: recoveryOwner,
            phases: recoveryPhases,
          });
          if (
            report.won &&
            (report.routineRuns ||
              report.pipelineRuns ||
              report.cards ||
              report.failed.length ||
              report.leaseLost)
          )
            console.warn(
              JSON.stringify({ type: "restart-recovery-sweep", ...report }),
            );
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "restart-recovery-sweep-error",
              error: error instanceof Error ? error.message : String(error),
              timestamp: new Date().toISOString(),
            }),
          );
        }
      }, 60_000),
    (resource) => resource.stop(),
  );
  /*
   * A conversation's turn whose process died (期九·二): marked interrupted, with a sentence in the
   * conversation and a 「继续」 to reply. Not replayed. Asked again every 15 seconds on every replica,
   * because a heartbeat that stopped moving is the only evidence and the claim is one conditional
   * UPDATE; see `recovery/interrupted-runs.ts`.
   */
  const interruptStaleChatRuns = async () => {
    try {
      const closed = await interruptStaleRuns({
        database,
        closeCard: closeInterruptedCard({
          turns: acpTurnStore,
          board: taskProjector,
        }),
        closed: async (run) => {
          try {
            await localThreadRunner.adoptClosedRun(
              run.tenantId,
              run.threadId,
              run.runId,
            );
          } finally {
            // A person's own chat turn that a restart cut off is told to them (期九·五).
            await tellInterruptedTurn(run);
          }
        },
      });
      if (closed > 0)
        console.warn(
          JSON.stringify({ type: "interrupted-turns-closed", closed }),
        );
    } catch (error) {
      console.error(
        JSON.stringify({
          type: "interrupted-turns-error",
          error: error instanceof Error ? error.message : String(error),
          timestamp: new Date().toISOString(),
        }),
      );
    }
  };
  startup.acquireSync(
    () => {
      // Once at boot, so a turn that died while the server was down is closed as soon as it is up.
      void interruptStaleChatRuns();
      return repeatAfterEach(interruptStaleChatRuns, INTERRUPT_SWEEP_MS);
    },
    (resource) => resource.stop(),
  );
  startup.acquireSync(
    () =>
      repeatAfterEach(async () => {
        try {
          // The turns run on their own; the tick has only started the ones whose conversation is free.
          await signInTurns.tick();
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "sign-in-turn-sweep-error",
              error: error instanceof Error ? error.message : String(error),
              timestamp: new Date().toISOString(),
            }),
          );
        }
      }, 2_000),
    (resource) => resource.stop(),
  );
  startup.acquireSync(
    () =>
      repeatAfterEach(
        async () => {
          await signInTurns.purge().catch(() => 0);
        },
        60 * 60 * 1_000,
      ),
    (resource) => resource.stop(),
  );
  /*
   * A turn that asks a person at the computer (take the browser, type a value into a field, sign in)
   * waits for them in the tool, up to ten minutes, on every path that runs the computer on the server
   * (期九·三). One that outlasts that stops as 「需要你」; its wait is on record, and this sweep carries
   * the turn on once the person has handed control back, entered the value, or cancelled. A sign-in's
   * own request carries its turn on when it is answered (`passwords/carry-on.ts`); this is the same
   * continuation for the other two, and for a group's turn it goes through the group.
   */
  if (computerGateway) {
    const computerWaitStore = createComputerWaitStore(database);
    configureComputerWaits({
      store: computerWaitStore,
      maxMs: HANDOFF_WAIT_MS,
      pollMs: WAIT_POLL_MS,
    });
    const resumeWait = createWaitResumer({
      database,
      resumeResponsibility: responsibilityStore.resumeWaiting,
      continueTurn: (input) => continueWaitingTurn("computer-wait", input),
      recordReply: recordWaitReply,
      board: taskProjector,
      endGroupWait,
    });
    const computerWaitSweep = createComputerWaitSweep({
      store: computerWaitStore,
      gateway: computerGateway,
      resume: (wait, content, handedBackAt, answeredAt) =>
        resumeWait({
          key: "waitId",
          id: wait.id,
          ownerUserId: wait.ownerUserId,
          botId: wait.botId,
          continuation: wait.continuation as Record<string, unknown>,
          content,
          ...(handedBackAt ? { cameBackAt: handedBackAt } : {}),
          answeredAt,
          messageId: (snapshot) =>
            `computer-wait-result:${wait.id}:${snapshot.toolCallId}`,
          lastTry: wait.attempts + 1 >= MAX_RESUME_ATTEMPTS,
        }),
    });
    startup.acquireSync(
      () =>
        repeatAfterEach(async () => {
          try {
            // The resumed turns run on their own; the tick has only taken the waits that are due.
            await computerWaitSweep.tick();
          } catch (error) {
            console.error(
              JSON.stringify({
                type: "computer-wait-sweep-error",
                error: error instanceof Error ? error.message : String(error),
                timestamp: new Date().toISOString(),
              }),
            );
          }
        }, WAIT_SWEEP_MS),
      (resource) => resource.stop(),
    );
  }
  startup.acquireSync(
    () =>
      repeatAfterEach(
        async () => {
          try {
            await recoveryQueue.purge({
              kind: RECOVERY_SWEEP_KIND,
              olderThanMs: RECOVERY_PURGE_AFTER_MS,
            });
          } catch (error) {
            console.warn(
              JSON.stringify({
                type: "restart-recovery-purge-failed",
                reason: error instanceof Error ? error.message : String(error),
              }),
            );
          }
        },
        60 * 60 * 1_000,
      ),
    (resource) => resource.stop(),
  );

  /**
   * The runtime, and the two things beside it a hop needs.
   *
   * `agentFor` builds the addressed Bot exactly the way a person's run builds it, and `history` reads
   * the conversation through the same client. Taken from here rather than assembled again, because a
   * Bot built by parallel wiring drifts the first time one of these arguments changes, and the drift is
   * invisible: it runs, and quietly holds different tools or a different role from the one the person
   * is talking to.
   */
  /*
   * The one way a Bot is built for a person: a
   * person's chat request, a hop's delivery and a routine's or responsibility's headless turn all ask
   * this, so the Bot a person talks to and the Bot that works at three in the morning cannot hold
   * different tools, grants, model or role.
   *
   * The roster loader is unscoped: every caller opens the frame of the person it is for — the runtime
   * around each whole request (or the catalogue frame for nobody), a hop around its `agentFor`, and
   * `buildAgentFor` above around the owner.
   */

  /*
   * 压缩会话（threads/compaction.ts）：用员工自己的模型总结较早的消息，像本地学习那样经 `resolveAgentModel`
   * 计量，算在本线程；记录写在发起的人名下。手动压缩从线程存储读历史，自动压缩用这一轮的历史。同一个人 ×
   * 线程 × 员工同时只压一次：咨询锁拿在一条自己的连接上，跨副本也成立，不占连接池。
   */
  const compactionDeps: CompactionDeps = {
    database,
    contextWindowFor: (provider, modelName, baseUrl) =>
      modelCatalogue.contextWindowFor(provider, modelName, baseUrl),
    meteringTenant: async (agentId) =>
      (await meteringTenantsFor(database, [agentId])).get(agentId) ?? null,
    loadMessages: async ({ threadId }) => {
      // 线程存储重启后是冷的，先装回这个人的线程（同 `history`）。
      await localThreadRunner.hydrate(threadId);
      return localThreadRunner.getThreadMessages(threadId);
    },
    summarize: modelSummarizer(async (agentId) =>
      resolveAgentModel(agentId, await deploymentModelFor(agentId)),
    ),
    lock: advisoryThreadLock(config.databaseUrl),
    // 总结调用和运行一样过企业管控：「使用员工」与总结实际用的模型是否在白名单里。
    admit: ({ tenantId, threadId, agentId }) =>
      summaryCallRefusal({ ownerUserId: tenantId, agentId, threadId }),
  };

  const actorAgentResolver = createActorAgentResolver({
    loadAgents: runtimeAgentsForActor,
    model: runtimeModel,
    resolveModelApiKey: resolveRuntimeModelApiKey,
    // The model the person picked for this conversation, or the catalogue's default.
    // Given what started the run, so a run nobody is watching can think harder.
    pickedModelForActor: (actorId, initiator) => async (input, agentId) => {
      // 期七：子代理指定了模型的那条线程，用指定的（排在员工绑定前面）；别的照旧。
      const pinned = subagentModelPins.get(input.threadId);
      const pinnedBinding =
        pinned && agentId
          ? await runAsTenant(actorId, () =>
              modelPicks.binding(pinned, "employee", agentId),
            )
          : null;
      // 模型库或平台体验模型里的一条，刚好在这会儿用不了：当没指定，用员工平时的模型。
      if (pinned && (pinnedBinding || !modelPickRef(pinned)))
        return {
          ...(await modelCatalogue.choose(
            { model: pinned },
            isUnattended(runModeOf(initiator)) ? "high" : undefined,
          )),
          ...(pinnedBinding ? { binding: pinnedBinding } : {}),
          forced: true,
        };
      /*
       * 期 1·1.5：巡检和跟进这类轻量轮，用这位员工设置里的轻量模型（排在员工绑定前面，同子代理的指定）。
       * 没设置、或者那个模型现在不在目录里，照旧走下面。
       */
      const light = await lightModelFor(
        {
          read: (id) =>
            runAsTenant(actorId, async () => {
              const [row] = await database
                .select({ configuration: agents.configuration })
                .from(agents)
                .where(eq(agents.id, id))
                .limit(1);
              return lightModelOf(row?.configuration);
            }),
          allowed: async () =>
            (await modelCatalogue.read()).models.map((model) => model.id),
        },
        agentId,
        initiator,
      );
      if (light)
        return {
          ...(await modelCatalogue.choose({ model: light }, undefined)),
          forced: true,
        };
      // 员工设置里的「模型」选了部署目录里的一个：和绑定一样，排在对话里选的前面。
      const own = agentId
        ? await runAsTenant(actorId, () => modelPicks.employeeModel(agentId))
        : undefined;
      if (own)
        return modelCatalogue.choose(
          { model: own },
          isUnattended(runModeOf(initiator)) ? "high" : undefined,
        );
      return modelChoices.forRun(actorId, input.threadId, {
        unattended: isUnattended(runModeOf(initiator)),
      });
    },
    stallGuard,
    /*
     * Restricted by who started the run: a check-in reads only what the person connected (scope.ts).
     * A person's own turn is not restricted. A goal's run holds the goal's own tools; the Routines
     * copies would be a second set.
     */
    loadToolsForActor: (actorId, initiator) =>
      restrictToolsForRun(
        initiator,
        actorId,
        withoutMemoryInImGroup(
          initiator,
          withoutGoalCopiesInGoalRun(
            initiator,
            loadToolsForActor(actorId, initiator),
          ),
          isImThread,
        ),
        checkInScope,
      ),
    // M3: `loadAppsForActor` is not passed (which apps each Bot can use for this person, from
    // the plugin store's `appAccessForBot`); the resolver here does not take it.
    signRunForActor,
    // Whenever this deployment has a computer to drive — a container or, with TENANT_RUNTIME=device,
    // the person's paired machine — every built-in Bot is told how its tools go together.
    // 瘦身开着（默认）时用短写法，`XIONGBAO_PROMPT_SLIM=off` 换回原文；每次构建时读，改了开关不用重启。
    computerGuidance: computerProvider
      ? (holding) =>
          promptSlimOn()
            ? slimComputerGuidance(holding)
            : computerGuidance(holding)
      : undefined,
    loadVendors,
    selectionForActor,
    agentFetch,
    /*
     * What a Bot may reach past itself for: another Bot, and a person, then a subagent of its own,
     * offered on every run. Made per run and per person: which Bots may be reached is decided against
     * the roster that person can see, and the caps need to know how deep the chain already is and
     * where an answer belongs.
     */
    handoffForActor: (actorId, initiator, depth) =>
      restrictCoordinationForRun(initiator, async (botId, input) => [
        ...(await coordinationForActor(
          actorId,
          initiator,
          depth,
        )(botId, input)),
        subagents.toolForRun({
          actorId,
          botId,
          threadId: input.threadId,
          runId: input.runId,
          initiator: initiator ?? PERSON_INITIATOR,
          ...(depth ? { depth } : {}),
        }),
      ]),
    // What this person has told every coworker of theirs, in every channel. See user-instructions.ts.
    loadInstructionsForActor,
    // What a Bot calls the person, once they have told XiongBao their name.
    loadNameForActor: async (actorId) => {
      const profile = await profileStore.read(actorId);
      return profile.needsName ? null : profile.name;
    },
    // The files on a message, and that they went out in a send — only the person's own.
    loadAttachmentForActor,
    markAttachmentsSentForActor,
    /*
     * Never in a chat app group thread's own conversation, whoever runs a turn there: its replies go
     * back to that group (`delivery/im-group.ts`).
     */
    ...(loadMemoryForActor
      ? {
          loadPersonalMemoryForActor: (actorId: string) =>
            withoutMemoryInImThread(loadMemoryForActor(actorId), isImThread),
        }
      : {}),
    recordToolLimitRefusalForActor: toolLimitRecorder(bootAuditStore),
    resolveAgentModel,
    // What a person declared about where their material is, told to their own 分身 only (story F1).
    loadAvatarSourcesForActor,
    // The project each coworker works in on the person's machine (story RES2).
    loadCurrentProjectForActor,
    // 对话侧栏的上下文分类：每次内置运行开始时记一行比例，记在发起的人名下。
    recordContextBreakdownForActor: (actorId) =>
      contextBreakdownRecorder(database, actorId),
    // 压缩会话：每一轮开始前换上摘要；自动压缩默认开，`XIONGBAO_AUTO_COMPACTION=off` 关掉（config.ts）；开着时先按需自动压缩。
    compactionForActor: (actorId) =>
      runCompaction({
        ...compactionDeps,
        tenantId: actorId,
        auto: config.sidebarAutoCompaction,
      }),
    // Published Automatic Learning skills, only with a connected Intelligence.
  });

  /**
   * The runtime, and the two things beside it a hop needs. `agentFor` builds the addressed Bot through
   * the same resolver, and `history` reads the conversation through the same store.
   */
  const copilotRuntime = mountCopilotRuntime(
    config,
    actorAgentResolver,
    identifyUser,
    identifyActor,
    {
      // The cards a Bot asks with in the conversation, saved while they wait on the person.
      decisionWaits: createDecisionWaits(database),
      // A run started or ended on a thread; light the channel it belongs to. Fire-and-forget.
      onRunBusy: (input) => {
        void channelStore
          .signalBusy(input.threadId, input.busy)
          .catch(() => {});
      },
      signOuts: channelEvents,
      // The thread store, and the runtime's runner: one object, `threads/postgres-runner.ts`.
      localRunner: localThreadRunner,
      // A turn added in the browser to a Feishu group thread's own conversation gets no private context.
      isImThread,
      // Off by default: only with the deployment switch on is a chat that asks for it run by the server.
      ...(config.chatServerComputerTools
        ? {
            chatServerTools: createChatServerTools({
              toolsForTurn: computerToolsForTurn,
              holds: isAskedRun,
              turnEnded: (ended) => turnNotifier?.ended(ended),
            }),
          }
        : {}),
    },
  );

  /*
   * The deployment's responsibility engine (responsibilities/wiring.ts): a goal's turn, with the
   * computer when the Bot may use it and the goal's own tools, its reply posted to the channel it
   * watches. An event that woke a coworker is board work too (ticket 020): same projector, same
   * ceiling, same machine resolution as every other unattended firing; and a goal woken for a banned
   * workspace stays in place until the ban is lifted (spec J5).
   */
  /*
   * 安静时段（期 3·3.2）：每个会主动开轮或主动发通知的入口都问同一个问题，这个人现在是不是在安静时段。
   * 答案是安静时段结束的时刻（要推迟到那时），或 null（可以做）。读不到时按可以做，不拦人。
   */
  const quietUntil = createQuietUntil(database);
  const responsibilityEngine = createServerResponsibilityEngine({
    database,
    responsibilityStore,
    routineIntelligence,
    routineAgentRunner,
    componentCatalog: headlessComponents,
    buildAgentFor,
    actorFor,
    computerGateway,
    agentProfileStore,
    bootAuditStore,
    signInService,
    channelStore,
    // Assigned further down, once delivery is wired.
    notify: (scope, input) => deliveryNotifications(scope, input),
    board: taskProjector,
    quota,
    hold: holdConversation,
    deviceIdOf: deviceIdForBot,
    accessRevokedOf: (userId: string, since?: number) =>
      accessLost(database, userId, since),
    signInOf,
    say: sayAsBot,
    machine: computerMachine,
    appsFor: usesDeviceApps,
    disabledFor: (actorId, agentId) =>
      approvalService.disabledTools(actorId, agentId),
  });
  /**
   * A turn for a responsibility that is not one of the engine's own firings: a person answering the
   * question its run asked. Same tools, same initiator and the same run to report progress against,
   * so the Bot can carry on with the goal instead of being unable to record it.
   */
  const responsibilityAnswerTurn = ({
    responsibility,
    responsibilityRunId,
    initiator,
  }: {
    responsibility: Responsibility;
    responsibilityRunId: string | undefined;
    initiator: AuditInitiator;
  }) => {
    const tools = responsibilityTools({
      store: responsibilityStore,
      engine: responsibilityEngine,
      ownerUserId: responsibility.ownerUserId,
      agentId: responsibility.agentId,
      channelId: responsibility.channelId,
      ...(responsibilityRunId ? { responsibilityRunId } : {}),
      inGoalRun: true,
      ...(responsibility.trial ? { trial: true } : {}),
    });
    return createTurnRunner({
      // A responsibility's patrol is a light turn and keeps the light clock (期五).
      turnTimeoutMs: turnTimeoutFor("patrol"),
      maxToolSegments: toolSegmentsFor("patrol"),
      intelligence: routineIntelligence,
      runner: routineAgentRunner,
      components: headlessComponents,
      buildAgentFor: (input) => buildAgentFor({ ...input, initiator }),
      toolsForTurn: async () => [
        // A goal on trial only reads, and the computer is never only reading.
        ...(responsibility.trial
          ? []
          : await approvalComputerTools(
              responsibility.ownerUserId,
              responsibility.agentId,
              initiator,
            )),
        ...tools.map((tool) => ({
          definition: {
            name: tool.name,
            description: tool.description,
            parameters: toolParameters(tool.parameters),
          },
          execute: (args: unknown) => tool.execute(args),
        })),
      ],
    });
  };
  startup.acquireSync(
    () =>
      repeatAfterEach(async () => {
        try {
          const report = await responsibilityEngine.dispatch({
            owner: workOwner("responsibility"),
            limit: 1,
          });
          if (
            report.succeeded.length ||
            report.failed.length ||
            report.waiting.length ||
            report.busy.length ||
            report.retrying.length
          )
            console.info(
              JSON.stringify({ type: "responsibility-dispatch", ...report }),
            );
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "responsibility-dispatch-error",
              error: error instanceof Error ? error.message : String(error),
              timestamp: new Date().toISOString(),
            }),
          );
        }
      }, 2_000),
    (resource) => resource.stop(),
  );

  const approvalQueue = createWorkQueue(database);
  const approvalOwner = workOwner("approval");
  const approvalComputerTools = async (
    ownerUserId: string,
    agentId: string,
    initiator: AuditInitiator,
    /** The one tool these are read for, when it is one: an approved action, or the web chat's call. */
    toolName?: string,
  ) => {
    const actor = await actorFor(ownerUserId);
    const profile = await agentProfileStore.get(actor, agentId);
    if (!profile)
      throw new ApprovalRefusedError("That Bot is no longer available to you.");
    // A Team Bot's teammate uses the Bot, not its owner's signed-in computer.
    return computerGateway && canUseComputer(profile, actor)
      ? createHeadlessComputerTools({
          gateway: computerGateway,
          seat: await computerGateway.seatFor(agentId, actor.id),
          actor: { id: actor.id, userId: actor.id, initiator },
          auditStore: bootAuditStore,
          ...(signInService ? { signIn: signInService } : {}),
          machine: computerMachine,
          // Read for one of these very tools, a failed read is an error and not "no such tool".
          apps: await usesDeviceApps(
            agentId,
            actor.id,
            toolName !== undefined && isOwnersMachineTool(toolName)
              ? "throw"
              : "none",
          ),
        })
      : [];
  };
  const readApprovedRun = (carried: unknown) =>
    readApprovedRunAssertion(carried, config.keyEncryptionKey);
  const executeApprovedAction = createApprovedActionExecutor({
    sourceFor: sourceForCoordinationRun,
    gate: approvalService.gate,
    computerTools: approvalComputerTools,
    hostTools: ({ actorId, botId, initiator }) =>
      hostAccessTools({
        broker: hostAccessBroker,
        botId,
        actorId,
        initiator,
        auditStore: bootAuditStore,
      }),
    // 重放前也按员工的工具权限过滤：批准之后才被关掉的 `bot/git_*` 不再执行。
    nativeTools: async ({ actorId, botId, initiator }) =>
      offeredGitTools(
        gitToolsFor(actorId, initiator, botId),
        await approvalService.disabledTools(actorId, botId),
      ),
    callTool: (input) => pluginStore.callTool(input),
    credentialActorFor: (actorId, botId, ref) =>
      teamBots.credentialActorFor(actorId, botId)(ref),
    coordinationCall: (input) => coordination.call(input),
    readRun: readApprovedRun,
    answer: vendorAnswer,
    privateShareToolRef: PRIVATE_SHARE_TOOL_REF,
    legacyPrivateShareToolRef: LEGACY_PRIVATE_SHARE_TOOL_REF,
    refusalMarker: REFUSAL_MARKER,
    personInitiator: PERSON_INITIATOR,
  });
  // Declared before the approval-resume loop, which settles an automation firing an approval held.
  // AUT3: a WakerFlow target is accepted once it can be carried out, through the WakerFlow store.
  const automationTargets = createAutomationTargetRegistry();
  automationTargets.register(wakerflowAutomationTarget(wakerFlowStore));
  const automationStore = createAutomationStore(database, {
    executors: automationTargets,
  });
  const approvalContinuationOptions: Parameters<typeof createTurnRunner>[0] = {
    intelligence: routineIntelligence,
    runner: routineAgentRunner,
    components: headlessComponents,
    buildAgentFor,
    toolsForTurn: async ({ ownerUserId, agentId, initiator }) =>
      approvalComputerTools(ownerUserId, agentId, initiator),
    /*
     * 交付即收尾（`tasks/delivery-end.ts`）：续跑的这一段以被接受的交付结束、没再说话，算完成，不算「什么也没说」。
     * 算成空轮时，审批续跑把它当失败，每 10 秒从同一处重跑一遍，同一张卡反复交付。
     */
    handedIn: acceptedDelivery,
  };
  /*
   * The work an approval resumes keeps the light clock: the chat counts a conversation as carried on
   * for twice that after the decision (`CARRY_ON_MS` in app/src/lib/approvals.ts). Except the rest of a
   * chat whose computer tools the server runs, which is a long turn and gets the working turn's clock
   * (`threads/continuation-clock.ts`, 期九·三).
   */
  const approvalContinuationRunner = createTurnRunner(
    approvalContinuationOptions,
  );
  const continuationRunner = createContinuationRunner({
    options: approvalContinuationOptions,
    light: approvalContinuationRunner,
    serverComputerTools: config.chatServerComputerTools,
  });
  /**
   * The same, for a decision or an answer that carries a turn on by itself: it waits for its
   * conversation. Not for a chat app's message, which is a person's own: it goes ahead of what came up by
   * itself, and waits only for work they asked for (`deliveryRouter`).
   */
  const waitingContinuationRunner = oneAtATime(
    holdConversation,
    continuationRunner,
  );
  /** A board task's turn: the same runner, on the working turn's clock (期五). */
  const boardTaskTurnRunner = createTurnRunner({
    ...approvalContinuationOptions,
    turnTimeoutMs: turnTimeoutFor("board"),
    maxToolSegments: toolSegmentsFor("board"),
  });
  /*
   * The approval resume loop (approvals/resume-sweep.ts): claim a decided approval, carry it out in
   * its owner's frame, and pick the waiting turn back up — a goal run, a group conversation, a crew's
   * step or a routine run — then tell the channel, once the reply is there to read.
   */
  startup.acquireSync(
    () =>
      repeatWithWorkers(
        RESUME_WORKERS,
        createApprovalResumeTick({
          approvalQueue,
          approvalOwner,
          machine: computerMachine,
          approvalService,
          executeApprovedAction,
          database,
          responsibilityStore,
          // Read when an approval is resumed, long after the group conversations below are made.
          groupConversations: {
            continueWaiting: (approvalId, run, options) =>
              groupConversations.continueWaiting(approvalId, run, options),
            endWaiting: (approvalId, reason) =>
              groupConversations.endWaiting(approvalId, reason),
            announceTranscript: (channelId) =>
              groupConversations.announceTranscript(channelId),
          },
          say: sayAsBot,
          tellAsker: createLaterAnswers({
            database,
            queue: approvalQueue,
            readRun: readApprovedRun,
            sourceFor: sourceForCoordinationRun,
          }),
          reopen: (approval) =>
            reopenStoppedApproval(database, approval, taskProjector),
          approvalContinuationRunner: waitingContinuationRunner,
          channelStore,
          actorFor,
          // Assigned further down, once delivery is wired.
          notify: (scope, input) => deliveryNotifications(scope, input),
          transcriptHolds: waitForReplyInTranscript({
            read: async ({ ownerUserId, threadId }) =>
              (
                await routineIntelligence.getThreadMessages({
                  threadId,
                  userId: ownerUserId,
                })
              ).messages,
          }),
          pipeline: pipelineStore,
          automations: automationStore,
          board: taskProjector,
        }),
        2_000,
      ),
    (resource) => {
      resource.stop();
      // The answers' loop below claims from the same queue: what it holds is left here too.
      return leaveHeld(approvalQueue, LEAVE_WITHIN_MS);
    },
  );
  const deliveryStore = createDeliveryStore(database);
  /*
   * 微信 ClawBot：iLink 是固定主机，扫码绑定不需要部署方的密钥，所以总是接上；每个人自己扫码，
   * `bot_token` 封进本人的凭据。客户端版本号可用 WECHAT_ILINK_CLIENT_VERSION 覆盖。
   */
  const wechatIlink = createIlinkClient({
    clientVersion:
      process.env.WECHAT_ILINK_CLIENT_VERSION?.trim() ||
      ILINK_DEFAULT_CLIENT_VERSION,
  });
  const wechatStore = createWechatStore(database);
  /**
   * 「我 › 通知 › 微信」扫码绑定用的东西，也是这个部署开没开微信的唯一开关：没有它时设置页不提供微信
   * （`available.wechat` 为 false），长轮询不启动（见下面 deliveryRouter 之后），微信的发件箱出口也不注册。
   * 部署开关 `WECHAT_ENABLED=false|0|off` 时没有它（例如服务器连不通腾讯，`bind.ts` `wechatEnabled`）。
   */
  const wechatBind: WechatBindDeps | undefined = wechatEnabled(
    process.env.WECHAT_ENABLED,
  )
    ? {
        database,
        ilink: wechatIlink,
        store: wechatStore,
        credentials: credentialStore,
        encryptionKey: config.keyEncryptionKey,
        welcome: createWechatWelcome({
          ilink: wechatIlink,
          credentials: credentialStore,
          keyEncryptionKey: config.keyEncryptionKey,
          wechat: wechatStore,
          text: WECHAT_WELCOME_TEXT,
        }),
      }
    : undefined;
  /*
   * 微信的发件箱出口（delivery/wechat/transport.ts）：编号提示的文字来自下面才建好的 wechatDecisions，所以按取值
   * 函数晚绑定。时间窗和漏发计数用同一个账号行。
   */
  let wechatPromptOpeners: WechatDecisions | undefined;
  const wechatSend = createWechatSender({
    ilink: wechatIlink,
    credentials: credentialStore,
    keyEncryptionKey: config.keyEncryptionKey,
  });
  const feishuOn = feishuEnabled(process.env.FEISHU_ENABLED);
  const dingtalkOn = dingtalkEnabled(process.env.DINGTALK_ENABLED);
  const wecomOn = wecomEnabled(process.env.WECOM_ENABLED);
  const feishuStore = createChatAppStore(database);
  const feishuClient = createFeishuClient();
  const dingtalkClient = createDingTalkClient();
  const wecomClient = createWeComClient();
  const feishuCardSigner = createCardActionSigner(config.keyEncryptionKey);
  let feishuCardBuilder: FeishuCardBuilder | undefined;
  let dingtalkCardBuilder: ChatCardBuilder | undefined;
  let wecomCardBuilder: ChatCardBuilder | undefined;

  const resolveDingTalkCreds = async (connection: {
    appId: string;
    credentialId: string | null;
  }) => {
    const raw = await feishuStore.readConnectionSecretRaw(
      connection,
      credentialStore,
      config.keyEncryptionKey,
    );
    const secret = raw ? parseDingTalkSecretPayload(raw) : null;
    return secret ? { appId: connection.appId, ...secret } : null;
  };
  const resolveWeComCreds = async (connection: {
    credentialId: string | null;
  }) => {
    const raw = await feishuStore.readConnectionSecretRaw(
      connection,
      credentialStore,
      config.keyEncryptionKey,
    );
    return raw ? parseWeComSecretPayload(raw) : null;
  };

  const deliveryProviders = {
    ...configuredDeliveryProviders(
      config.publicUrl ??
        config.auth?.baseUrl ??
        `http://localhost:${config.port}`,
    ),
    ...(wechatBind
      ? {
          wechat: createWechatTransport({
            wechat: wechatStore,
            send: wechatSend,
            prompts: () => wechatPromptOpeners,
          }),
        }
      : {}),
    ...(feishuOn
      ? {
          feishu: createFeishuTransport({
            store: feishuStore,
            resolveSecret: async (connection) => {
              const secret = await feishuStore.readConnectionSecret(
                connection,
                credentialStore,
                config.keyEncryptionKey,
              );
              return secret
                ? { appId: connection.appId, appSecret: secret.appSecret }
                : null;
            },
            client: feishuClient,
            cards: () => feishuCardBuilder,
            appUrl: config.appUrl ?? config.publicUrl ?? null,
          }),
        }
      : {}),
    ...(dingtalkOn
      ? {
          dingtalk: createDingTalkTransport({
            store: feishuStore,
            resolveSecret: resolveDingTalkCreds,
            client: dingtalkClient,
            cards: () => dingtalkCardBuilder,
            appUrl: config.appUrl ?? config.publicUrl ?? null,
          }),
        }
      : {}),
    ...(wecomOn
      ? {
          wecom: createWeComTransport({
            store: feishuStore,
            resolveSecret: resolveWeComCreds,
            client: wecomClient,
            cards: () => wecomCardBuilder,
            appUrl: config.appUrl ?? config.publicUrl ?? null,
          }),
        }
      : {}),
  };
  // Slack channel membership for triggers is answered by OpenTag, which holds the workspace token.
  useSlackChannelMembership((input) =>
    deliveryProviders.slack
      ? deliveryProviders.slack.isMember(input)
      : Promise.resolve(false),
  );
  /*
   * The person's conversation with a Bot, as delivery addresses it, and whether a scope still names
   * one they can reach: the channel's own thread, or that Bot's own thread in a group. See
   * delivery/scope.ts.
   */
  const { scopeFor: deliveryScopeFor, authorise: authoriseDeliveryScope } =
    createDeliveryScopes({
      database,
      people: peopleStore,
      actorFor,
      channels: channelStore,
      bots: agentProfileStore,
    });
  const deliveryRouter = createDeliveryRouter({
    store: deliveryStore,
    say: (line) => sayAsBot(line),
    quietUntil,
    // 飞书、钉钉、企业微信里同一会话连发的几条消息合成一轮（delivery/coalesce.ts）。
    coalesce: IM_COALESCE,
    queue: createWorkQueue(database),
    owner: workOwner("delivery"),
    providers: deliveryProviders,
    ...(wechatBind
      ? { wechatWindow: createWechatWindow({ wechat: wechatStore }) }
      : {}),
    authoriseScope: authoriseDeliveryScope,
    accessLost: (userId) => accessLost(database, userId),
    scopeFor: deliveryScopeFor,
    // What a person sends while work they asked for is still to be done waits for it (delivery/router.ts).
    waiting: {
      line: createInboundLine(database),
      goingOn: async ({ threadId }, id) =>
        (await localThreadRunner.waitsBehind(threadId, id)) !== undefined,
      pausedSince: async ({ ownerUserId, agentId }, id) => {
        const said = await deliveryStore.inbox(id);
        return said
          ? runAsTenant(ownerUserId, () =>
              createBotLifecycleStore(database).pausedSince(
                ownerUserId,
                agentId,
                said.createdAt,
              ),
            )
          : false;
      },
      stop: createChatStop(localThreadRunner, giveUpStopped),
      giveUpSaid: ({ ownerUserId, agentId }, bindingId) =>
        giveUpStopped(ownerUserId, { bindingId, agentId }),
    },
    notifyEvent: (event) => responsibilityEngine.ingest(event),
    runTurn: async (input) => {
      if (!(await authoriseDeliveryScope(input)))
        throw new Error(
          "The delivery owner no longer has access to this conversation.",
        );
      // Before the message is written down as part of the conversation: it has to be sent again.
      if (await consentDue(input.ownerUserId))
        throw new DeliveryRefusedError(CONSENT_DUE_MESSAGE);
      const actor = await actorFor(input.ownerUserId);
      await channelStore.recordActivity(
        actor,
        input.channelId,
        { text: input.text, agentId: null, at: new Date() },
        { id: `delivery-input:${input.runId}` },
      );
      await channelStore.signalBusy(input.threadId, true);
      // Asked in a chat app's group: run without the person's private context, and told so
      // (`delivery/im-group.ts`). The message is kept as the person wrote it.
      const inGroup = input.audience === "im_group";
      // Refused, because something came in between: what is at work there goes on, and it is still busy.
      let refused = false;
      try {
        const result = await asPersonsMessage(input.runId, () =>
          continuationRunner({
            ownerUserId: input.ownerUserId,
            tenantId: input.tenantId,
            routineId: `delivery:${input.runId}`,
            runId: input.runId,
            agentId: input.agentId,
            threadId: input.threadId,
            instruction: input.text,
            userMessage: {
              id: deliveryMessageId(input.source, input.runId),
              role: "user",
              content: input.text,
            },
            initiator: inGroup ? IM_GROUP_INITIATOR : PERSON_INITIATOR,
            signal: input.signal,
            ...(input.onStarted ? { onStarted: input.onStarted } : {}),
          }),
        );
        if (result.replyText)
          await channelStore.recordActivity(
            actor,
            input.channelId,
            { text: result.replyText, agentId: input.agentId, at: new Date() },
            { id: `delivery-reply:${input.runId}` },
          );
        return result;
      } catch (error) {
        refused = conversationBusy(error);
        throw error;
      } finally {
        if (!refused) await channelStore.signalBusy(input.threadId, false);
      }
    },
    audit: (event) =>
      recordAuditEvent(bootAuditStore, {
        actorUserId: event.ownerUserId,
        initiator: PERSON_INITIATOR,
        eventType:
          event.kind === "inbound"
            ? "delivery.received"
            : event.kind === "sms_opt_out"
              ? "delivery.opted_out"
              : event.state === "failed"
                ? "delivery.failed"
                : "delivery.sent",
        targetType: "channel",
        targetId: event.channelId,
        payload: { deliveryId: event.id, kind: event.kind, state: event.state },
      }),
  });
  deliveryNotifications = (scope, input) => deliveryRouter.notify(scope, input);
  // A chat turn that ends while nobody is looking at it: the phone, the chat platforms, the open pages.
  turnNotifier = createTurnNotifier({
    viewers: threadViewers,
    preferences: (ownerUserId) => readRunEndNotice(database, ownerUserId),
    conversation: oneToOneConversation(database),
    botName: async (ownerUserId, agentId) =>
      (await agentProfileStore.get(await actorFor(ownerUserId), agentId))?.name,
    notify: (scope, input) => deliveryRouter.notify(scope, input),
    announce: (ownerUserId, notice) =>
      announceRunNotice(database, ownerUserId, notice),
    windowMs: config.turnNoticeWindowMs,
  });

  /*
   * Started work: an item a check-in raised, started by the person, runs as a task in a conversation
   * of its own with the item's Bot, as the person's own turn through the approval continuation runner,
   * so every send or change meets the approval gate. See tasks/runner.ts. Its turns are claimed off
   * the shared work queue and run in the tenant stamped on the claimed row (G01).
   */
  const taskStore = createTaskStore(database);
  const taskRunner = createTaskRunner({
    database,
    store: taskStore,
    channels: channelStore,
    actorFor,
    queue: createWorkQueue(database),
    owner: workOwner("tasks"),
    scopeFor: deliveryScopeFor,
    runTask: createTaskTurn({
      channels: channelStore,
      actorFor,
      runTurn: boardTaskTurnRunner,
      hold: holdConversation,
    }),
  });
  // The backstop for a task's turn a crash or a restart left behind; Start runs one at once.
  startup.acquireSync(
    () =>
      repeatAfterEach(async () => {
        try {
          await taskRunner.sweep();
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "task-sweep-error",
              error: error instanceof Error ? error.name : "UnknownError",
              timestamp: new Date().toISOString(),
            }),
          );
        }
      }, 60_000),
    (resource) => resource.stop(),
  );

  /*
   * 熊宝账号（`xiongbao-account/`）和手机远程派任务（`phone-tasks/`），都只在配置了时才有。巡查一分钟一次：
   * 重查账号是不是停用了，接上被重启打断的任务，清掉过了保留期的内容。
   */
  let phoneTaskRunner: PhoneTaskRunner | undefined;
  const pauseWork = (userId: string) => pauseAccountWork(accountWork, userId);
  const accountSessions =
    config.xiongbaoAccount && betterAuth
      ? createAccountSessions(betterAuth)
      : undefined;
  const accountClient = config.xiongbaoAccount
    ? createAccountClient(config.xiongbaoAccount)
    : undefined;
  const ssoOnly = async () =>
    (await createEnterpriseStore(database).settings()).ssoRequired;
  const tellEndedWait = async (
    { id, tenantId, botId, threadId }: EndedWait,
    reason: string,
  ) => {
    // 群里等着的那一行自己写明原因，别的说在员工自己的对话里。
    if (await groupConversations.endWaiting(id, reason)) return;
    if (threadId)
      await sayWhenFree(() =>
        sayAsBot({
          tenantId,
          agentId: botId,
          threadId,
          id: `wait-cut-${id}`,
          text: reason,
        }),
      );
  };
  /** 熊宝账号这条路断开以后，正在跑的都停下。 */
  const stopAccountWork = async (userId: string) => {
    // 登录已经退出，开着的旧页面也断开：它一断就会去问自己是谁，然后回到登录页。
    await announceSessionEnded(database, userId);
    await phoneTaskRunner?.cancel(userId);
    // 人整个停了，正在答的对话都停；只关掉熊宝账号这条路的，凭原来的登录跑着的留下。
    const whole = await isAccessRevoked(database, userId);
    const keepOwn = !whole && !(await ownAlsoEnds(userId));
    await localThreadRunner.stopTenant(userId, { keepOwn });
    // 停下之前的那一刻又排给电脑的、又停下来等本人的，也收回来。
    const endWaits = await runAsTenant(userId, () =>
      database.transaction(async (transaction) => {
        await dropWaitingActions(transaction, userId, { keepOwn });
        await takeBackAcpTurns(transaction, userId, { keepOwn });
        // 只断开熊宝账号的，断开时已经收过一遍；整个人停用的不在这里收。
        if (whole) return undefined;
        return takeBackWaits(transaction, userId, {
          keepOwn,
          board: taskProjector,
          tell: tellEndedWait,
        });
      }),
    );
    endWaits?.();
    await tellDroppedTurns?.(userId);
    // 请同事的员工做、还等着同事那台电脑的，也一样。
    for (const hirer of await endAskedElsewhere(database, userId, { keepOwn }))
      await tellDroppedTurns?.(hirer);
  };
  const accountService =
    config.xiongbaoAccount && accountClient && accountSessions
      ? createAccountService({
          database,
          client: accountClient,
          createUser: accountSessions.createUser,
          auditStore: bootAuditStore,
          ...(config.xiongbaoAccount.plans
            ? { plans: config.xiongbaoAccount.plans }
            : {}),
          ssoRequired: ssoOnly,
          onDisabled: stopAccountWork,
          pauseWork,
          takeBackUndone: (transaction, userId) =>
            takeBackUndone(transaction, userId, taskProjector, tellEndedWait),
        })
      : undefined;
  const phoneTaskStore = config.phoneTasks
    ? createPhoneTaskStore({
        database,
        quota,
        config: config.phoneTasks,
        forget: (threadId) => localThreadRunner.forget(threadId),
      })
    : undefined;
  if (config.phoneTasks && phoneTaskStore)
    phoneTaskRunner = createPhoneTaskRunner({
      store: phoneTaskStore,
      queue: createWorkQueue(database),
      owner: workOwner("phone-tasks"),
      runTurn: phoneTaskTurnRunner,
      windDown: (threadId) => localThreadRunner.windDown(threadId),
      config: config.phoneTasks,
      isRevoked: async (ownerId) =>
        accountService
          ? accountService.closed(ownerId)
          : isAccessRevoked(database, ownerId),
      webTools: async (ownerId, agentId) => {
        const disabled = await approvalService.disabledTools(ownerId, agentId);
        return webTools({
          search: webSearchSetup,
          crawl: webCrawlSetup,
          scope: `${ownerId}:phone`,
        }).filter(
          (tool) =>
            [WEB_SEARCH_REF, WEB_FETCH_REF].includes(tool.ref) &&
            !disabled(tool.ref),
        );
      },
    });
  if (accountService) {
    const sweeps = [
      async () => {
        const { checked, unreachable } = await accountService.sweep();
        if (unreachable > 0)
          console.error(
            JSON.stringify({
              type: "xiongbao-account-unreachable",
              checked,
              unreachable,
            }),
          );
      },
      async () => phoneTaskRunner?.sweep(),
    ];
    startup.acquireSync(
      () =>
        repeatAfterEach(async () => {
          for (const each of await Promise.allSettled(
            sweeps.map((sweep) => sweep()),
          ))
            if (each.status === "rejected")
              console.error(
                JSON.stringify({
                  type: "xiongbao-account-sweep-error",
                  error: reasonWithoutStatement(each.reason),
                }),
              );
        }, 60_000),
      (resource) => resource.stop(),
    );
  }
  // 管理员解掉的对应过一会儿再收一遍。现在接没接熊宝账号都看：关掉它以前解掉的也要收完。
  startup.acquireSync(
    () => repeatAfterEach(() => goThroughUnbound(accountWork), 60_000),
    (resource) => resource.stop(),
  );

  /*
   * Check-ins: a Bot reading its owner's apps quietly in the background, restricted to reads by its
   * initiator (see proactive/restriction.ts), through the same headless turn runner and work queue as
   * routines. What one raises is listed in the app at once and reaches the person in a ping, at most
   * one an hour, folding every Bot's items (proactive/ping.ts). Started items run as tasks (above).
   *
   * Each check-in files its own card on the board (story C2); see `ProactiveEngineDeps.board`.
   * M3: product decision pending on whether an hourly check-in should open a card and charge quota.
   */
  const proactiveEngine = createProactiveEngine({
    store: proactiveStore,
    signInOf,
    quietUntil,
    // A check-in forms memories only where there is memory.
    ...(editionHasMemory(config.edition)
      ? { memory: personalMemoryStore }
      : {}),
    queue: createWorkQueue(database),
    owner: workOwner("proactive"),
    board: taskProjector,
    // Only a check-in that raises something files a card and counts against the month.
    quota,
    runTurn: createTurnRunner({
      intelligence: routineIntelligence,
      runner: routineAgentRunner,
      buildAgentFor,
      // Only the run's own tools and refusals: no computer, no components.
      toolsForTurn: (input) => proactiveEngine.toolsForTurn(input),
      turnTimeoutMs: 3 * 60_000,
    }),
    resolveScope: deliveryScopeFor,
    // The organization's Check-ins switch and per-Bot daily cap, read fresh on every check.
    admin: proactiveAdmin,
    // A ping: push once to each phone, one message per chat platform, the app list at once.
    attention: deliveryRouter,
    tasks: taskRunner,
    /*
     * Nothing the person connected that this Bot can read means a check-in could find nothing: it
     * never reaches the model. Otherwise these are the apps its instruction names, and every other
     * tool the Bot holds is answered with a refusal if the model calls it anyway.
     */
    ...checkInToolsFor(
      (ownerUserId) => loadToolsForActor(ownerUserId),
      checkInScope,
    ),
    catalogue: pluginStore,
    mintThreadId: () => threadIdentity.mint(),
  });
  startup.acquireSync(
    () =>
      repeatAfterEach(async () => {
        try {
          await proactiveEngine.sweep();
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "proactive-sweep-error",
              error: error instanceof Error ? error.name : "UnknownError",
              timestamp: new Date().toISOString(),
            }),
          );
        }
      }, 60_000),
    (resource) => resource.stop(),
  );
  /*
   * 每轮自动抽记忆（期 2，memory/extract.ts）：挂在线程运行器的「轮次结束」上，因为每一种轮次（人的单聊、
   * 看板卡的一轮、例行任务）都从这里经过，而且此刻这一轮的事件和线程都是完整的；只对人自己开的单聊轮
   * （`kind: "chat"`）抽，看板和例行的轮次不是人在说话。有记忆的版本才抽（个人版可用
   * `XIONGBAO_PERSONAL_MEMORY=off` 关），`XIONGBAO_MEMORY_EXTRACT=off` 单独关抽取；员工的工具权限里关掉
   * `memory/save_observed_memory` 的也不抽。抽出的存成待确认的观察记忆，失败只记日志。
   */
  const agentModelFor = createPurposeModel({
    resolve: resolveAgentModel,
    deployment: async (agentId, modelName) => {
      try {
        if (!modelName) return await deploymentModelFor(agentId);
        const key = await resolveRuntimeModelApiKey();
        return key
          ? deploymentModel({ ...runtimeModel, defaultModel: modelName }, key)
          : undefined;
      } catch {
        return undefined;
      }
    },
    // 期 1·1.5：员工设置里的轻量模型；背景小活（抽记忆、复盘）用它，没设置就是平时的模型。
    lightModelOf: (agentId) =>
      database
        .select({ configuration: agents.configuration })
        .from(agents)
        .where(eq(agents.id, agentId))
        .limit(1)
        .then(([row]) => lightModelOf(row?.configuration)),
    allowed: async () =>
      (await modelCatalogue.read()).models.map((model) => model.id),
  });
  const extractTurnMemories = createMemoryExtractor({
    store: personalMemoryStore,
    relatedCandidates: (ownerUserId, agentId) =>
      memoryIngestion.visibleTo(ownerUserId, agentId),
    modelFor: agentModelFor,
    enabled: async (ownerUserId, agentId) =>
      editionHasMemory(config.edition) &&
      memoryExtractEnabled() &&
      !(await approvalService.disabledTools(ownerUserId, agentId))(
        "memory/save_observed_memory",
      ),
  });
  /*
   * 做完复盘（learning/retrospect.ts）：一轮的工具调用到了 `XIONGBAO_RETRO_MIN_STEPS` 步（默认 15）就看一遍轨迹
   * 和每一步成没成，值得就存成技能：只给自己用的立刻授予这位员工，要共享的进本人的待审列表。每一种轮次都看
   * （看板卡的一轮、例行任务也是长活）。看板卡交付成功（`deliver_task` 被接受，进入待验收）也复盘，门槛是
   * `XIONGBAO_RETRO_CARD_MIN_STEPS`（默认 6），交付在这张卡的哪一轮都认；本人验收一张看板卡是另一处触发（见 `/api/tasks` 的 `onReviewed`）。
   * 工具权限里关掉 `bot/save_learned_skill` 的员工不复盘。
   */
  const retrospectTurn = createRetrospector({
    database,
    selfSkill: selfSkillDepsFor,
    modelFor: agentModelFor,
    enabled: async (ownerUserId, agentId) =>
      !(await approvalService.disabledTools(ownerUserId, agentId))(
        SAVE_SKILL_REF,
      ),
    existingSkills: async (agentId, excludeSlugs = []) =>
      (await pluginStore.listForAgent(agentId)).skills
        .filter((skill) => !excludeSlugs.includes(skill.slug))
        .map((skill) => skill.title),
  });
  const observeRetro = createRetroObserver({
    retrospect: retrospectTurn,
    deliveredCard: (runId) => deliveredCardOf(database, runId),
    cardOfRound: (runId) => deliveredCardOfRound(database, runId),
    cardHandedInBefore: (turn) =>
      handedInCardOfThread(database, turn.threadId, turn.agentId),
    cardTurn: (taskId, current) =>
      cardRetroTurn(database, taskId, "card_delivered", current),
    /*
     * 项目经验（项目说明书）：值得复盘的一轮，按它开工时提示词点名的项目（`announced`，按机器主人/员工记），
     * 用轻量模型提最多 3 条记进那本说明书的「经验」。只记项目主人本人的那一轮：键里的机器主人就是这一轮的人。
     * 在后台跑，不影响技能复盘。只在设备模式：云端没有项目。
     */
    ...(config.tenantRuntime === "device"
      ? {
          projectLessons: createProjectLessonExtractor({
            modelFor: agentModelFor,
            // 工具权限里关掉了记经验（团队、员工主人或本人的规则）就不提。
            enabled: async (ownerUserId, agentId) =>
              !(await approvalService.disabledTools(ownerUserId, agentId))(
                NOTE_PROJECT_LESSON_REF,
              ),
            wiki: projectWikiStore,
            projectOf: (tenant, agentId) => {
              const projectId = projectContext.announcedProject(
                tenant,
                agentId,
              );
              return projectId ? { projectId, ownerTenantId: tenant } : null;
            },
          }),
        }
      : {}),
    // 人用 `/命令` 点了员工自己写的技能：记成用过。
    markUsed: async (turn) => {
      const at = new Date();
      await markPickedSkillUsed(database, turn, at);
      // 对得上这件事、已经放进上下文的自写技能：同样记成用过。
      await markInjectedSkillsUsed(
        database,
        turn,
        async (agentId) => (await pluginStore.listForAgent(agentId)).skills,
        at,
      );
    },
  });
  localThreadRunner.observeTurns(async (turn) => {
    await observeRetro(turn);
  });
  localThreadRunner.observeTurns(async (turn) => {
    if (turn.kind !== "chat") return;
    await extractTurnMemories({
      ownerUserId: turn.tenant,
      agentId: turn.agentId,
      threadId: turn.threadId,
      runId: turn.runId,
      messages: turn.messages,
      reply: replyTextOf(turn.events),
      failed: turn.failed,
    });
  });
  /*
   * 本地学习（L1，local-learning/engine.ts）：每人每天读自己最近的对话，用那位员工的模型提出技能
   * 草案，等本人在设置「学习」里审。对话不出库；模型调用经 `resolveAgentModel` 计到这个人名下，
   * 本月任务额度用完就跳过。多副本时同一个人只有一个副本认领（带条件的 upsert）。
   * `XIONGBAO_LOCAL_LEARNING=off` 时不建、不扫。
   */
  const localLearningEngine = config.localLearning
    ? createLocalLearningEngine({
        database,
        quota,
        modelFor: async (agentId) => {
          try {
            return await resolveAgentModel(
              agentId,
              await deploymentModelFor(agentId),
            );
          } catch {
            return null;
          }
        },
        skillsFor: async (agentId) =>
          (await pluginStore.listForAgent(agentId)).skills.map(
            (skill) => skill.title,
          ),
      })
    : undefined;
  if (localLearningEngine)
    startup.acquireSync(
      () =>
        repeatAfterEach(async () => {
          try {
            await localLearningEngine.sweep();
          } catch (error) {
            console.error(
              JSON.stringify({
                type: "local-learning-sweep-error",
                error: error instanceof Error ? error.name : "UnknownError",
                timestamp: new Date().toISOString(),
              }),
            );
          }
        }, 30 * 60_000),
      (resource) => resource.stop(),
    );
  /*
   * Automations (D06 AUT1/AUT3/AUT4, C2/C3): a person's standing "run this Waker when..." rules.
   *
   * One loop, both halves of `automations/sweep.ts`: due triggers become work items in their owner's
   * frame, then claimed items become firings, each run by the Waker executor through the same
   * unattended turn runner as a routine (same gates, same card, same ceiling). WakerFlow targets have
   * no executor until D10, so the store refuses them at save time.
   */
  const automationQueue = createWorkQueue(database);
  const wakerAutomationExecutor = createWakerAutomationExecutor({
    store: automationStore,
    channels: channelStore,
    actorFor,
    runTurn: unattendedTurnRunner,
    hold: holdConversation,
    board: taskProjector,
    quota,
    deviceIdOf: deviceIdForBot,
    accessRevokedOf: (userId: string, since?: number) =>
      accessLost(database, userId, since),
    signInOf,
    // AUT3: a WakerFlow target starts one run through the same path as the WakerFlow page's 运行.
    wakerflows: wakerFlowStore,
  });
  const automationSweep = {
    store: automationStore,
    queue: automationQueue,
    owner: workOwner("automation"),
    executors: {
      waker: (firing: AutomationFiring, event?: AutomationEvent) =>
        wakerAutomationExecutor.run(firing, event),
      wakerflow: (firing: AutomationFiring, event?: AutomationEvent) =>
        wakerAutomationExecutor.run(firing, event),
    },
    // A turn can take minutes; it must not hold the next pass's offers past their grace window.
    background: (run: () => Promise<void>) => {
      void run();
    },
  };
  /*
   * AUT2: an event (public hook or signed-in API call) is queued straight away; this starts a
   * dispatch at once rather than at the next 30-second pass. Claims are leased, so it may overlap
   * the loop safely, and the loop is still what drains the queue if a wake-up is lost.
   *
   * WOKEN BY THE QUEUE'S OWN NOTIFICATION, NOT BY THE REQUEST (G01-E I5). Every offer says its kind
   * aloud on commit (`work/queue.ts`), and the listener runs the dispatch as `platform` with no
   * request behind it, like the loop. Starting it from the request instead would mean opening
   * `platform` on a member's (or a signed-out caller's) path, or dispatching inside that person's
   * frame, where every other owner's claimed item would be refused as cross-tenant and dropped.
   * It also wakes the replica that did not take the request.
   */
  let automationDispatching = false;
  let automationDispatchAgain = false;
  const dispatchAutomationsNow = async () => {
    if (automationDispatching) {
      automationDispatchAgain = true;
      return;
    }
    automationDispatching = true;
    try {
      do {
        automationDispatchAgain = false;
        await dispatchClaimedAutomations(automationSweep);
      } while (automationDispatchAgain);
    } catch (error) {
      console.error(
        JSON.stringify({
          type: "automation-dispatch-now-error",
          error: error instanceof Error ? error.name : "UnknownError",
          timestamp: new Date().toISOString(),
        }),
      );
    } finally {
      automationDispatching = false;
    }
  };
  await startup.acquire(
    () =>
      startWorkOfferedListener(config.databaseUrl, (kind) => {
        if (kind === AUTOMATION_FIRE_KIND) void dispatchAutomationsNow();
      }),
    (listener) => listener.stop(),
  );
  const automationIngress = {
    queue: automationQueue,
    signingPepper: config.keyEncryptionKey,
    auditStore: bootAuditStore,
  };
  startup.acquireSync(
    () =>
      repeatAfterEach(async () => {
        // First, so an automation whose WakerFlow runs keep failing is switched off before it fires again.
        try {
          await wakerAutomationExecutor.settleFlows();
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "automation-flow-settle-error",
              error: error instanceof Error ? error.name : "UnknownError",
              timestamp: new Date().toISOString(),
            }),
          );
        }
        try {
          await offerDueAutomations(automationSweep);
          const report = await dispatchClaimedAutomations(automationSweep);
          if (report.fired.length || report.skipped.length) {
            console.info(
              JSON.stringify({ type: "automation-dispatch", ...report }),
            );
          }
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "automation-sweep-error",
              error: error instanceof Error ? error.name : "UnknownError",
              timestamp: new Date().toISOString(),
            }),
          );
        }
      }, 30_000),
    (resource) => resource.stop(),
  );
  /*
   * Follow-ups a Bot scheduled for itself: one headless turn each, through the same turn runner as a
   * routine, into the person's conversation with that Bot. See agents/wake-up.ts.
   */
  const wakeUpQueue = createWorkQueue(database);
  const wakeUpRunner = createWakeUpRunner({
    signInOf,
    quietUntil,
    queue: wakeUpQueue,
    store: wakeUpStore,
    owner: workOwner("wake-up"),
    actorFor,
    channels: channelStore,
    hold: holdConversation,
    putBackIsVoid: (userId, runId) => voidPutBack(database, userId, runId),
    runTurn: createTurnRunner({
      // A follow-up a Bot scheduled for itself runs unattended, on the working turn's clock (期五).
      turnTimeoutMs: turnTimeoutFor("unattended"),
      maxToolSegments: toolSegmentsFor("unattended"),
      intelligence: routineIntelligence,
      runner: routineAgentRunner,
      components: headlessComponents,
      buildAgentFor,
      toolsForTurn: async ({ ownerUserId, agentId, initiator }) => {
        if (!computerGateway) return [];
        const actor = await actorFor(ownerUserId);
        const profile = await agentProfileStore.get(actor, agentId);
        if (!profile)
          throw new Error("That Bot is not available to this owner.");
        // A Team Bot's teammate uses the Bot, not its owner's signed-in computer.
        if (!canUseComputer(profile, actor)) return [];
        return createHeadlessComputerTools({
          gateway: computerGateway,
          seat: await computerGateway.seatFor(agentId, actor.id),
          actor: { id: actor.id, userId: actor.id, initiator },
          auditStore: bootAuditStore,
          ...(signInService ? { signIn: signInService } : {}),
          machine: computerMachine,
          apps: await usesDeviceApps(agentId, actor.id),
          disabled: await approvalService.disabledTools(actor.id, agentId),
        });
      },
    }),
    notify: (scope, input) => deliveryNotifications(scope, input),
  });
  startup.acquireSync(
    () =>
      repeatAfterEach(async () => {
        try {
          const report = await wakeUpRunner.sweep();
          if (report.ran.length || report.skipped.length)
            console.info(JSON.stringify({ type: "bot-follow-up", ...report }));
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "bot-follow-up-error",
              error: error instanceof Error ? error.message : String(error),
              timestamp: new Date().toISOString(),
            }),
          );
        }
      }, 5_000),
    (resource) => resource.stop(),
  );
  startup.acquireSync(
    () =>
      repeatAfterEach(async () => {
        await wakeUpRunner.reap().catch(() => 0);
      }, 60 * 60_000),
    (resource) => resource.stop(),
  );
  /*
   * 心跳（期 3·3.1，heartbeat/runner.ts）：队列上到点的醒来，在本人的帧里照员工的清单检查，没事静默收工，
   * 有事才写进单聊、发通知。模型那一轮用员工的轻量模型（agents/light-model.ts 认 `heartbeat:` 的发起者），
   * 沿用巡检的几道关和每天次数上限，受安静时段管。XIONGBAO_HEARTBEAT=off 整个关掉，到点的条目不领、不排下一次。
   */
  /*
   * 看板自主认领（期 3·3.3，tasks/claim.ts、tasks/card-autonomy.ts）：卡的账，和领到之后开工的那一层。开工要用后面才
   * 建好的 `nudgeRuns`，所以这一层晚绑定（同 `deliveryNotifications`）。
   */
  /*
   * 心跳醒来、新卡踢员工之前的几道关（沿用巡检的）：本人关了主动检查、员工被暂停、管理员关了、本月额度用完。
   * 答非空就是不做，原因写在里面；都不是答 null。
   */
  const heartbeatGate = async ({
    ownerUserId,
    agentId,
  }: {
    ownerUserId: string;
    agentId: string;
  }) => {
    if (await proactiveStore.personOff(ownerUserId))
      return "off_person" as const;
    if (await accessLost(database, ownerUserId)) return "paused" as const;
    if (await proactiveStore.paused(ownerUserId, agentId))
      return "paused" as const;
    // Asked by itself, because `allowed` answers no for this too and the log would then blame an administrator.
    if (await consentDue(ownerUserId)) return "consent_due" as const;
    if (!(await proactiveEngine.allowed(ownerUserId)))
      return "off_admin" as const;
    try {
      await quota.assertCapacity(ownerUserId, "tasksPerMonth");
    } catch (error) {
      if (error instanceof QuotaExceeded) return "quota" as const;
      throw error;
    }
    return null;
  };
  const boardCardStore = createBoardCards(database);
  let cardAutonomy: ReturnType<typeof createCardAutonomy> | undefined;
  if (process.env.XIONGBAO_HEARTBEAT?.trim().toLowerCase() !== "off") {
    const heartbeatRunner = createHeartbeatRunner({
      signInOf,
      queue: createWorkQueue(database),
      store: heartbeatStore,
      owner: workOwner("heartbeat"),
      runTurn: createTurnRunner({
        intelligence: routineIntelligence,
        runner: routineAgentRunner,
        components: headlessComponents,
        buildAgentFor,
        // 轻量轮：不带电脑，守着巡检那样的轻量时钟。
        toolsForTurn: async () => [],
        turnTimeoutMs: turnTimeoutFor("patrol"),
        maxToolSegments: toolSegmentsFor("patrol"),
      }),
      mintThreadId: () => threadIdentity.mint(),
      actorFor,
      channels: channelStore,
      quietUntil,
      gate: heartbeatGate,
      dailyRuns: (agentId) => proactiveAdmin.proactiveDailyRuns(agentId),
      // 醒来时先认领派给自己岗位的卡并开工（不用模型）；看板那一层建好之前（启动的头几秒）领不了，下一次醒来再领。
      claimCards: async ({ ownerUserId, agentId }) =>
        (await cardAutonomy?.claimAndStart(ownerUserId, agentId)) ?? 0,
      notify: (scope, input) => deliveryNotifications(scope, input),
      board: taskProjector,
    });
    startup.acquireSync(
      () =>
        repeatAfterEach(async () => {
          try {
            // 一次领一条；到点的有好几条就连着做，最多一口气十条，剩下的下一轮接着做。
            for (let beats = 0; beats < 10; beats += 1) {
              const report = await heartbeatRunner.sweep();
              if (report.ran.length === 0 && report.skipped.length === 0) break;
              console.info(JSON.stringify({ type: "heartbeat", ...report }));
            }
          } catch (error) {
            console.error(
              JSON.stringify({
                type: "heartbeat-error",
                error: error instanceof Error ? error.name : "UnknownError",
                timestamp: new Date().toISOString(),
              }),
            );
          }
        }, 10_000),
      (resource) => resource.stop(),
    );
    startup.acquireSync(
      () =>
        repeatAfterEach(async () => {
          await heartbeatRunner.reap().catch(() => 0);
        }, 60 * 60_000),
      (resource) => resource.stop(),
    );
  }
  DELIVERY_WORK_KINDS.map((kind) =>
    startup.acquireSync(
      () =>
        repeatAfterEach(async () => {
          try {
            await deliveryRouter.sweep(kind);
          } catch (error) {
            console.error(
              JSON.stringify({
                type: "delivery-worker-error",
                kind,
                errorType: error instanceof Error ? error.name : "UnknownError",
              }),
            );
          }
        }, 2_000),
      (resource) => resource.stop(),
    ),
  );

  const personResponseOwner = workOwner("person-response");
  /**
   * Conversations with several Bots. Each Bot turn is an ordinary headless AG-UI turn into that Bot's
   * own group thread, built exactly as a routine's is, so governance, learning and the computer tools
   * apply unchanged; Bots answering each other reuse the handoff desk's grant and caps.
   */
  const staffingProposalStore = createStaffingProposalStore(database);
  /** Whether this person may run the Bot in a group; the crew routes ask the same (`canUse`). */
  const canUseGroupBot = async (ownerUserId: string, agentId: string) =>
    Boolean(await agentProfileStore.get(await actorFor(ownerUserId), agentId));
  const groupTurnOptions: Parameters<typeof createTurnRunner>[0] = {
    intelligence: routineIntelligence,
    runner: routineAgentRunner,
    components: headlessComponents,
    buildAgentFor,
    toolsForTurn: computerToolsForTurn,
  };
  /*
   * An external employee in a group runs through the same transport as in its own chat, in its own
   * group thread (its lane is that thread). Its turn may wait hours for its owner's permission, so
   * the group does not wait for it: it is queued and started like a turn that waited for its
   * computer, and its answer is posted into the group when it ends (`createAcpGroupTurn`).
   */
  /*
   * A group's external employee, read in its hirer's frame whoever asked: a group member's own frame
   * need not see a private employee's row. Whose it is comes from `ownerTenantOfBot`.
   */
  const externalEmployee = async (agentId: string) => {
    const owner = await ownerTenantOfBot(database, agentId);
    return owner
      ? runAsTenant(owner, () => loadDeviceAcpEmployee(database, agentId))
      : null;
  };
  const groupTurnRunner = routeExternalTurns({
    isExternal: async (agentId) => (await externalEmployee(agentId)) !== null,
    normal: createGroupTurnRunner(groupTurnOptions),
    external: createAcpGroupTurn({
      turns: acpTurnStore,
      relay: acpRelay,
      channel: acpChannel,
      employeeFor: externalEmployee,
      onlineElsewhere: deviceOnlineElsewhere,
      delivery: acpDelivery,
    }),
  });
  const groupStore = createGroupStore(database, () => threadIdentity.mint());
  const baseGroupConversations = createGroupConversations({
    store: groupStore,
    queue: markedAtCut(database, createWorkQueue(database)),
    owner: workOwner("group"),
    /*
     * The Bots the asker may use, and an external employee its hirer put in the group for every
     * member (spec §6): its profile stays private to the hirer everywhere else.
     */
    roster: createGroupRoster({
      actorFor,
      channel: (actor, channelId) => channelStore.get(actor, channelId),
      profile: (actor, agentId) => agentProfileStore.get(actor, agentId),
      externalEmployees: (agentIds) =>
        externalEmployeesAmong(database, agentIds),
      members: (channelId) => groupStore.members(channelId),
    }),
    runTurn: groupTurnRunner,
    caps: config.handoff,
    // The handoff desk's own grant check, read per hop and failing closed.
    mayAddress: async (fromBotId, toBotId) =>
      (
        await pluginStore
          .botsReachableFrom(fromBotId)
          .catch(() => [] as string[])
      ).includes(toBotId),
    auditStore: bootAuditStore,
    /*
     * An ask in a group is board work too (ticket 019, spec B1-B2).
     *
     * The same projector a person's browser turn and a routine firing write through, keyed by the turn's
     * own run id -- which is also the id an approval raised inside that turn is filed under, so the card
     * lands in 需要操作 when the coworker stops to ask, and comes back on its own when the person answers.
     */
    board: closingBoard,
    // A person's message on a thread with an open followed card is a round of that card (一件活一张卡).
    delivery: deliveryLoop,
    // A turn that ends without a hand-in moves its card to 等验收 carrying the files it wrote.
    workspaceFilesOf: (tenantId, runRef) =>
      evidenceGate.workspaceFilesOf({ tenantId, runRef }),
    eventsPersisted: (runId) => whenRunPersisted(runId),
    activity: async (turn, agentId, text, sourceId, fixed) =>
      channelStore.recordActivity(
        await actorFor(turn.ownerUserId),
        turn.channelId,
        { text, agentId, at: new Date(), ...(fixed ? { fixed } : {}) },
        { id: sourceId },
      ),
    // A status line changed (an external employee's permission, Task 12): members read it again.
    announce: (event) => notifyChannelActivity(database, event),
    busy: async (turn, busy) =>
      channelStore.signalChannelBusy(
        await actorFor(turn.ownerUserId),
        turn.channelId,
        busy,
      ),
    // A group is shared (`team`), so the people later added to it read it in their own frames.
    createChannel: async (ownerUserId, agentIds, options) =>
      channelStore.create(await actorFor(ownerUserId), agentIds, options),
    // Adding a Bot to an existing group passes the same access filter as naming it at creation.
    canUseBot: canUseGroupBot,
    // Only its hirer adds or removes an external employee, whoever started the group (spec §6).
    externalHirer: (agentId) => externalHirerOf(database, agentId),
    // The owner says whether a Bot's words may reach the other people in a group.
    privateShare: createPrivateShareCheck({ approvals: approvalService.store }),
    // A Team Bot's consent card raised in a group turn is drawn in the shared transcript.
    listenForConsent: (ownerUserId, agentId) =>
      teamBots.listenForConsent(ownerUserId, agentId),
  });
  const groupConversations = withWakerGroupLink(
    baseGroupConversations,
    wakerGroupLink,
  );
  /*
   * A followed card's conversation (spec 2026-11-15-delivery-loop §6): a 退回 is said in its thread as
   * the person and answered there, on the same unattended runner a dispatched `@` runs on (a group
   * card's, in the group); a 取消 or a hand-over stops the round through the runner's stop, and an
   * external coworker's queued or running turns on the card's thread through the relay's own stop.
   */
  const cardTurns = createCardTurns({
    database,
    runTurn: unattendedTurnRunner,
    runner: localThreadRunner,
    // The person's words in a card's thread open with its failure hand-over, as the server's rounds do.
    failureHandoffs: deliveryLoop,
    // A group card's words go to the group, through the group's own send, as the person.
    groupSend: (ownerUserId, channelId, input, options) =>
      groupConversations.send(ownerUserId, channelId, input, options),
    botName: async (tenantId, agentId) =>
      (await agentProfileStore.get(await actorFor(tenantId), agentId))?.name ??
      null,
    cancelExternalTurn: cancelExternalTurns({
      turns: acpTurnStore,
      relay: acpRelay,
    }),
  });
  /*
   * The server's own rounds on a followed card (spec §8, `tasks/nudge-run.ts`): the checker's nudge,
   * the person's 再催, and the hand-over to a new coworker -- one turn on the card's thread in the
   * server's voice, on the same unattended runner, hung on the card: no card of its own, no push, no
   * wake-up allowance, no month's quota.
   */
  const nudgeRuns = createNudgeRuns({
    database,
    runTurn: unattendedTurnRunner,
    runner: localThreadRunner,
    turns: cardTurns,
    // A hand-over goes to a coworker this person can use, on their one-to-one conversation with it.
    coworkerThread: async (tenantId, agentId) => {
      const actor = await actorFor(tenantId);
      if (!(await agentProfileStore.get(actor, agentId))) return null;
      return (await channelStore.direct(actor, agentId)).threadId;
    },
    // An external employee's 再催 and hand-over name no tool it does not hold.
    isExternal: (tenantId, agentId) =>
      isExternalEmployee(database, tenantId, agentId),
  });
  cardAutonomy = createCardAutonomy({
    cards: boardCardStore,
    board: taskProjector,
    delivery: deliveryLoop,
    rounds: nudgeRuns,
    actorFor,
    channels: channelStore,
    // 外部员工自己干活、不走三步；被暂停的、关了 `accept_task` 的员工不自己接活。
    canClaim: async (ownerUserId, agentId) => {
      if (await isExternalEmployee(database, ownerUserId, agentId))
        return false;
      if (await proactiveStore.paused(ownerUserId, agentId)) return false;
      return !(await approvalService.disabledTools(ownerUserId, agentId))(
        ACCEPT_TASK_REF,
      );
    },
    quietUntil,
    gate: heartbeatGate,
  });
  /*
   * Where the delivery loop speaks to the person outside a conversation (spec §10,
   * `tasks/briefing.ts`): the checker's reminders and the start and end briefings, to their push
   * devices and their connected Slack, Teams and SMS, filed under the card's conversation.
   */
  const taskNotices = createTaskNotices({
    database,
    router: deliveryRouter,
    scopeFor: deliveryScopeFor,
    workHours: savedWorkHours(database),
    agentName: async (tenantId, agentId) =>
      (await agentProfileStore.get(await actorFor(tenantId), agentId))?.name ??
      null,
  });
  handInNotice = (tenantId, taskId) => taskNotices.handin(tenantId, taskId);
  /*
   * 微信长轮询（delivery/wechat/poller.ts）：每 2 秒认领一批账号各拉一次，每条消息在本人的帧里交给入站分流
   * （delivery/wechat/inbound.ts）：选员工、在默认单聊里开一轮、回复加「【员工名】」发回微信。
   * 关停时先停循环，同时中止在途的长轮询（之后拉到的批次不处理、不存游标），再给在跑的员工那一轮最多 7 秒
   * （WECHAT_SHUTDOWN_GRACE_MS）自己跑完；到时还有在途的就中止，再等它们收尾，之后才关数据库连接（finalizers
   * 在资源之后；所有资源在关停一开始并行收尾）。还没开的一轮抛错、重启后整条重来；已经开了被中止的记为失败，
   * 微信里回「服务正在更新……」，这条消息不会再处理（至多一次）。`docker rm -f` 直接 SIGKILL，什么都不等。
   */
  if (wechatBind) {
    /*
     * 在微信里拍板（delivery/wechat/decisions.ts）：审批回数字、交付闭环回「验收 / 退回 原因 / 再催 / 延期 时间 /
     * 换人 / 取消」，走审批服务和 tasks 路由同一套服务函数（所以接在 cardTurns、nudgeRuns 之后）。
     */
    const wechatDecisions = createWechatDecisions({
      database,
      wechat: wechatStore,
      approvals: approvalService,
      deliveries: deliveryStore,
      delivery: deliveryLoop,
      turns: cardTurns,
      rounds: nudgeRuns,
      bots: agentProfileStore,
      actorFor,
      acceptTaskDisabled: async (tenantId, agentId) =>
        (await approvalService.disabledTools(tenantId, agentId))(
          ACCEPT_TASK_REF,
        ),
      timeZone: async (tenantId) =>
        (await readWorkHours(database, tenantId)).timeZone,
      // 「延期 周五」没说几点：按这个人作息的收工时间。
      endOfDay: async (tenantId) =>
        (await readWorkHours(database, tenantId)).end,
      appUrl: config.appUrl ?? config.publicUrl ?? null,
    });
    wechatPromptOpeners = wechatDecisions;
    const wechatPoller = createWechatPoller({
      database,
      wechat: wechatStore,
      ilink: wechatIlink,
      credentials: credentialStore,
      keyEncryptionKey: config.keyEncryptionKey,
      inbound: createWechatInbound({
        wechat: wechatStore,
        deliveries: deliveryStore,
        router: deliveryRouter,
        channels: channelStore,
        bots: agentProfileStore,
        actorFor,
        scopeFor: deliveryScopeFor,
        send: wechatSend,
        appUrl: config.appUrl ?? config.publicUrl ?? null,
        prompts: wechatDecisions.handlers,
        approvalPrompts: (userId, approvalIds) =>
          wechatDecisions.openApprovalPrompts(userId, approvalIds, {
            onlyCreated: true,
          }),
      }),
      owner: workOwner("wechat"),
    });
    startup.acquireSync(
      () =>
        repeatAfterEach(async () => {
          try {
            await wechatPoller.tick();
          } catch (error) {
            console.error(
              JSON.stringify({
                type: "wechat-poller-error",
                error: error instanceof Error ? error.name : "UnknownError",
                timestamp: new Date().toISOString(),
              }),
            );
          }
        }, 2_000),
      async (resource) => {
        resource.stop();
        await wechatPoller.shutdown();
      },
    );
  }
  let feishuInbound: ReturnType<typeof createFeishuInbound> | undefined;
  let feishuWsRunner: ReturnType<typeof createFeishuWsRunner> | undefined;
  if (feishuOn) {
    feishuInbound = createFeishuInbound({
      database,
      store: feishuStore,
      resolveSecret: async (connection) => {
        const secret = await feishuStore.readConnectionSecret(
          connection,
          credentialStore,
          config.keyEncryptionKey,
        );
        return secret
          ? { appId: connection.appId, appSecret: secret.appSecret }
          : null;
      },
      client: feishuClient,
      signer: feishuCardSigner,
      deliveries: deliveryStore,
      router: deliveryRouter,
      channels: channelStore,
      bots: agentProfileStore,
      actorFor,
      scopeFor: deliveryScopeFor,
      approvals: approvalService,
      delivery: deliveryLoop,
      turns: cardTurns,
      rounds: nudgeRuns,
      timeZone: async (tenantId) =>
        (await readWorkHours(database, tenantId)).timeZone,
      endOfDay: async (tenantId) =>
        (await readWorkHours(database, tenantId)).end,
      appUrl: config.appUrl ?? config.publicUrl ?? null,
    });
    feishuCardBuilder = feishuInbound.cards;
    const activeInbound = feishuInbound;
    feishuWsRunner = createFeishuWsRunner({
      client: feishuClient,
      resolveCredentials: async () => {
        const conn = await feishuStore.getConnection("feishu");
        if (!conn || conn.status === "disabled" || conn.receiveMode !== "ws") {
          return null;
        }
        const secret = await feishuStore.readConnectionSecret(
          conn,
          credentialStore,
          config.keyEncryptionKey,
        );
        return secret
          ? { appId: conn.appId, appSecret: secret.appSecret }
          : null;
      },
      // 卡片回调同步（responseData 随 ACK 返回）；文本消息登记后台跑，立即回 ACK。
      onEvent: createFeishuWsEventHandler({
        tasks: inboundTasks,
        inbound: activeInbound,
      }),
    });
    const activeWs = feishuWsRunner;
    inboundTasks.addIntake(() => activeWs.stop());
    startup.acquireSync(
      () => {
        void feishuStore
          .getConnection("feishu")
          .then((conn) => {
            if (
              conn &&
              conn.status !== "disabled" &&
              conn.receiveMode === "ws"
            ) {
              activeWs.start();
            }
          })
          .catch(() => {});
        return activeWs;
      },
      async (runner) => {
        await runner.stop();
      },
    );
  }
  let dingtalkInbound: ReturnType<typeof createDingTalkInbound> | undefined;
  let dingtalkWsRunner: ReturnType<typeof createDingTalkWsRunner> | undefined;
  if (dingtalkOn) {
    dingtalkInbound = createDingTalkInbound({
      database,
      store: feishuStore,
      resolveSecret: resolveDingTalkCreds,
      client: dingtalkClient,
      signer: feishuCardSigner,
      deliveries: deliveryStore,
      router: deliveryRouter,
      channels: channelStore,
      bots: agentProfileStore,
      actorFor,
      scopeFor: deliveryScopeFor,
      approvals: approvalService,
      delivery: deliveryLoop,
      turns: cardTurns,
      rounds: nudgeRuns,
      timeZone: async (tenantId) =>
        (await readWorkHours(database, tenantId)).timeZone,
      endOfDay: async (tenantId) =>
        (await readWorkHours(database, tenantId)).end,
      appUrl: config.appUrl ?? config.publicUrl ?? null,
    });
    dingtalkCardBuilder = dingtalkInbound.cards;
    const activeDingTalkInbound = dingtalkInbound;
    dingtalkWsRunner = createDingTalkWsRunner({
      client: dingtalkClient,
      resolveConfig: async () => {
        const conn = await feishuStore.getConnection("dingtalk");
        if (!conn || conn.status === "disabled") return null;
        const creds = await resolveDingTalkCreds(conn);
        return creds
          ? {
              connectionId: conn.id,
              appId: creds.appId,
              appSecret: creds.appSecret,
            }
          : null;
      },
      // ws.ts 已先回 ACK；这里登记后台跑，失败回告、停机时等它跑完。
      onMessage: backgroundMessageHandler({
        tasks: inboundTasks,
        channel: "dingtalk",
        handle: (payload, signal) =>
          activeDingTalkInbound.handleMessageEvent(payload, signal),
        notifyFailure: (payload) =>
          activeDingTalkInbound.notifyMessageFailure(payload),
      }),
      onCardAction: async (payload) =>
        activeDingTalkInbound.handleCardAction(payload),
      onStatus: async (connectionId, status, error) => {
        await feishuStore.setConnectionStatus(
          connectionId,
          status,
          error ?? null,
          status === "connected" ? new Date() : undefined,
        );
      },
    });
    const activeDingTalkWs = dingtalkWsRunner;
    inboundTasks.addIntake(() => activeDingTalkWs.stop());
    startup.acquireSync(
      () => {
        void feishuStore
          .getConnection("dingtalk")
          .then((conn) => {
            if (conn && conn.status !== "disabled") {
              activeDingTalkWs.start();
            }
          })
          .catch(() => {});
        return activeDingTalkWs;
      },
      async (runner) => {
        await runner.stop();
      },
    );
  }
  let wecomInbound: ReturnType<typeof createWeComInbound> | undefined;
  if (wecomOn) {
    wecomInbound = createWeComInbound({
      database,
      store: feishuStore,
      resolveSecret: resolveWeComCreds,
      client: wecomClient,
      signer: feishuCardSigner,
      deliveries: deliveryStore,
      router: deliveryRouter,
      channels: channelStore,
      bots: agentProfileStore,
      actorFor,
      scopeFor: deliveryScopeFor,
      approvals: approvalService,
      delivery: deliveryLoop,
      turns: cardTurns,
      rounds: nudgeRuns,
      timeZone: async (tenantId) =>
        (await readWorkHours(database, tenantId)).timeZone,
      endOfDay: async (tenantId) =>
        (await readWorkHours(database, tenantId)).end,
      appUrl: config.appUrl ?? config.publicUrl ?? null,
    });
    wecomCardBuilder = wecomInbound.cards;
  }
  const coworkerName = async (tenantId: string, agentId: string) =>
    (await agentProfileStore.get(await actorFor(tenantId), agentId))?.name ??
    null;
  /*
   * The delivery checker (spec §8, `tasks/delivery-checker.ts`): once a minute, every followed card
   * that has not ended -- the coworker nudged, the card recorded overdue, the person told. Each card is
   * claimed under its row lock, so replicas checking at once nudge and notify once, and is checked in
   * the tenant stamped on its row. Work hours are the person's own (`readWorkHours`); outside them a
   * reminder is held for the start briefing.
   */
  startup.acquireSync(
    () =>
      repeatAfterEach(async () => {
        try {
          await runDeliveryCheck(
            {
              database,
              quietUntil,
              workHours: savedWorkHours(database),
              notify: (tenantId, notice, now) =>
                taskNotices.notify(tenantId, notice, now),
              nudge: (tenantId, taskId, text) =>
                nudgeRuns.startNudgeRun(tenantId, taskId, text),
              turnRunning: threadRunning(localThreadRunner),
              /*
               * An external employee's turn still queued (its computer away, or its lane busy): the card
               * is checked and the person told, saying so, but the employee is not nudged into a second
               * turn behind it (spec §8, §9). Told in words for an external employee when it is one.
               */
              turnQueued: externalTurnWaiting({
                turns: acpTurnStore,
                reachable: deviceReachableAnywhere,
              }),
              isExternal: (tenantId, agentId) =>
                isExternalEmployee(database, tenantId, agentId),
              agentName: coworkerName,
            },
            new Date(),
          );
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "delivery-check-error",
              error: error instanceof Error ? error.name : "UnknownError",
              timestamp: new Date().toISOString(),
            }),
          );
        }
      }, 60_000),
    (resource) => resource.stop(),
  );
  /*
   * 开工 / 收工清点 (spec §10, `tasks/briefing.ts`): once a minute, everybody with followed work whose
   * work day starts or ends now gets that briefing, once per their local day -- claimed in
   * `task_briefings` before it is built, so a restart or a second replica sends nothing again. Each
   * person is briefed in the tenant stamped on their own cards.
   */
  const briefings = createBriefings({
    database,
    workHours: savedWorkHours(database),
    agentName: coworkerName,
    send: (tenantId, kind, briefing, now) =>
      taskNotices.sendBriefing(tenantId, kind, briefing, now),
  });
  startup.acquireSync(
    () =>
      repeatAfterEach(async () => {
        try {
          await briefings.runBriefings(new Date());
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "task-briefing-error",
              error: error instanceof Error ? error.name : "UnknownError",
              timestamp: new Date().toISOString(),
            }),
          );
        }
      }, 60_000),
    (resource) => resource.stop(),
  );
  acpGroupLine = (input) => groupConversations.acpPermission(input);
  /*
   * Several groups are answered at once (`groupTurnWorkers`): a turn with a computer can take 25
   * minutes, and one worker would hold every other group in the process behind it. The claim keeps one
   * group to one turn at a time (`oneAtATimeBy`), so more workers never answer one group out of order.
   */
  for (let worker = 0; worker < config.groupTurnWorkers; worker += 1)
    startup.acquireSync(
      () =>
        repeatAfterEach(async () => {
          try {
            while (await groupConversations.sweep()) {}
          } catch (error) {
            console.error(
              JSON.stringify({
                type: "group-sweep-error",
                error: error instanceof Error ? error.message : String(error),
                timestamp: new Date().toISOString(),
              }),
            );
          }
        }, 1_000),
      (resource) => resource.stop(),
    );
  /*
   * 群组与群聊合一的开机升级（设计稿 group-unify 第 5 节）：在后台把已有群组转成群聊、给已有群聊补群组、自愈已挂接
   * 的镜像，不挡健康检查。一个副本跑（咨询锁），`XIONGBAO_GROUP_UPGRADE=off` 跳过。员工能不能用，与群聊服务的
   * `canUseBot` 同一个判断；一个角色都没有的所有者 `actorFor` 会拒绝，先问 `hasRole`，记 `no_owner`。
   */
  startup.acquireSync(
    () =>
      startGroupUpgrade({
        database,
        databaseUrl: config.databaseUrl,
        groups: baseGroupConversations,
        link: wakerGroupLink,
        canUse: canUseGroupBot,
        // The same answer `actorFor` acts on: no role is `no_owner`, not a failure every boot.
        hasRole: async (userId) => (await roleOf(userId)) !== null,
      }),
    (task) => task.stop(),
  );

  /*
   * 「招聘与组群」：员工替本人起草提议的工具，与 Routines 一样是按模块解析的内置传输，所以依赖在这里交一次。
   * 它只起草；执行走 `/api/proposals` 与执行器（见下面 `coworker.staffing`），以本人登录的身份。模型名单与员工的模型选择器同一份
   * （`GET /api/models`），角色模板只读本人的与套件的官方卡片。
   */
  useStaffingTools({
    database,
    proposals: staffingProposalStore,
    profiles: agentProfileStore,
    plugins: pluginStore,
    composioConfigured: Boolean(composioBroker),
    ...(composioBroker ? { directory: () => composioBroker.listApps() } : {}),
    routines: routineStore,
    groups: groupConversations,
    catalogue: createModelShelf({ database, quota }),
    roleTemplates: createRoleTemplateStore({
      database,
      profiles: agentProfileStore,
      official: () => officialTemplatesFrom(tenantPackage.agents),
    }),
    auditStore: bootAuditStore,
  });

  /*
   * 技能附件的读工具（skills/list_skill_assets 与 skills/read_skill_asset），与上面两个内置传输同一个
   * 装配缝：transport 在导入时建注册表，那时还没有数据库，依赖在这里交一次。调用层的技能授予复查
   * （read-tool 里查 plugin_grants kind='skill'）只需要数据库，所以依赖就只有它。
   */
  useSkillAssetTools({ database });

  /*
   * `@` a coworker inside a 1:1 conversation (spec B2, B3): a card on the board with the coworker named
   * as executor, and the turn run here, on the channel's own thread, as that coworker. The same
   * unattended runner a routine firing uses, so the pause gate, the "Use Bots" and model-allowlist
   * refusals and the audit trail are the ones that already have suites. See channels/dispatch.ts.
   */
  const channelDispatch = createChannelDispatch({
    queue: markedAtCut(
      database,
      createWorkQueue(database),
      ({ ownerUserId }) => ownerUserId,
    ),
    owner: workOwner("channel-dispatch"),
    board: closingBoard,
    channel: (actor, channelId) => channelStore.get(actor, channelId),
    // The same two ways a coworker can be the caller's that the memory ingestion asks, and a ban
    // freezes this work as it freezes a routine firing (spec J5).
    bot: async (actor, agentId) => {
      if (await isAccessRevoked(database, actor.id)) return null;
      const profile = await agentProfileStore.get(actor, agentId);
      if (profile) return { id: agentId, name: profile.name };
      return (await pluginStore.agentOwner(agentId)) === actor.id
        ? { id: agentId, name: agentId }
        : null;
    },
    actorFor,
    runTurn: unattendedTurnRunner,
    hold: holdConversation,
    stillWanted: dispatchStillWanted(database),
    activity: async ({ actor, channelId, pinnedAgentId, text, sourceId }) =>
      channelStore.recordActivity(
        actor,
        channelId,
        { text, agentId: pinnedAgentId, at: new Date() },
        { id: sourceId },
      ),
    busy: (threadId, busy) => channelStore.signalBusy(threadId, busy),
    // A turn that ends without a hand-in carries the files it wrote to 等验收 (tasks/evidence-gate.ts).
    workspaceFilesOf: (tenantId, runRef) =>
      evidenceGate.workspaceFilesOf({ tenantId, runRef }),
    eventsPersisted: (runId) => whenRunPersisted(runId),
    deviceIdOf: deviceIdForBot,
    modelNotConnected: (agentId) =>
      modelNotConnected(database, agentId, deploymentCredential),
  });
  startup.acquireSync(
    () =>
      repeatAfterEach(async () => {
        try {
          while (await channelDispatch.sweep()) {}
        } catch (error) {
          console.error(
            JSON.stringify({
              type: "channel-dispatch-sweep-error",
              error: error instanceof Error ? error.message : String(error),
              timestamp: new Date().toISOString(),
            }),
          );
        }
      }, 1_000),
    (resource) => resource.stop(),
  );

  /*
   * A person's answer to a Bot's question (approvals/person-response-sweep.ts): claimed, checked
   * against where it was asked, the turn that asked resumed in the answer's own tenant, and the reply
   * posted back to the channel the question came from. The card that asked goes on to review (I3).
   */
  startup.acquireSync(
    () =>
      repeatWithWorkers(
        RESUME_WORKERS,
        createPersonResponseTick({
          approvalQueue,
          personResponseOwner,
          database,
          authoriseQuestion,
          approvalContinuationRunner: waitingContinuationRunner,
          responsibilityStore,
          responsibilityAnswerTurn: (goal) =>
            oneAtATime(holdConversation, responsibilityAnswerTurn(goal)),
          sourceForCoordinationRun,
          channelStore,
          actorFor,
          notify: (scope, input) => deliveryNotifications(scope, input),
          board: taskProjector,
          say: sayAsBot,
          accessLost: (userId) => accessLost(database, userId),
          calledOff: (tenantId, initiator) =>
            runCalledOff(database, tenantId, initiator),
          reopen: (item) => reopenStoppedAnswer(database, item, taskProjector),
        }),
        2_000,
      ),
    (resource) => resource.stop(),
  );

  /**
   * Delivering hops, on every replica.
   *
   * A loop rather than a schedule, because a hop is somebody waiting for an answer rather than
   * housekeeping: the culler's minute-granularity CronJob would be an unexplainable pause in a
   * conversation. Every replica sweeps, and the queue decides which of them gets which hop, so adding a
   * replica adds delivery capacity rather than contention.
   *
   * Only where the capability is switched on. A deployment with a depth cap of zero never has a hop to
   * deliver, and a loop polling for work that cannot exist is a query a second for nothing.
   */
  /*
   * Both zeros switch the capability off, so both have to stop the loop.
   *
   * Gated on the depth alone, a deployment that set the fan-out cap to zero still swept every two
   * seconds for hops that can never be offered: roughly forty thousand claim transactions per replica
   * per day, for a feature it had turned off.
   */
  /**
   * The queue's own wake-up, when handing work between Bots is switched on at all.
   *
   * Held at module scope so the shutdown below can give its connection back. Undefined on a
   * deployment with the capability off, which is a deployment that never started one.
   */

  if (config.handoff.maxDepth > 0 && config.handoff.maxPerRun > 0) {
    // The runner, its delivery, and the loop and queue wake-up that drive them (agents/handoff-wiring.ts),
    // owned by the startup scope so a stopped server gives their connection back.
    await startHandoffDelivery({
      config,
      database,
      bootAuditStore,
      actorFor,
      copilotRuntime,
      threadIdentity,
      groupConversations,
      channelStore,
      board: taskProjector,
      quota,
      modelNotConnected: (agentId) =>
        modelNotConnected(database, agentId, deploymentCredential),
      hold: holdConversation,
      say: sayWhereAsked,
      tellDropped: async (tenantId) => tellDroppedTurns?.(tenantId),
      startup,
    });
  }

  /*
   * And dropping the hops that are over, whether or not the capability is switched on.
   *
   * OUTSIDE THE GATE ABOVE, deliberately. A deployment that switches handing work off still has
   * whatever it made while it was on, and rows that stop being reaped are rows that stay at the head
   * of the queue: switched back on a month later, the first thing that happens is a month-old question
   * being delivered to somebody who has long since stopped waiting. Reaping is housekeeping about the
   * past rather than part of the feature.
   *
   * Every replica reaps; the statement is a delete by age, so two doing it is the same as one doing it.
   * Its own loop rather than a phase of the sweep, so an hour of failing to reap never delays an answer.
   */
  const reaper = createHandoffRunner({
    queue: createWorkQueue(database),
    owner: workOwner("reaper"),
    sign: () => "",
    auditStore: bootAuditStore,
    // Never called: `reap` deletes rows by age and claims nothing.
    delivery: {
      deliver: async () => {
        throw new Error("the reaper does not deliver hops");
      },
    },
  });
  startup.acquireSync(
    () =>
      repeatAfterEach(
        async () => {
          try {
            const purged = await reaper.reap();
            if (purged > 0) {
              console.info(
                JSON.stringify({ type: "bot-handoff-reaped", purged }),
              );
            }
          } catch (error) {
            console.warn(
              "[handoff] hops that are over could not be dropped:",
              error instanceof Error ? error.message : error,
            );
          }
        },
        60 * 60 * 1_000,
      ),
    (resource) => resource.stop(),
  );

  /*
   * 中文 for skills and plugins that arrived in English: their names, summaries, tool descriptions and
   * instructions as the screens show them (migration 0145). Asked of the deployment's model only inside
   * the request of somebody who pressed 「翻译成中文」 (`translations/routes.ts`); no loop sends anything on
   * its own. Display only: what a model is given stays the original.
   */
  const textTranslationStore = createTranslationStore(database);
  const askForChinese = createTranslator(
    createModelCompleter({
      model: runtimeModel,
      resolveApiKey: resolveRuntimeModelApiKey,
      timeoutMs: 60_000,
      maxTokens: 4096,
    }),
  );
  const translateToChinese = (texts: string[]) =>
    runAsTenant("platform", () => askForChinese(texts));

  /*
   * Naming conversations, in the API process rather than `worker/`, which the single-image container
   * does not run. Its own loop, so a slow model never delays a hop.
   */
  const channelSummaries = {
    database,
    queue: createWorkQueue(database),
    transcript: routineIntelligence,
    title: createChannelTitler({
      provider: runtimeModel.provider,
      model: runtimeModel.defaultModel,
      ...(runtimeModel.plan ? { plan: runtimeModel.plan } : {}),
      resolveApiKey: resolveRuntimeModelApiKey,
    }),
    owner: workOwner("summariser"),
  };
  startup.acquireSync(
    () =>
      repeatAfterEach(async () => {
        try {
          await offerChannelsAwaitingSummary(channelSummaries);
          const report = await summariseClaimedChannels(channelSummaries);
          if (report.written.length > 0) {
            console.info(
              JSON.stringify({
                type: "channel-summaries",
                written: report.written,
              }),
            );
          }
          // Same pass: one statement, deletes by age, and two replicas running it changes nothing.
          await forgetSettledSummaries(channelSummaries);
        } catch (error) {
          // Never fatal, and never loud enough to drown the log: a deployment with no model configured
          // reaches this on every pass, and it has not gone wrong, it simply has no titles.
          console.warn(
            "[channels] conversations could not be named:",
            error instanceof Error ? error.message : error,
          );
        }
      }, 10_000),
    (resource) => resource.stop(),
  );

  /*
   * Enterprise controls (server/src/admin): capability switches, SSO-required, SCIM offboarding,
   * computer termination, network policy push, Action Recording, the model allowlist and the
   * OpenTelemetry/SIEM export of the audit trail. Installed before the app so the computer boundary,
   * the HTTP gate and the guarded stores below all see it from the first request.
   */
  await startup.acquire(
    () =>
      installEnterpriseControls({
        database,
        databaseUrl: config.databaseUrl,
        auditStore: bootAuditStore,
        // An external employee's agent on its computer reaches the model proxy, whatever the list says.
        alwaysAllowed: originRules([agentModelComputerUrl]),
        ...(computerProvider ? { provider: computerProvider } : {}),
        ...(config.computer?.token
          ? { computerToken: config.computer.token }
          : {}),
        ...(config.webBotAuth ? { webBotAuth: config.webBotAuth } : {}),
        builtInModel: `${runtimeModel.provider}/${runtimeModel.defaultModel}`,
        // The bound model by the resolver's own decision, so the allowlist and the usage row name the
        // model a run actually speaks — the deployment's, once a binding's key is revoked.
        agentModelName: async (agentId) =>
          (await resolveNamedAgentModel(agentId))?.name ?? null,
        // The run gate records and judges the model a built-in run will use: the one its settings name,
        // the person's pick, or the default the catalogue chose.
        pickedModel: unboundModelOf,
        people: peopleStore,
        initialAdminEmails: config.auth?.initialAdminEmails ?? [],
        accountOnly: config.xiongbaoAccount?.only === true,
      }),
    (controls) => controls.stop(),
  );
  guardDeliveryStore(
    deliveryStore,
    bootAuditStore,
    (message) => new DeliveryRefusedError(message),
  );
  guardHostAccess(
    hostAccessBroker,
    (message) => new HostAccessRefusedError(message),
  );
  auditRoutineStore(routineStore, bootAuditStore);

  const identityGithubCallback =
    config.githubApp && config.publicUrl
      ? githubCallbackRoutes({
          clientId: config.githubApp.clientId,
          clientSecret: config.githubApp.clientSecret,
          publicUrl: config.publicUrl,
          appUrl: config.appUrl,
          encryptionKey: config.keyEncryptionKey,
          // The people table is the deployment's: read as `platform`, as the request guard does (G01).
          personIsActive: async (userId, since) => {
            const person = await asPlatform(() => peopleStore.find(userId));
            return (
              person !== undefined &&
              !person.revoked &&
              (await accessHeldSince(database, userId, since))
            );
          },
          credentials: credentialStore,
          identity: identityStore,
          auditStore: bootAuditStore,
        })
      : undefined;

  /*
   * The pages an employee made, shown from their own origin (content/*). Who may open which folder
   * is the download rules' (a conversation's run, a card) or the person's own employee; the content
   * server asks the same question again before it renews a grant (`stillAllowed`). Only where there
   * is a computer to read files from and a content source configured.
   */
  const artifactAccessDeps = computerGateway
    ? createArtifactAccessDeps(database, (botId, personId) =>
        computerGateway.seatFor(botId, personId),
      )
    : undefined;
  const contentAccess =
    computerGateway && artifactAccessDeps
      ? createContentAccess({
          canUseBot: computerAccessCheck(agentProfileStore),
          seatFor: (botId, personId) =>
            computerGateway.seatFor(botId, personId),
          accessHeldSince: (personId, at) =>
            accessHeldSince(database, personId, at),
          artifact: artifactAccessDeps,
          roleOf,
          signedOutSince:
            accountService?.signedOutSince ??
            ((personId, openedAt, byToken) =>
              openedBeforePutOut(database, personId, openedAt, byToken)),
        })
      : undefined;
  const contentServer =
    computerGateway &&
    contentAccess &&
    (config.content.port !== undefined || config.content.domain !== undefined)
      ? createContentServer({
          key: config.keyEncryptionKey,
          gateway: computerGateway,
          stillAllowed: (grant) => contentAccess.stillAllowed(grant),
          ...(config.content.domain !== undefined
            ? { domain: config.content.domain }
            : {}),
        })
      : undefined;

  const app = createApp(
    config,
    auth,
    roleRepository,
    createAuditReader(database),
    createCredentialAdminService(
      config.keyEncryptionKey,
      credentialStore,
      createAuditStore(database),
    ),
    createPackageStatusReader(database),
    // The runtime call: the model, per-actor agent loading, and the two identity
    // functions are how a run is attributed to a person.
    copilotRuntime.handler,
    // The only path to an acting call.
    computerGateway,
    policyStore,
    // Bots as durable objects, and the channels they run in.
    agentProfileStore,
    channelStore,
    channelEvents,
    // The same store the boot row uses, so a Bot's own refusal lands in the trail beside its actions.
    bootAuditStore,
    componentStore,
    // MCP servers and packaged skills. Judged by the same policy the computer actions are, read
    // fresh on every call for the same reason: a rule added a moment ago applies to the next call.
    pluginStore,
    // Components authored in the browser. Their governance is the component store's; this owns only
    // the source, which is the part a rebuild would otherwise have owned.
    sandboxedStore,
    // How a thread that has no channel is named, so the direct Bot chat is in the same namespace.
    threadIdentity,
    // Who has signed in, and what an administrator may do about them.
    peopleStore,
    // The enterprise identity providers registered here. Read as facts about the deployment rather
    // than through Better Auth's own listing, which answers per person. See identity-provider-store.ts.
    identityProviderStore,
    // Chooses the coworker for an untagged message, on the deployment's own model and key.
    intentRouter,
    // What a browsing turn's screen looked like when it finished, so the transcript can show it later.
    pageFrameStore,
    // What a due routine actually does: a turn, run as its owner, into the thread they will open.
    routineRunner,
    // A person's own standing instructions: the list, and a switch to stop one.
    routineStore,
    // Where each person is in first-run onboarding, read by /api/me and written by the wizard.
    createOnboardingStore(database),
    // The same store every run reads through `loadInstructionsForActor`, so the screen a person edits
    // and the prompt their coworker is built from can never be two different pieces of text.
    userInstructionsStore,
    // The same database every other store here is built from, so a channel's staged and sent files
    // live behind the same connection as the messages that reference them.
    database,
    // Native host-folder sessions are session-only: grants disappear with this server process and the
    // desktop worker must authenticate with a fresh token for this run.
    hostAccessBroker,
    process.env.XIONGBAO_DESKTOP_HOST_TOKEN,
    async (input) => {
      const proactiveRefusal = await guardProactiveCallback(
        input,
        checkInScope,
      );
      if (proactiveRefusal) return proactiveRefusal;
      const coordinated = await coordination.call(input);
      if (coordinated) return coordinated;
      const followUp = wakeUpTools({
        store: wakeUpStore,
        ownerUserId: input.actorId,
        agentId: input.botId,
        ...(input.initiator ? { initiator: input.initiator } : {}),
      }).find((candidate) => candidate.name === input.name);
      if (followUp) {
        const text = await followUp.execute(input.args);
        return { text, isError: text.startsWith(REFUSAL_MARKER) };
      }
      const { name, args, botId, actorId, initiator, run } = input;
      const memory = offeredMemoryTools(config.edition, {
        store: personalMemoryStore,
        ingestion: memoryIngestion,
        ownerUserId: actorId,
        agentId: botId,
      }).find((candidate) => candidate.name === name);
      /*
       * A run asked in a chat app's group, or run in a group thread's own conversation, is not offered
       * memory; a remote Bot calling it anyway is refused. The thread is the one this deployment signed.
       */
      const groupRefusal = await memoryRefusalForCallback(
        name,
        initiator,
        memory !== undefined,
        run.threadId,
        isImThread,
      );
      if (groupRefusal) return { text: groupRefusal, isError: true };
      if (memory) {
        const text = await memory.execute(args);
        return { text, isError: text.startsWith(REFUSAL_MARKER) };
      }
      if (KNOWLEDGE_TOOL_NAMES.has(name)) {
        // Offered only to a Waker its owner bound a notebook to; anything else is a refusal.
        const knowledge = (
          await knowledgeTools({
            store: knowledgeStore,
            ownerUserId: actorId,
            agentId: botId,
          })
        ).find((candidate) => candidate.name === name);
        const text = knowledge
          ? await knowledge.execute(args)
          : `${REFUSAL_MARKER} No knowledge notebook is shared with this Waker.`;
        return { text, isError: text.startsWith(REFUSAL_MARKER) };
      }
      if (PROJECT_WIKI_TOOL_NAMES.has(name)) {
        // Offered only in the project's owner's run, when the project has a wiki; else a refusal.
        const wikiTool = (
          await projectWikiTools({
            wiki: projectWikiStore,
            database,
            ownerUserId: actorId,
            agentId: botId,
            currentProject: () => usableProjectOfBot(botId),
          })
        ).find((candidate) => candidate.name === name);
        const text = wikiTool
          ? await wikiTool.execute(args)
          : `${REFUSAL_MARKER} Your current project has no project wiki for this run now.`;
        return { text, isError: text.startsWith(REFUSAL_MARKER) };
      }
      if (!name.startsWith("host_")) return null;
      const tool = hostAccessTools({
        broker: hostAccessBroker,
        botId,
        actorId,
        auditStore: bootAuditStore,
        ...(initiator ? { initiator } : {}),
      }).find((candidate) => candidate.name === name);
      if (!tool) {
        return {
          text: `${REFUSAL_MARKER} That host tool is not available for this Bot right now.`,
          isError: true,
        };
      }
      const text = await tool.execute(args);
      return { text, isError: text.startsWith(REFUSAL_MARKER) };
    },
    // The app directory, behind the same client the plugin store and the transport already share.
    // Absent without a key, which leaves the routes reporting no broker rather than listing apps
    // nobody could connect.
    composioBroker
      ? {
          broker: composioBroker,
          ...(composio ? { guides: composio.guides } : {}),
          accountModes,
          ...(arcade
            ? { provider: "arcade" as const, arcade: arcade.broker }
            : {}),
          sharedUse: { store: sharedUseStore, audience: sharedAudience },
        }
      : undefined,
    process.env.XIONGBAO_MODEL_OAUTH_FILE?.trim()
      ? createProviderOAuthProxy(process.env.XIONGBAO_MODEL_OAUTH_FILE.trim())
      : undefined,
    createUserPreferencesStore(database),
    {
      store: createVoiceSessionStore(database, channelStore),
      summarize: createVoiceSummarizer({
        model: runtimeModel,
        resolveApiKey: resolveRuntimeModelApiKey,
      }),
      channels: channelStore,
    },
    {
      approvals: approvalService,
      // Whom the company's directory sent and nothing here recognises. The one `createAuth` asks reads
      // the same rows.
      ...(betterAuth && scimStatus(process.env).configured
        ? {
            directoryClaims: createDirectoryClaims(
              database,
              scimStatus(process.env).connectionId,
              undefined,
              createUnboundCut({
                takeBackUndone: (transaction, userId) =>
                  takeBackUndone(
                    transaction,
                    userId,
                    taskProjector,
                    tellEndedWait,
                  ),
                abortRun: accountWork.abortRun,
                stopRunning: async (userId) => {
                  await stopAccountWork(userId);
                  // What it still set up before it stopped.
                  await pauseWork(userId);
                },
              }),
            ),
          }
        : {}),
      // M3: `shared: { modes, use }` (shared use and shared accounts) is not passed.
      ...(signInService ? { passwords: signInService } : {}),
      // A Bot's browser, worked by the person holding its wheel: its bar, wherever Bots have computers.
      ...(computerGateway
        ? { botBrowser: { singleUser: config.singleUser } }
        : {}),
      agentModel: agentModel.proxy,
      // Drafts written from an admin's description.
      boundaryWriter: writeBoundaries,
      approvalRules: {
        vocabulary: () => adminRead(() => loadRuleVocabulary(database)),
      },
      // Questions about the audit trail in plain English.
      auditQuestions: {
        complete: askTheAuditTrail,
        vocabulary: () =>
          adminRead(() =>
            readAuditVocabulary(database, () => policyStore.get()),
          ),
      },
      /*
       * "What would happen if…": the stores the live path decides from, the same
       * boundary, controls snapshot, grants and gate. Read across people as an administrator reads
       * the trail (`adminRead`), since the question may be about anybody's Bot.
       */
      whatIf: {
        complete: readWhatIfQuestions,
        vocabulary: () => adminRead(() => readWhatIfVocabulary(database)),
        readers: {
          policy: () => policyStore.get(),
          enterprise: () => {
            const controls = enterpriseControls();
            return controls ? { snapshot: controls.snapshot() } : null;
          },
          grant: (ref, botId) =>
            adminRead(() => pluginStore.decide("mcp", ref, botId)),
          ...(approvalService.store.policy
            ? {
                approvals: {
                  policy: approvalService.store.policy,
                  rules: (owner: string) =>
                    adminRead(() => approvalService.store.rules(owner)),
                },
              }
            : {}),
        },
        event: (id) => adminRead(() => readAuditEvent(database, id)),
      },
      delivery: {
        authenticated: {
          store: deliveryStore,
          router: deliveryRouter,
          scopeFor: deliveryScopeFor,
          listConversations: async (owner, cursor) =>
            channelStore.list(await actorFor(owner), { cursor, limit: 100 }),
          history: (scope) =>
            routineIntelligence.getThreadMessages({
              threadId: scope.threadId,
              userId: scope.ownerUserId,
            }),
          slack: deliveryProviders.slack,
          twilio: deliveryProviders.sms,
          pushProjectId: deliveryProviders.pushProjectId,
          ...(wechatBind ? { wechat: wechatBind } : {}),
          feishu: feishuOn,
          dingtalk: dingtalkOn,
          wecom: wecomOn,
        },
        feishu: {
          authenticated: {
            enabled: feishuOn,
            store: feishuStore,
            credentials: credentialStore,
            encryptionKey: config.keyEncryptionKey,
            client: feishuClient,
            deliveries: deliveryStore,
            onConnectionChanged: (mode) => {
              if (!feishuWsRunner) return;
              if (mode === "ws") feishuWsRunner.reconnectNow();
              else void feishuWsRunner.stop();
            },
          },
          webhooks: {
            enabled: feishuOn,
            store: feishuStore,
            resolveSecret: async () => {
              const conn = await feishuStore.getConnection("feishu");
              if (!conn) return null;
              return feishuStore.readConnectionSecret(
                conn,
                credentialStore,
                config.keyEncryptionKey,
              );
            },
            // 验签解密后立即回 200，对话登记后台跑（见 delivery/inbound-tasks.ts）。
            onMessage: backgroundMessageHandler({
              tasks: inboundTasks,
              channel: "feishu",
              handle: async (payload, signal) =>
                feishuInbound?.handleMessageEvent(payload, signal),
              notifyFailure: async (payload) =>
                feishuInbound?.notifyMessageFailure(payload),
            }),
            onCardAction: async (payload) =>
              feishuInbound
                ? feishuInbound.handleCardAction(payload)
                : { toast: { type: "error", content: "飞书通道未启用。" } },
          },
        },
        dingtalk: {
          authenticated: {
            enabled: dingtalkOn,
            store: feishuStore,
            credentials: credentialStore,
            encryptionKey: config.keyEncryptionKey,
            client: dingtalkClient,
            deliveries: deliveryStore,
            onConnectionChanged: (mode) => {
              if (!dingtalkWsRunner) return;
              if (mode === "ws") dingtalkWsRunner.reconnectNow();
              else void dingtalkWsRunner.stop();
            },
          },
        },
        wecom: {
          authenticated: {
            enabled: wecomOn,
            store: feishuStore,
            credentials: credentialStore,
            encryptionKey: config.keyEncryptionKey,
            client: wecomClient,
            deliveries: deliveryStore,
          },
          webhooks: {
            enabled: wecomOn,
            store: feishuStore,
            resolveSecret: async () => {
              const conn = await feishuStore.getConnection("wecom");
              if (!conn) return null;
              return resolveWeComCreds(conn);
            },
            // 卡片事件同步；文本等消息验签解密后立即回 success，对话登记后台跑。
            onXmlEvent: createWeComXmlEventHandler({
              tasks: inboundTasks,
              inbound: {
                handleXmlEvent: async (fields, signal) =>
                  wecomInbound?.handleXmlEvent(fields, signal),
                notifyMessageFailure: async (fields) =>
                  wecomInbound?.notifyMessageFailure(fields),
              },
            }),
          },
        },
        webhooks: {
          store: deliveryStore,
          router: deliveryRouter,
          approvals: approvalService,
          scopeFor: deliveryScopeFor,
          slack: deliveryProviders.slack,
          twilio: deliveryProviders.sms,
          identity: slackCodeRedeemer(identityStore, bootAuditStore),
        },
      },
      memory: { store: personalMemoryStore, ingestion: memoryIngestion },
      proactive: { store: proactiveStore, engine: proactiveEngine },
      ...(computerGateway && artifactAccessDeps && contentAccess
        ? {
            artifactAccess: artifactAccessDeps,
            contentOpen: {
              content: config.content,
              key: config.keyEncryptionKey,
              access: contentAccess,
            },
          }
        : {}),
      localLearning: { database, engine: localLearningEngine },
      // The started work, at `/api/bot-tasks` (`/api/tasks` is the board, mounted below).
      tasks: { store: taskStore, runner: taskRunner },
      responsibilities: {
        store: responsibilityStore,
        engine: responsibilityEngine,
        bindings: responsibilityBindings,
        triggers: responsibilityTriggers,
      },
      groups: groupConversations,
      staffing: {
        store: staffingProposalStore,
        executor: createStaffingExecutor({
          database,
          proposals: staffingProposalStore,
          profiles: agentProfileStore,
          quota,
          plugins: pluginStore,
          composioConfigured: Boolean(composioBroker),
          ...(composioBroker
            ? { directory: () => composioBroker.listApps() }
            : {}),
          routines: routineStore,
          channels: channelStore,
          groups: groupConversations,
          portraits: createPortraitStore(database),
          auditStore: bootAuditStore,
          // Owner approvals of a Shared app are withdrawn with the owner's grants, as in `DELETE /give`.
          shared: { store: sharedUseStore, audience: sharedAudience },
        }),
        canSeeThread: createThreadVisibility(database),
        ownerName: createOwnerNameReader(database),
      },
      teamBots,
      // 召唤员工: a summoned coworker's 1:1 conversation with the person.
      summon: {
        database,
        direct: (actor, agentId) => channelStore.direct(actor, agentId),
      },
      // Whether each coworker can be given work now, by the run gate's own judgment; read-only.
      readiness: { database, modelCredential: deploymentCredential },
      // 员工此刻: the same pause row and running tasks the per-Bot reads use, for a batch at once;
      // an external employee whose computer cannot be reached anywhere is offline.
      presence: {
        read: (actor, agentIds) =>
          readAgentPresence(database, actor, agentIds, {
            deviceReachable: deviceReachableAnywhere,
          }),
      },
      // AUT3: the WakerFlow target is registered above, so the form may offer it.
      wakerflowAutomations: true,
      accessHeldSince: (personId, at) =>
        accessHeldSince(database, personId, at),
      lifecycle: {
        lifecycle: createBotLifecycleStore(
          database,
          tellGivenUp,
          endWorkUnderWay(database, acpRelay),
        ),
        reset: createBotReset({
          database,
          softDeleteChannel: (actor, channelId) =>
            channelStore.softDelete(actor, channelId),
        }),
        activity: createActivityStore(database, {
          endTurn: (tenantId, turnId) => acpRelay.cancelTurn(tenantId, turnId),
        }),
        wakeUps: wakeUpStore,
        profiles: agentProfileStore,
        tasks: taskRunner,
        auditStore: bootAuditStore,
        auditTrail: createAgentTrailReader(database),
      },
      // The model catalogue, at `/api/model-catalogue` (`/api/models` is the library, below).
      models: modelCatalogue,
      modelChoices,
      // The checklist onboarding ends on. Facts and verdicts about this configuration, never values.
      setup: createSetupSources({
        productName: tenantPackage.productName,
        config,
        environment: process.env,
        model: {
          provider: runtimeModel.provider,
          keyId: tenantPackage.model.credentialSecretRef,
          defaultModel: runtimeModel.defaultModel,
          plan: Boolean(runtimeModel.plan),
          check: checkModelAvailability,
        },
        credentials: credentialStore,
        modelCheckAtBoot,
        computer: Boolean(config.computer),
        computerCheck: createComputerCheck({
          provider: computerProvider,
          controls: enterpriseControls,
          ...(config.computer?.token ? { token: config.computer.token } : {}),
          ...(config.webBotAuth ? { webBotAuth: config.webBotAuth } : {}),
        }),
        apps: {
          configured: Boolean(composio || arcade),
          provider:
            brokerWiring.provider ?? config.brokerProvider ?? "composio",
        },
        chat: Boolean(deliveryProviders.slack),
        ...(signsPeopleIn ? { legal: legal.problems } : {}),
      }),
    },
    // "Is this conversation still here", answered from this deployment's own `threads` table.
    createLocalThreadReader(database),
    // The plan ceilings, so a coworker created over them is refused by the write path (ticket 022).
    quota,
    // The self-host bar: the operator's switch.
    createSelfHostBanner({ enabled: config.selfHostBanner }),
    identityStore,
    identityGithubCallback,
    profileStore,
    {
      legal: legal.published,
      ...(legalConsent ? { consent: legalConsent } : {}),
      // An external authority owns who exists where it signs people in; the two below are ours otherwise.
      ...(betterAuth
        ? {
            invitations: createInvitationStore(database),
            ...(accountClient
              ? {
                  invitee: createInviteeLookup({
                    database,
                    client: accountClient,
                  }),
                }
              : {}),
            closure: createClosureStore(database, peopleStore, verifyPassword, {
              allowedEmailDomains: config.auth?.allowedEmailDomains ?? [],
              providers: [
                ...configuredAuthProviders(config.auth),
                ...(config.xiongbaoAccount ? [ACCOUNT_METHOD] : []),
              ],
              initialAdminEmails: config.auth?.initialAdminEmails ?? [],
              accountOnly: config.xiongbaoAccount?.only === true,
              ssoRequired: async () =>
                (await createEnterpriseStore(database).settings()).ssoRequired,
            }),
          }
        : {}),
    },
  );

  /*
   * The operator screen (ticket 006): who this deployment serves and the two
   * levers over a tenant. Guarded by `admin` inside; reads run under the
   * `platform` session scope the store sets, never under a person's.
   */
  app.route(
    "/api/platform",
    createPlatformRoutes(
      database,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      signInAuditStore,
      // Spec J5's cross-tenant reads, through the admin capability like `/api/admin/audit-events`.
      {
        adminScope: createAdminScope({ roleRepository }),
        auditReader: createAuditReader(database),
      },
    ),
  );

  /*
   * `POST /api/channels/:channelId/dispatch` (spec B2): mounted beside the channel routes, behind the
   * same session guard, so the offer and the card are written in the caller's own tenant.
   */
  app.route(
    "/api/channels",
    createChannelDispatchRoutes(
      channelDispatch,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
    ),
  );

  /*
   * `GET|POST /api/channels/:channelId/next-steps`: what to say next, written once when a turn ends and
   * only read afterwards. A group's turn is read from the group's own rows, a 1:1 one from its thread.
   */
  const nextSteps = createNextStepService({
    channel: (actor, channelId) => channelStore.get(actor, channelId),
    turn: async (channel) => {
      if (channel.agentIds.length > 1)
        return lastTurnOfGroup(await groupStore.list(channel.id));
      await localThreadRunner.hydrate(channel.threadId);
      return lastTurnOfMessages(
        localThreadRunner.getThreadMessages(channel.threadId),
      );
    },
    // A plan deployment is never asked (`createNextStepAsk`): it gets the fixed lines.
    ask: createNextStepAsk({
      provider: runtimeModel.provider,
      model: runtimeModel.defaultModel,
      ...(runtimeModel.plan ? { plan: runtimeModel.plan } : {}),
      resolveApiKey: resolveRuntimeModelApiKey,
    }),
  });
  app.route(
    "/api/channels",
    createNextStepRoutes(
      nextSteps,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
    ),
  );

  /*
   * `POST /api/channels/:channelId/taken`: whether messages a page never heard back about got here. Asked
   * before the page offers to send one again, so nothing is done twice.
   */
  app.route(
    "/api/channels",
    createTakenRoutes(
      createTakenCheck({
        database,
        channel: (actor, channelId) => channelStore.get(actor, channelId),
        took: (threadId, ids, since) =>
          localThreadRunner.tookMessages(threadId, ids, since),
      }),
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
    ),
  );

  /*
   * The conversation sidebar (环境 · 目标 · 上下文 · 输出内容): `GET /api/threads/:threadId/sidebar` and
   * `GET /api/channels/:channelId/sidebar`, read in the caller's own frame; a coworker's usage is read
   * where its calls were metered (`meteringTenantFor`), once the caller is known to see the conversation.
   * Beside them, `POST .../compact` (压缩会话) for the caller's own thread with one coworker.
   */
  const sidebarRoutes = createSidebarRoutes(
    createConversationSidebar({
      database,
      runtime: config.tenantRuntime,
      deploymentModelLabel: runtimeModel.label ?? runtimeModel.defaultModel,
      employeeModelLabel: async (agentId) => {
        const model = await modelPicks.employeeModel(agentId);
        return model
          ? ((await modelCatalogue.choose({ model })).label ?? model)
          : null;
      },
      contextWindowFor: (provider, modelName, baseUrl) =>
        modelCatalogue.contextWindowFor(provider, modelName, baseUrl),
      meteringTenants: (agentIds) => meteringTenantsFor(database, agentIds),
      // 「上次检查」里的时间按查看者作息里的时区读。
      timeZone: async (tenantId) =>
        (await readWorkHours(database, tenantId)).timeZone,
      // 「压缩会话」的预估数字数，读的和压缩同一个线程存储。
      loadMessages: async (threadId) => {
        await localThreadRunner.hydrate(threadId);
        return localThreadRunner.getThreadMessages(threadId);
      },
      // Read only: which of its owner's machines each Bot uses, without making a pick (`peek`). In
      // cloud mode that is the one its desktop and local apps are on, and nothing is said without a
      // computer gateway: no coworker holds a computer tool then, the owner's machine included.
      ...(computerGateway
        ? {
            machinesOf: async (
              agentIds: readonly string[],
              threadId?: string,
            ) => {
              const owners = await ownerTenantsOfBots(database, [...agentIds]);
              const machinesByOwner = new Map<
                string,
                Awaited<ReturnType<typeof deviceStore.list>>
              >();
              for (const owner of new Set(owners.values()))
                if (owner)
                  machinesByOwner.set(owner, await deviceStore.list(owner));
              const result = new Map<
                string,
                { tenantId: string; deviceId: string }
              >();
              for (const agentId of agentIds) {
                const owner = owners.get(agentId);
                if (!owner) continue;
                const machines = machinesByOwner.get(owner) ?? [];
                const used = machines.find((each) => each.inUse);
                const target =
                  computerMachine === "device"
                    ? deviceSelector.peek(
                        agentId,
                        owner,
                        machines,
                        threadId &&
                          (await deviceStore.usedInThread(owner, threadId)),
                      )
                    : used && { tenantId: owner, deviceId: used.deviceId };
                if (target) result.set(agentId, target);
              }
              return result;
            },
            ...(computerMachine === "device"
              ? {
                  unpairedOf: async (agentIds: readonly string[]) => {
                    const owners = await ownerTenantsOfBots(database, [
                      ...agentIds,
                    ]);
                    const emptyOwners = new Set<string>();
                    for (const owner of new Set(owners.values())) {
                      if (!owner) continue;
                      const machines = await deviceStore.list(owner);
                      if (machines.length === 0) emptyOwners.add(owner);
                    }
                    return new Set(
                      agentIds.filter((agentId) => {
                        const owner = owners.get(agentId);
                        return Boolean(owner && emptyOwners.has(owner));
                      }),
                    );
                  },
                }
              : {}),
          }
        : {}),
    }),
    config.singleUser
      ? createDevRequireUser(config.singleUserAccess)
      : createRequireUser(auth as AuthService, roleRepository),
    // 手动压缩：查看者在对话里和这位员工的那条线程，记在查看者名下。
    (viewer, target) =>
      compactThread(
        { tenantId: viewer.id, ...target, auto: false },
        compactionDeps,
      ),
  );
  app.route("/api/threads", sidebarRoutes.threads);
  app.route(
    "/api/threads",
    createLastTurnRoutes(
      database,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      latestRunOf,
      async (tenantId, stopped) => {
        await giveUpStopped(tenantId, stopped);
      },
    ),
  );
  app.route("/api/channels", sidebarRoutes.channels);

  /*
   * The task board (ticket 007): the projector is the only writer, these
   * routes are the read side, and both run under the caller's tenant scope.
   */
  app.route(
    "/api/tasks",
    createTaskRoutes(
      database,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      taskProjector,
      {
        // A followed card's conversation: 退回 and 取消 (see `cardTurns` above).
        turns: cardTurns,
        // 再催 and 换人接手: the server's own rounds on a card, as the checker's nudges run.
        rounds: nudgeRuns,
        // A due time typed without a zone, and the times said back, on the person's own clock.
        timeZone: async (tenantId) =>
          (await readWorkHours(database, tenantId)).timeZone,
        acceptTaskDisabled: async (tenantId, agentId) =>
          (await approvalService.disabledTools(tenantId, agentId))(
            ACCEPT_TASK_REF,
          ),
        // 本人验收通过一张卡：回头看这件活是怎么做成的，值得就存成技能（learning/retrospect.ts）。
        onReviewed: (tenantId, taskId) => {
          void runAsTenant(tenantId, async () => {
            const turn = await cardRetroTurn(database, taskId);
            if (turn) await retrospectTurn(turn);
          }).catch(() => undefined);
        },
      },
    ),
  );

  /*
   * 看板上派给岗位的卡（期 3·3.3）：放一张、看一遍、撤一张没人领的；放进来就踢一下同岗位开了心跳的员工。
   */
  app.route(
    "/api/board-cards",
    createBoardCardRoutes({
      cards: boardCardStore,
      requireUser: config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      kick: (ownerUserId, card) =>
        cardAutonomy?.kick(ownerUserId, card) ?? Promise.resolve(0),
    }),
  );

  /*
   * The tenant model library (ticket 011): provider templates plus one's own
   * keys, encrypted in the same vault as everything else.
   */
  app.route(
    "/api/models",
    createModelRoutes(
      database,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      credentialStore,
      config.keyEncryptionKey,
      quota,
      {
        outbound: modelOutbound,
        contextWindowFor: (provider, modelName, baseUrl) =>
          modelCatalogue.contextWindowFor(provider, modelName, baseUrl),
        ...(config.singleUser
          ? {}
          : {
              allows: (name: string) => {
                const list =
                  enterpriseControls()?.snapshot()?.settings.modelAllowlist;
                return !list?.enabled || list.models.includes(name);
              },
            }),
      },
    ),
  );

  /*
   * The tenant's persona templates (ticket 014): named characters a coworker can
   * be given, copied onto the coworker rather than referenced, so retiring a
   * template never reaches into a conversation that is already running.
   */
  /*
   * The tenant's machines (ticket 016): the owner's screen mints a pairing code,
   * the runner spends it, and presence is the last moment either of them heard
   * from the device.
   *
   * `/api/runner` sits outside the session guard on purpose — a machine being set
   * up has no session, and the code on the person's screen is the credential. Its
   * writes are scoped to the tenant that minted the code, never to a tenant named
   * by the caller.
   */
  /*
   * What this tenant's plan allows and what they have used (ticket 022), plus the manual tier switch:
   * This product takes no payment, so the only honest upgrade control is the row that moves.
   */
  app.route(
    "/api/quota",
    createQuotaRoutes(
      database,
      quota,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      tokenBudget,
    ),
  );

  app.route(
    "/api/devices",
    createDeviceRoutes(
      deviceStore,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      deviceQueue,
      (target) => {
        void deviceChannel.flush(target).catch(() => undefined);
      },
      // 从我的电脑招: a read asked of the connected machine now, never queued (spec §2).
      {
        isReachable: (target) => deviceChannel.isReachable(target),
        discover: (target) =>
          deviceChannel.dispatch(
            target,
            "agents.discover",
            {},
            30_000,
            undefined,
            undefined,
            { durable: false },
          ),
      },
      bootAuditStore,
      // 设备模式里每件任务各选各的电脑，没有「员工现在用的那一台」。
      computerMachine !== "device",
      latestRunOf,
    ),
  );
  app.route("/api/runner", createRunnerRoutes(deviceStore, quota));

  // Hiring an external employee from the person's own computer (spec §1), and changing how it runs.
  app.route(
    "/api/agents/external",
    createExternalAgentRoutes({
      database,
      profiles: agentProfileStore,
      devices: deviceStore,
      requireUser: config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      quota,
      auditStore: bootAuditStore,
      // The hirer's stop of a queued or running turn (spec §44, §131).
      turns: acpTurnStore,
      cancelTurn: (tenantId, turnId) => acpRelay.cancelTurn(tenantId, turnId),
    }),
  );

  // Story RES2: the signed-in person's projects on their own machines, in their own frame.
  app.route(
    "/api/projects",
    createProjectRoutes(
      projectStore,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      {
        isReachable: (target) => deviceChannel.isReachable(target),
        dispatch: (target, action, payload, timeoutMs) =>
          deviceChannel.dispatch(target, action, payload, timeoutMs),
      },
      {
        // The same person adding a repository again gets its wiki book back.
        onCreated: async (personId, project) => {
          await projectWikiStore.reattach(personId, project);
        },
        // A sync of a project with a wiki book queues one update of the pages it touched, and runs it.
        onSynced: async (personId, project, change) => {
          const queued = await queueUpdateOnSync(
            projectWikiStore,
            projectWikiJobStore,
          )(personId, project, change);
          if (queued) projectWikiRunner?.kick(personId, queued.id);
        },
      },
    ),
  );

  // A project's wiki (项目说明书): its progress, who may write it, and starting it. Device mode only.
  if (projectWikiRunner)
    app.route(
      "/api/project-wiki",
      createProjectWikiRoutes({
        runner: projectWikiRunner,
        projects: projectStore,
        writers: (personId, project) => writersFor(database, personId, project),
        requireUser: config.singleUser
          ? createDevRequireUser(config.singleUserAccess)
          : createRequireUser(auth as AuthService, roleRepository),
      }),
    );

  // 开工 / 收工清点 as it stands now (spec §10), for the workbench and the phone's briefing page.
  app.route(
    "/api/me/briefing",
    createBriefingRoutes(
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      briefings,
    ),
  );

  // Story F1: the information sources of the signed-in person's own 分身, in their own frame.
  app.route(
    "/api/me/avatar/sources",
    createAvatarSourceRoutes(
      avatarSourceStore,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
    ),
  );

  app.route(
    "/api/agents",
    createAutonomousRoutes(
      createAutonomousStore(database),
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
    ),
  );

  /*
   * 期七界面：员工设置里的「难任务模型」。能选的是对话里模型选择器那份目录（管理员的白名单已算在里面）；
   * 只有能编辑这位员工的人能改。和上面的自主性路由同在 `/api/agents` 下，路径多一段，不会被员工的 `GET /:agentId` 接走。
   */
  app.route(
    "/api/agents",
    createHardModelRoutes({
      store: createHardModelStore(database),
      profiles: agentProfileStore,
      allowed: async () =>
        (await modelCatalogue.read()).models.map((model) => model.id),
      usable: async (agentId, value) =>
        (await modelPicks.binding(value, "employee", agentId)) !== null,
      requireUser: config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      auditStore: bootAuditStore,
    }),
  );

  /*
   * 期 1·1.5：员工设置里的「轻量模型」，巡检和跟进这类轻量轮用。路由和难任务模型一样，只是多一个键。
   */
  app.route(
    "/api/agents",
    createLightModelRoutes({
      store: createLightModelStore(database),
      profiles: agentProfileStore,
      allowed: async () =>
        (await modelCatalogue.read()).models.map((model) => model.id),
      requireUser: config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      auditStore: bootAuditStore,
    }),
  );

  /*
   * 期 3·3.1：员工设置里的「心跳」（开关、间隔、清单）。路由和轻量模型一样，存在员工配置里，没有就是没开。
   */
  app.route(
    "/api/agents",
    createHeartbeatRoutes({
      store: heartbeatStore,
      profiles: agentProfileStore,
      requireUser: config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      auditStore: bootAuditStore,
    }),
  );

  /*
   * AUT2: an automation's public event entry. No session: the trigger's secret (Bearer, or a Standard
   * Webhooks signature) is the credential, and the tenant is the one the trigger row names. Mounted
   * before `/api/automations` so the signed-in routes never see a hook delivery.
   */
  app.route(
    "/api/automations/hooks",
    createAutomationHookRoutes({
      ...automationIngress,
      directory: createAutomationHookDirectory(database),
    }),
  );

  // 熊宝账号登录：没有会话，凭 AIGC 给的一次性票据进来。
  const publicAppUrl =
    config.appUrl ?? config.publicUrl ?? "http://localhost:3010";
  if (
    config.xiongbaoAccount &&
    accountClient &&
    betterAuth &&
    accountService &&
    accountSessions
  ) {
    // 原来用邮箱注册的人，在设置里把熊宝账号绑到自己现有的账户上。
    const proof = createLinkProof(betterAuth);
    const linking = createAccountLinking({
      database,
      client: accountClient,
      passwordMatches: proof.passwordMatches,
      ssoRequired: ssoOnly,
      plansFollowMembership: config.xiongbaoAccount.plans !== undefined,
      pauseWork,
    });
    app.route(
      ACCOUNT_ROUTE,
      createAccountRoutes({
        service: accountService,
        openSession: accountSessions.openSession,
        loginUrl: config.xiongbaoAccount.loginUrl,
        appUrl: publicAppUrl,
        linking: createLinkArrival({
          linking,
          sessionOf: proof.sessionOf,
          appUrl: publicAppUrl,
        }),
      }),
    );
    app.route(
      `${ACCOUNT_ROUTE}/link`,
      createLinkRoutes({
        linking,
        requireUser: createRequireUser(auth as AuthService, roleRepository),
        sessionOf: proof.sessionOf,
        appUrl: publicAppUrl,
      }),
    );
  }
  // 熊宝手机服务端的 MCP 入口：没有会话，凭部署的服务密钥，替请求头里写明的熊宝账号来。
  if (config.phoneTasks && accountService && phoneTaskStore && phoneTaskRunner)
    app.route(
      PHONE_MCP_ROUTE,
      createPhoneMcpRoutes({
        key: config.phoneTasks.key,
        enabled: config.phoneTasks.enabled,
        accounts: accountService,
        canLink: async () =>
          !config.xiongbaoAccount?.only && !(await asPlatform(ssoOnly)),
        store: phoneTaskStore,
        runner: phoneTaskRunner,
        ...(legalConsent
          ? {
              legal: {
                ...legalConsent,
                termsUrl: new URL("/legal/terms", publicAppUrl).toString(),
                privacyUrl: new URL("/legal/privacy", publicAppUrl).toString(),
              },
            }
          : {}),
      }),
    );
  // 熊宝账号断开时停下的任务，本人用原来的登录看过再恢复。
  if (config.xiongbaoAccount)
    app.route(
      PAUSED_WORK_ROUTE,
      createPausedWorkRoutes({
        work: createPausedWork({
          database,
          routines: routineStore,
          automations: automationStore,
          goals: responsibilityStore,
          checkIns: proactiveStore,
          heartbeats: heartbeatStore,
          cards: boardCardStore,
          pause: pauseWork,
        }),
        requireUser: config.singleUser
          ? createDevRequireUser(config.singleUserAccess)
          : createRequireUser(auth as AuthService, roleRepository),
      }),
    );
  // AIGC 在账号注销、停用或重新启用后来说一声：没有会话，凭两边共用的服务密钥。
  if (config.xiongbaoAccount && accountService)
    app.route(
      ACCOUNT_NOTICE_ROUTE,
      createAccountNoticeRoutes({
        key: config.xiongbaoAccount.serviceKey,
        service: accountService,
      }),
    );

  // A person's automations (D06): per-route session guard, tenant from the session frame only.
  app.route(
    "/api/automations",
    createAutomationRoutes(
      automationStore,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      automationIngress,
    ),
  );

  const wakerGroupStore = createWakerGroupStore(database);
  app.route(
    "/api/waker-groups",
    createWakerGroupRoutes(
      wakerGroupStore,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      // A crew and its chat are one thing (group-unify 6.2-6.3). The undecorated groups service, so
      // opening a crew's chat does not make it a second crew; the rename-decorated channel store.
      createWakerGroupActions({
        database,
        store: wakerGroupStore,
        link: wakerGroupLink,
        groups: baseGroupConversations,
        channels: channelStore,
        actorFor,
        // The groups service's own `canUseBot`.
        canUse: canUseGroupBot,
        // A chat an unfinished upgrade conversion holds is finished with the original crew (5.4).
        conversions: createConversionClaims({
          database,
          link: wakerGroupLink,
          groupStore: baseGroupConversations.store,
        }),
        // Dissolving hides the chat: the same `channel.deleted` row as DELETE /api/channels/:id.
        auditStore: bootAuditStore,
      }),
    ),
  );

  // 员工生成的图片和视频（迁移 0230）：只给生成时那一轮的人看，行级安全按本人的帧。
  app.route(
    "/api/media",
    createMediaRoutes(
      mediaStore,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
    ),
  );

  // 头像: the faces people chose for coworkers and groups (migration 0144).
  app.route(
    "/api/portraits",
    createPortraitRoutes(
      createPortraitStore(database),
      coworkerFaceAccess(agentProfileStore),
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
    ),
  );

  app.route(
    "/api/translations",
    createTranslationRoutes(
      textTranslationStore,
      pluginStore,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
      translateToChinese,
    ),
  );

  // The crew's pipelines (ticket 021): the templates a workspace can run, and the runs it pressed.
  app.route(
    "/api/group-pipelines",
    createPipelineRoutes(
      pipelineStore,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
    ),
  );

  // WakerFlow (spec D10): plans, their planning requests and their runs, next to the pipelines they compile to.
  app.route(
    "/api/wakerflows",
    createWakerFlowRoutes({
      store: wakerFlowStore,
      requireUser: config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
    }),
  );
  // WF9: a shared Flow's preview and import, in the signed-in importer's own frame.
  app.route(
    "/api/wakerflow-shares",
    createWakerFlowShareRoutes({
      store: wakerFlowStore,
      requireUser: config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
    }),
  );

  app.route(
    "/api/personas",
    createPersonaRoutes(
      createPersonaTemplateStore(database),
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
    ),
  );

  // Role templates (story ROLE1): the person's own, and the package's seed cards as read-only ones.
  const officialRoleTemplates = officialTemplatesFrom(tenantPackage.agents);
  app.route(
    "/api/role-templates",
    createRoleTemplateRoutes(
      createRoleTemplateStore({
        database,
        profiles: agentProfileStore,
        official: () => officialRoleTemplates,
        // Smart generation: the person's own model library only (D7), like WakerFlow planning.
        models: createFlowModelResolver({
          database,
          encryptionKey: config.keyEncryptionKey,
          allowPlatformModel: false,
          outbound: modelOutbound,
        }),
        generator: createRoleGenerator(),
        quota,
      }),
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
    ),
  );

  // A person's knowledge base (D08, story RES1): notebooks, text sources and read-only Waker bindings.
  app.route(
    "/api/knowledge",
    createKnowledgeRoutes(
      knowledgeStore,
      config.singleUser
        ? createDevRequireUser(config.singleUserAccess)
        : createRequireUser(auth as AuthService, roleRepository),
    ),
  );

  /*
   * The front door (http-server.ts): one Bun server for the app, the live screen and terminal
   * proxies, the channel sockets, and the tenant's own machines' runner and screen sockets.
   */
  startup.acquireSync(
    () =>
      startHttpServer({
        port,
        config,
        ...(contentServer ? { content: contentServer } : {}),
        resolveRequestActor,
        agentProfileStore,
        computerGateway,
        signOuts: channelEvents,
        devices: {
          store: deviceStore,
          channel: deviceChannel,
          screens: deviceScreens,
          acp: acpRelay,
        },
        app,
      }),
    (server) => server.stop(true),
  );

  if (config.singleUser) {
    // Loud, every boot. A server that is not checking who is asking should never be a quiet default.
    console.warn(
      "No identity provider is configured, so every request is treated as " +
        `${DEV_ACTOR.email} (administrator). Configure GOOGLE_OAUTH_*, ` +
        "MICROSOFT_OAUTH_* or OKTA_OAUTH_* before anybody else can reach this.",
    );
  }

  console.info(`${englishName()} server listening on http://127.0.0.1:${port}`);
  if (contentServer) {
    console.info(
      config.content.domain !== undefined
        ? `Content origin: subdomains of ${config.content.domain}, served on the main port`
        : `Content origin listening on port ${config.content.port}`,
    );
  }
});
