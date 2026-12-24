import { SelectGroup, SelectItem, SelectLabel } from "@/components/ui/select";
import type { ModelGroup } from "@/lib/models/choices";

/** 选模型的下拉里分组的那些项：「模型」和「难任务模型」画同一份。 */
export function ModelGroupItems({ groups }: { groups: ModelGroup[] }) {
  return groups.map((group) => (
    <SelectGroup key={group.label}>
      <SelectLabel>{group.label}</SelectLabel>
      {group.items.map((item) => (
        <SelectItem
          disabled={item.disabled}
          key={item.value}
          value={item.value}
        >
          {item.name}
        </SelectItem>
      ))}
    </SelectGroup>
  ));
}
