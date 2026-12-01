import { PageSection } from "@/components/layout/page-shell";
import {
  type SectionAudience,
  shows,
  useSettingsAudience,
} from "@/lib/settings/audience";

/** 团队管理员的节在描述前固定加的一句：说明谁看得到、改动影响谁。 */
export const TEAM_ADMIN_NOTE = "只有管理员看得到。改动对所有成员生效。";

const EVERYONE: SectionAudience = { who: "everyone", edition: "both" };

/**
 * 设置话题页上的一节。受众不满足时返回 null；受众受限的节在用户与版本都读完之前也不画（不闪）。
 * `id` 是锚点，落在节的 `<section>` 上；`action` 在节标题行右侧。
 */
export function SettingsSection({
  action,
  audience = EVERYONE,
  children,
  description,
  id,
  title,
}: {
  id: string;
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  audience?: SectionAudience;
  children: React.ReactNode;
}) {
  const current = useSettingsAudience();
  if (!shows(audience, current)) return null;
  return (
    <PageSection
      action={action}
      description={
        audience.who === "team-admin" ? (
          <>
            {TEAM_ADMIN_NOTE}
            {description}
          </>
        ) : (
          description
        )
      }
      id={id}
      title={title}
    >
      {children}
    </PageSection>
  );
}

/**
 * 设置节里的一块：小标题（h3）、可选的一句说明和标题行右侧的动作、内容。一节里有几块独立的设置时用它，
 * 而不是在节外再起平级的节：节的受众和团队节的固定首句才盖得住每一块。第一块（`first`）紧跟节的描述，
 * 之后每块隔开 48px，同「团队的应用」「团队的模型」的小标题。
 */
export function SettingsPart({
  action,
  children,
  description,
  first = false,
  title,
}: {
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  first?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div className={first ? "mt-4" : "mt-12"}>
      <div className="flex min-h-8 flex-row items-center justify-between gap-4">
        <h3 className="font-medium text-sm">{title}</h3>
        {action}
      </div>
      {description ? (
        <p className="mt-1 text-pretty text-muted-foreground text-sm leading-relaxed">
          {description}
        </p>
      ) : null}
      {children}
    </div>
  );
}
