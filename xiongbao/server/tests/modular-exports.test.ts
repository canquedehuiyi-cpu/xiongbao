import { describe, expect, test } from "bun:test";
import {
  chooseOpenAIApi as barrelChooseOpenAIApi,
  deepSeekDeploymentModel as barrelDeepSeekDeploymentModel,
  deploymentModel as barrelDeploymentModel,
  effortProviderOptions as barrelEffortProviderOptions,
  normalizeModelBaseUrls as barrelNormalizeModelBaseUrls,
  planChoice as barrelPlanChoice,
  runtimeModelForEnvironment as barrelRuntimeModelForEnvironment,
} from "../src/copilot";
import {
  chooseOpenAIApi,
  deepSeekDeploymentModel,
  deploymentModel,
  effortProviderOptions,
  normalizeModelBaseUrls,
  planChoice,
  runtimeModelForEnvironment,
} from "../src/copilot-models";
import {
  appAccessScopeNote as barrelAppAccessScopeNote,
  APP_CALL_EVENT_TYPES as barrelAppCallEventTypes,
  appCallFromAuditRow as barrelAppCallFromAuditRow,
  appCallPolicyContext as barrelAppCallPolicyContext,
  atServerAddress as barrelAtServerAddress,
  BROKERED_PROBE_OUTCOMES as barrelBrokeredProbeOutcomes,
  CatalogueEntryUnknownError as barrelCatalogueEntryUnknownError,
  CustomServerRefusedError as barrelCustomServerRefusedError,
  deploymentFaultSentence as barrelDeploymentFaultSentence,
  EVICTED_CLIENT_NOTE as barrelEvictedClientNote,
  exchangeRefreshTokenOverHttp as barrelExchangeRefreshTokenOverHttp,
  GrantEndedError as barrelGrantEndedError,
  IDENTITY_ACTION as barrelIdentityAction,
  initiatorFromColumns as barrelInitiatorFromColumns,
  INVALID_CLIENT as barrelInvalidClient,
  isDeploymentFault as barrelIsDeploymentFault,
  isServerWriteRefusal as barrelIsServerWriteRefusal,
  isUuid as barrelIsUuid,
  LISTING_REVISION as barrelListingRevision,
  MEMORY_TOOLS_SERVER as barrelMemoryToolsServer,
  OAuthClientReadError as barrelOAuthClientReadError,
  ownRowId as barrelOwnRowId,
  PluginInvariantError as barrelPluginInvariantError,
  PluginRefusedError as barrelPluginRefusedError,
  PresetExistsError as barrelPresetExistsError,
  refFromToolName as barrelRefFromToolName,
  RELIST_ATTEMPTS as barrelRelistAttempts,
  serverKeyOfToolRow as barrelServerKeyOfToolRow,
  ServerNotFoundError as barrelServerNotFoundError,
  ServerWriteRefusedError as barrelServerWriteRefusedError,
  storableListing as barrelStorableListing,
  storableTools as barrelStorableTools,
  TokenRefusedError as barrelTokenRefusedError,
  toolNameFor as barrelToolNameFor,
  UNATTRIBUTED_ACTOR as barrelUnattributedActor,
  unlistedAdvertisedTools as barrelUnlistedAdvertisedTools,
} from "../src/plugins/store";
import {
  appAccessScopeNote,
  appCallFromAuditRow,
  appCallPolicyContext,
  atServerAddress,
  deploymentFaultSentence,
  exchangeRefreshTokenOverHttp,
  initiatorFromColumns,
  isDeploymentFault,
  isServerWriteRefusal,
  isUuid,
  ownRowId,
  refFromToolName,
  serverKeyOfToolRow,
  storableListing,
  storableTools,
  toolNameFor,
  unlistedAdvertisedTools,
} from "../src/plugins/store-helpers";
import {
  APP_CALL_EVENT_TYPES,
  BROKERED_PROBE_OUTCOMES,
  CatalogueEntryUnknownError,
  CustomServerRefusedError,
  EVICTED_CLIENT_NOTE,
  GrantEndedError,
  IDENTITY_ACTION,
  INVALID_CLIENT,
  LISTING_REVISION,
  MEMORY_TOOLS_SERVER,
  OAuthClientReadError,
  PluginInvariantError,
  PluginRefusedError,
  PresetExistsError,
  RELIST_ATTEMPTS,
  ServerNotFoundError,
  ServerWriteRefusedError,
  TokenRefusedError,
  UNATTRIBUTED_ACTOR,
} from "../src/plugins/store-types";

/**
 * 路线图 T-16 渐进模块化拆解回归测试：
 * 确认 `plugins/store.ts` 与 `copilot.ts` 抽离到独立领域子模块后，原有导出符号（引用同一性）
 * 与纯函数行为 100% 向后兼容，避免破坏既有调用点与测试夹具。
 */
