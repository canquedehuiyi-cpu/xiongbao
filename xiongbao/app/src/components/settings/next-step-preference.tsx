import { IconBulb } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PageRows } from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { Switch } from "@/components/ui/switch";
import {
  saveNextStepSuggestionsMutationOptions,
  useUserPreferences,
} from "@/lib/settings/message-list";

export function NextStepPreference() {
  const preferences = useUserPreferences();
  const queryClient = useQueryClient();
  const save = useMutation(
    saveNextStepSuggestionsMutationOptions(queryClient, preferences.userId),
  );
  const enabled = preferences.data?.nextStepSuggestions;

  return (
    <PageRows>
      <Item size="sm">
        <ItemMedia variant="icon">
          <IconBulb />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>输入框下一步提示</ItemTitle>
          <ItemDescription>
            员工做完一件事后，在输入框里给出下一步可以说的话。
          </ItemDescription>
        </ItemContent>
        <ItemActions>
          {enabled === undefined ? (
            preferences.isError ? null : (
              <span role="status" className="text-sm text-muted-foreground">
                正在加载…
              </span>
            )
          ) : (
            <Switch
              aria-label="输入框下一步提示"
              data-setting-key="appearance.nextSteps"
              checked={enabled}
              disabled={save.isPending}
              onCheckedChange={(checked) => save.mutate(checked)}
            />
          )}
        </ItemActions>
      </Item>
      {preferences.isError ? (
        <div className="px-3 pb-3">
          <p role="alert" className="text-sm text-destructive">
            {preferences.error.message}
          </p>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void preferences.refetch()}
          >
            重试
          </Button>
        </div>
      ) : null}
      {save.isError ? (
        <p role="alert" className="px-3 pb-3 text-sm text-destructive">
          {save.error.message}
        </p>
      ) : null}
    </PageRows>
  );
}
