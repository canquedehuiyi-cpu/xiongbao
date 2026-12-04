/*
 * 项目说明书（0004）：知识库与项目的关联，以及生成/更新说明书的任务表。
 *
 * - `knowledge_notebooks.project_id`：这本知识库是哪个项目的说明书。NULL 表示普通知识库。
 *   `knowledge_notebooks_project_id_key` UNIQUE：一个项目最多一本；外键 `ON DELETE SET NULL`：
 *   项目删掉后知识库和里面的资料都留着，只是不再关联。
 * - `knowledge_notebooks.project_wiki`：说明书的书级信息（仓库地址、项目名、提交、状态）。
 *   `knowledge_notebook_project_check`：有 `project_id` 就必须有 `project_wiki`。
 * - `project_wiki_jobs`：一次生成（`generate`）或更新（`update`）说明书的任务。
 *   - `id`：任务编号；`tenant_id`、`owner_user_id`：本人（行安全与 `knowledge_sources` 相同，只有本人读写）。
 *   - `notebook_id`、`project_id`、`agent_id`：写进哪本知识库、哪个项目、由哪个员工做；随它们删除。
 *   - `kind`：`generate` 或 `update`；`from_commit`、`to_commit`：更新的起止提交。
 *   - `changed_paths`：这次变动的文件路径；NULL 表示算不出或整本重做。
 *   - `status`：`queued`、`running`、`done`、`incomplete`、`failed`；
 *     `project_wiki_jobs_one_queued`、`project_wiki_jobs_one_running` 两个部分唯一索引保证
 *     一本知识库同时最多一个排队、一个在跑。
 *   - `round`：已做的轮数；`plan`：页面计划；`files_read`、`tokens`：用量；
 *     `waiting_for_device`：在等设备上线；`note`：给人看的说明；`created_at`、`updated_at`。
 * - 已有数据：不动。
 *
 * 回滚：
 *   DROP TABLE "public"."project_wiki_jobs";
 *   ALTER TABLE "public"."knowledge_notebooks" DROP CONSTRAINT knowledge_notebook_project_check;
 *   ALTER TABLE "public"."knowledge_notebooks" DROP CONSTRAINT knowledge_notebooks_project_id_resource_projects_id_fk;
 *   ALTER TABLE "public"."knowledge_notebooks" DROP CONSTRAINT knowledge_notebooks_project_id_key;
 *   ALTER TABLE "public"."knowledge_notebooks" DROP COLUMN project_wiki;
 *   ALTER TABLE "public"."knowledge_notebooks" DROP COLUMN project_id;
 */
ALTER TABLE public.knowledge_notebooks ADD COLUMN project_id uuid;
--> statement-breakpoint
ALTER TABLE public.knowledge_notebooks ADD COLUMN project_wiki jsonb;
--> statement-breakpoint
ALTER TABLE ONLY public.knowledge_notebooks
    ADD CONSTRAINT knowledge_notebooks_project_id_key UNIQUE (project_id);
--> statement-breakpoint
ALTER TABLE ONLY public.knowledge_notebooks
    ADD CONSTRAINT knowledge_notebooks_project_id_resource_projects_id_fk FOREIGN KEY (project_id) REFERENCES public.resource_projects(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE ONLY public.knowledge_notebooks
    ADD CONSTRAINT knowledge_notebook_project_check CHECK (((project_id IS NULL) OR (project_wiki IS NOT NULL)));
--> statement-breakpoint
CREATE TABLE public.project_wiki_jobs (
    id uuid NOT NULL,
    tenant_id text DEFAULT current_setting('app.tenant_id'::text, true) NOT NULL,
    owner_user_id text NOT NULL,
    notebook_id uuid NOT NULL,
    project_id uuid NOT NULL,
    agent_id text NOT NULL,
    kind text NOT NULL,
    from_commit text,
    to_commit text,
    changed_paths jsonb,
    status text NOT NULL,
    round integer DEFAULT 0 NOT NULL,
    plan jsonb,
    files_read integer DEFAULT 0 NOT NULL,
    tokens integer DEFAULT 0 NOT NULL,
    waiting_for_device boolean DEFAULT false NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT project_wiki_jobs_pkey PRIMARY KEY (id),
    CONSTRAINT project_wiki_jobs_kind_check CHECK ((kind = ANY (ARRAY['generate'::text, 'update'::text]))),
    CONSTRAINT project_wiki_jobs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'done'::text, 'incomplete'::text, 'failed'::text])))
);
--> statement-breakpoint
ALTER TABLE ONLY public.project_wiki_jobs
    ADD CONSTRAINT project_wiki_jobs_owner_user_id_users_id_fk FOREIGN KEY (owner_user_id) REFERENCES public.users(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_wiki_jobs
    ADD CONSTRAINT project_wiki_jobs_notebook_id_knowledge_notebooks_id_fk FOREIGN KEY (notebook_id) REFERENCES public.knowledge_notebooks(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_wiki_jobs
    ADD CONSTRAINT project_wiki_jobs_project_id_resource_projects_id_fk FOREIGN KEY (project_id) REFERENCES public.resource_projects(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_wiki_jobs
    ADD CONSTRAINT project_wiki_jobs_agent_id_agents_id_fk FOREIGN KEY (agent_id) REFERENCES public.agents(id) ON DELETE CASCADE;
--> statement-breakpoint
CREATE UNIQUE INDEX project_wiki_jobs_one_queued ON public.project_wiki_jobs USING btree (notebook_id) WHERE (status = 'queued'::text);
--> statement-breakpoint
CREATE UNIQUE INDEX project_wiki_jobs_one_running ON public.project_wiki_jobs USING btree (notebook_id) WHERE (status = 'running'::text);
--> statement-breakpoint
CREATE POLICY project_wiki_job_owner_select ON public.project_wiki_jobs FOR SELECT USING (((tenant_id = current_setting('app.tenant_id'::text, true)) AND (owner_user_id = tenant_id)));
--> statement-breakpoint
CREATE POLICY project_wiki_job_owner_insert ON public.project_wiki_jobs FOR INSERT WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) AND (owner_user_id = tenant_id)));
--> statement-breakpoint
CREATE POLICY project_wiki_job_owner_update ON public.project_wiki_jobs FOR UPDATE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) AND (owner_user_id = tenant_id))) WITH CHECK (((tenant_id = current_setting('app.tenant_id'::text, true)) AND (owner_user_id = tenant_id)));
--> statement-breakpoint
CREATE POLICY project_wiki_job_owner_delete ON public.project_wiki_jobs FOR DELETE USING (((tenant_id = current_setting('app.tenant_id'::text, true)) AND (owner_user_id = tenant_id)));
--> statement-breakpoint
ALTER TABLE public.project_wiki_jobs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_wiki_jobs TO xiongbao_app;
