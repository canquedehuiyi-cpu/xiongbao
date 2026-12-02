import { IconBulb } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PageRows } from "@/components/layout/page-shell";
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
  saveUserPreferencesMutationOptions,
  useUserPreferences,
} from "@/lib/settings/message-list";

export function NextStepPreference() {
  const preferences = useUserPreferences();
  const queryClient = useQueryClient();
  const save = useMutation(
    saveUserPreferencesMutationOptions(queryClient, preferences.userId),
  );
  const enabled =
    (save.isPending ? save.variables?.nextStepSuggestions : undefined) ??
    preferences.data?.nextStepSuggestions;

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
          <Switch
            aria-label="输入框下一步提示"
            data-setting-key="appearance.nextSteps"
            checked={enabled ?? false}
            disabled={!preferences.data || save.isPending}
            onCheckedChange={(checked) =>
              save.mutate({ nextStepSuggestions: checked })
            }
          />
        </ItemActions>
      </Item>
      {save.isError ? (
        <p role="alert" className="px-3 pb-3 text-sm text-destructive">
          {save.error.message}
        </p>
      ) : null}
    </PageRows>
  );
}
