import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { client } from "@/lib/client";
import {
  type ModelPricingRate,
  type ModelPricingRecord,
  quotaKeys,
  type TokenBudgetConfig,
  type TokenBudgetInput,
  type TokenBudgetResponse,
} from "./queries";

/**
 * Move to another tier by hand.
 *
 * There is no payment behind this — the decision was a complete plan system with no checkout — so the
 * honest verb is "switch", and the screen says so rather than pretending to start a purchase.
 */
export function switchPlanMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (planId: string): Promise<void> => {
      await client("/api/quota/plan", {
        method: "POST",
        body: { planId },
        fallback: "这个套餐没能选上。",
      });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: quotaKeys.all }),
  });
}

export function saveTokenBudgetMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (input: TokenBudgetInput): Promise<TokenBudgetConfig> => {
      const response = await client("/api/quota/budget", {
        method: "PUT",
        body: input,
        fallback: "保存 Token 预算失败。",
      });
      const data = (await response.json()) as { budget: TokenBudgetConfig };
      return data.budget;
    },
    onSuccess: (saved) => {
      queryClient.setQueryData<TokenBudgetResponse>(
        quotaKeys.budget(),
        (previous) => (previous ? { ...previous, budget: saved } : previous),
      );
      return queryClient.invalidateQueries({ queryKey: quotaKeys.budget() });
    },
  });
}

export function saveModelPricingMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (
      input: ModelPricingRate,
    ): Promise<ModelPricingRecord> => {
      const response = await client("/api/quota/pricing", {
        method: "PUT",
        body: input,
        fallback: "保存模型参考单价失败。",
      });
      const data = (await response.json()) as { pricing: ModelPricingRecord };
      return data.pricing;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: quotaKeys.all }),
  });
}

export function deleteModelPricingMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (target: {
      provider: string;
      modelName: string;
    }): Promise<void> => {
      const params = new URLSearchParams({
        provider: target.provider,
        modelName: target.modelName,
      });
      await client(`/api/quota/pricing?${params.toString()}`, {
        method: "DELETE",
        fallback: "删除模型参考单价失败。",
      });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: quotaKeys.all }),
  });
}
