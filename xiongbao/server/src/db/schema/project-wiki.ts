import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, integer, pgPolicy, pgTable, text, timestamp, uniqueIndex, uuid, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { agents, users } from "./core";
import { jsonb } from "./json";
import { knowledgeNotebooks } from "./knowledge-foundations";
import { resourceProjects } from "./resource-project-foundations";

/**
 * 一次生成或更新项目说明书的任务（迁移 0004）。行安全与 `knowledge_sources` 相同：只有本人读写。
 * 一本知识库同时最多一个排队、一个在跑（两个部分唯一索引）。
 */
export const projectWikiJobs = pgTable(
  "project_wiki_jobs",
  {
    id: uuid("id").notNull().primaryKey(),
    tenantId: text("tenant_id").notNull().default(sql.raw("current_setting('app.tenant_id', true)")),
    ownerUserId: text("owner_user_id").notNull(),
    notebookId: uuid("notebook_id").notNull(),
    projectId: uuid("project_id").notNull(),
    agentId: text("agent_id").notNull(),
    kind: text("kind").notNull(),
    fromCommit: text("from_commit"),
    toCommit: text("to_commit"),
    changedPaths: jsonb("changed_paths").$type<string[]>(),
    status: text("status").notNull(),
    round: integer("round").notNull().default(0),
    plan: jsonb("plan"),
    filesRead: integer("files_read").notNull().default(0),
    tokens: integer("tokens").notNull().default(0),
    waitingForDevice: boolean("waiting_for_device").notNull().default(false),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql.raw("now()")),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(sql.raw("now()")),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({ name: "project_wiki_jobs_owner_user_id_users_id_fk", columns: [table.ownerUserId], foreignColumns: [users.id] }).onDelete("cascade").onUpdate("no action"),
    foreignKey({ name: "project_wiki_jobs_notebook_id_knowledge_notebooks_id_fk", columns: [table.notebookId], foreignColumns: [knowledgeNotebooks.id] }).onDelete("cascade").onUpdate("no action"),
    foreignKey({ name: "project_wiki_jobs_project_id_resource_projects_id_fk", columns: [table.projectId], foreignColumns: [resourceProjects.id] }).onDelete("cascade").onUpdate("no action"),
    foreignKey({ name: "project_wiki_jobs_agent_id_agents_id_fk", columns: [table.agentId], foreignColumns: [agents.id] }).onDelete("cascade").onUpdate("no action"),
    uniqueIndex("project_wiki_jobs_one_queued").on(table.notebookId).where(sql.raw("status = 'queued'")),
    uniqueIndex("project_wiki_jobs_one_running").on(table.notebookId).where(sql.raw("status = 'running'")),
    check("project_wiki_jobs_kind_check", sql.raw("\"project_wiki_jobs\".\"kind\" IN ('generate', 'update')")),
    check("project_wiki_jobs_status_check", sql.raw("\"project_wiki_jobs\".\"status\" IN ('queued', 'running', 'done', 'incomplete', 'failed')")),
    pgPolicy("project_wiki_job_owner_select", { as: "permissive", for: "select", to: "public", using: sql.raw("\"tenant_id\" = current_setting('app.tenant_id', true) AND \"owner_user_id\" = \"tenant_id\"") }),
    pgPolicy("project_wiki_job_owner_insert", { as: "permissive", for: "insert", to: "public", withCheck: sql.raw("\"tenant_id\" = current_setting('app.tenant_id', true) AND \"owner_user_id\" = \"tenant_id\"") }),
    pgPolicy("project_wiki_job_owner_update", { as: "permissive", for: "update", to: "public", using: sql.raw("\"tenant_id\" = current_setting('app.tenant_id', true) AND \"owner_user_id\" = \"tenant_id\""), withCheck: sql.raw("\"tenant_id\" = current_setting('app.tenant_id', true) AND \"owner_user_id\" = \"tenant_id\"") }),
    pgPolicy("project_wiki_job_owner_delete", { as: "permissive", for: "delete", to: "public", using: sql.raw("\"tenant_id\" = current_setting('app.tenant_id', true) AND \"owner_user_id\" = \"tenant_id\"") }),
  ],
).enableRLS();