describe("T-16 modular decomposition re-exports", () => {
  test("plugins/store.ts re-exports every extracted type/error/constant from store-types.ts identically", () => {
    const pairs: ReadonlyArray<[unknown, unknown]> = [
      [barrelAppCallEventTypes, APP_CALL_EVENT_TYPES],
      [barrelBrokeredProbeOutcomes, BROKERED_PROBE_OUTCOMES],
      [barrelCatalogueEntryUnknownError, CatalogueEntryUnknownError],
      [barrelCustomServerRefusedError, CustomServerRefusedError],
      [barrelEvictedClientNote, EVICTED_CLIENT_NOTE],
      [barrelGrantEndedError, GrantEndedError],
      [barrelIdentityAction, IDENTITY_ACTION],
      [barrelInvalidClient, INVALID_CLIENT],
      [barrelListingRevision, LISTING_REVISION],
      [barrelMemoryToolsServer, MEMORY_TOOLS_SERVER],
      [barrelOAuthClientReadError, OAuthClientReadError],
      [barrelPluginInvariantError, PluginInvariantError],
      [barrelPluginRefusedError, PluginRefusedError],
      [barrelPresetExistsError, PresetExistsError],
      [barrelRelistAttempts, RELIST_ATTEMPTS],
      [barrelServerNotFoundError, ServerNotFoundError],
      [barrelServerWriteRefusedError, ServerWriteRefusedError],
      [barrelTokenRefusedError, TokenRefusedError],
      [barrelUnattributedActor, UNATTRIBUTED_ACTOR],
    ];
    for (const [fromBarrel, fromModule] of pairs) {
      expect(Object.is(fromBarrel, fromModule)).toBe(true);
    }
  });

  test("plugins/store.ts re-exports every extracted helper from store-helpers.ts identically", () => {
    const pairs: ReadonlyArray<[unknown, unknown]> = [
      [barrelAppAccessScopeNote, appAccessScopeNote],
      [barrelAppCallFromAuditRow, appCallFromAuditRow],
      [barrelAppCallPolicyContext, appCallPolicyContext],
      [barrelAtServerAddress, atServerAddress],
      [barrelDeploymentFaultSentence, deploymentFaultSentence],
      [barrelExchangeRefreshTokenOverHttp, exchangeRefreshTokenOverHttp],
      [barrelInitiatorFromColumns, initiatorFromColumns],
      [barrelIsDeploymentFault, isDeploymentFault],
      [barrelIsServerWriteRefusal, isServerWriteRefusal],
      [barrelIsUuid, isUuid],
      [barrelOwnRowId, ownRowId],
      [barrelRefFromToolName, refFromToolName],
      [barrelServerKeyOfToolRow, serverKeyOfToolRow],
      [barrelStorableListing, storableListing],
      [barrelStorableTools, storableTools],
      [barrelToolNameFor, toolNameFor],
      [barrelUnlistedAdvertisedTools, unlistedAdvertisedTools],
    ];
    for (const [fromBarrel, fromModule] of pairs) {
      expect(Object.is(fromBarrel, fromModule)).toBe(true);
    }
  });

  test("copilot.ts re-exports every model helper from copilot-models.ts identically", () => {
    const pairs: ReadonlyArray<[unknown, unknown]> = [
      [barrelChooseOpenAIApi, chooseOpenAIApi],
      [barrelDeepSeekDeploymentModel, deepSeekDeploymentModel],
      [barrelDeploymentModel, deploymentModel],
      [barrelEffortProviderOptions, effortProviderOptions],
      [barrelNormalizeModelBaseUrls, normalizeModelBaseUrls],
      [barrelPlanChoice, planChoice],
      [barrelRuntimeModelForEnvironment, runtimeModelForEnvironment],
    ];
    for (const [fromBarrel, fromModule] of pairs) {
      expect(Object.is(fromBarrel, fromModule)).toBe(true);
    }
  });

  test("extracted helpers preserve core behavior", () => {
    const toolName = toolNameFor("github/list_issues");
    expect(toolName).toBe("mcp__github__list_issues");
    expect(refFromToolName(toolName)).toBe("github/list_issues");

    expect(
      effortProviderOptions({
        provider: "openai",
        defaultModel: "gpt-5",
        effort: "high",
      }),
    ).toEqual({ openai: { reasoningEffort: "high" } });
    expect(
      effortProviderOptions({
        provider: "anthropic",
        defaultModel: "claude-sonnet-4-5",
        effort: "medium",
      }),
    ).toEqual({ anthropic: { effort: "medium" } });
  });
});
