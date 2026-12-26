# Configuration

XiongBao Work is configured with environment variables and a tenant package. The API server validates both at startup.

## Environment setup

```sh
cp .env.example .env
```

Fill the required values, then run:

```sh
bash scripts/start.sh
```

### Setting names

Every setting is read under its `XIONGBAO_` name, and only under it. A setting still spelled with the
prefix used before v0.2.16 is not read: it counts as unset, and nothing names it at start. An
installation upgrading from v0.2.16 rewrites those names to `XIONGBAO_` first, or the settings they
carry are silently ignored. See docs/deployment-xiongbao.md, sections 6.3 and 6.4.

## Required API server variables

| Variable                   | Meaning                                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`             | PostgreSQL connection string.                                                                         |
| `KEY_ENCRYPTION_KEY`       | Base64-encoded 32-byte key for encrypted stored credentials. Generate with `openssl rand -base64 32`. |

Sign-in adds its own pair: `BETTER_AUTH_SECRET` (at least 32 characters) and `BETTER_AUTH_URL`. All
four stop server startup if missing.

### The database role and `XIONGBAO_RLS_ENFORCE`

`DATABASE_URL` must name the application role `xiongbao_app`, not the owner: PostgreSQL does not apply
row-level security to a superuser or a `BYPASSRLS` role, so tenant isolation would rest on the
application's tenant context alone. The server reads its own role at boot, before it serves anything.

| `XIONGBAO_RLS_ENFORCE` | What an unenforced or unconfirmed role does                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------- |
| unset                 | `refuse`, unless `NODE_ENV` is `development` or `test`, where it is `warn`. Unset `NODE_ENV` refuses. |
| `refuse`              | Prints `{"type":"rls-not-enforced", …}` (or `rls-role-check-unavailable`) on stderr and exits.   |
| `warn`                | Prints the same line and keeps running. The written-down opt-out for a local database; do not deploy with it. |
| anything else         | Refuses to start, so a typo cannot switch the check off.                                          |

Where that bites, and who already says `warn`:

- **The desktop app** connects as the compose owner `xiongbao`, a superuser, on a database published
  on loopback only, and sets no `NODE_ENV`. It writes `XIONGBAO_RLS_ENFORCE=warn` into the `.env` it
  owns, next to `DATABASE_URL` (`desktop/src-tauri/src/env.rs`), so it keeps starting and prints
  `rls-not-enforced` on every boot. Moving it to `xiongbao_app` is the real fix; that also moves the
  worker, which reads the same file.
- **The Helm chart's bundled database** (`postgresql.enabled`, off by default) connects as `postgres`.
  The chart refuses to render until `config.extraEnv` names `XIONGBAO_RLS_ENFORCE`; `extraEnv` renders
  after the chart's own variables, so it is the value the pods get.
- **An external database whose URL names a superuser or a `BYPASSRLS` role** (the usual way to make
  migrations pass on a self-hosted server) only warned before and now refuses under the chart's
  `NODE_ENV=production`. The chart gives the migrations Job and the API one `DATABASE_URL`, so it has
  no supported way yet to migrate as the owner and serve as `xiongbao_app`. Until it does, either give
  the URL a role that owns the schema without being a superuser or `BYPASSRLS` (what RDS, Cloud SQL
  and Azure Database hand out, which are unaffected), or set
  `config.extraEnv: [{name: XIONGBAO_RLS_ENFORCE, value: warn}]` and accept that isolation rests on the
  application.

The baseline migration (`server/drizzle/0000_baseline.sql`) creates `xiongbao_app` with the password
`xiongbao`, which is printed in this repository; a database migrated before v0.2.17 got a different public
default as its password instead (migration 0054 of the history the baseline replaced). Migrations
leave it alone, because PostgreSQL cannot tell a migration whether it was already changed and resetting
it would lock a running deployment out without a word. Instead, under `NODE_ENV=production` the server
refuses to start when the password in `DATABASE_URL` is either public default
(`{"type":"database-password-public-default", …}` on stderr); elsewhere it only warns. Set a real one
as the owner, then put it in `DATABASE_URL`:

```sql
ALTER ROLE xiongbao_app WITH LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '<random>';
```

The one-container image and CI already do this with a generated password. `xiongbao_app` holds row
rights only: the baseline grants it `USAGE` on schemas `public` and `drizzle` and no `CREATE`, so the
role the server connects as cannot add tables, functions or triggers.
Migrations run as the owner.

Threads and memory live in the PostgreSQL above, through the runtime's SSE-mode runner, so
`DATABASE_URL` is the whole contract for a conversation's life. `INTELLIGENCE_MODE` is read only to be
refused: set it to `local` or leave it unset, and naming `managed` stops startup with the reason.

`MANAGED_AGENT_AG_UI_URL` names the Bot in the box: the default endpoint for coworkers created in
the product. It needs `MANAGED_AGENT_TOKEN` beside it, or the server refuses to start. Unset, the
server starts without a managed Bot, the shipped Risk Analyst coworker is omitted, and a coworker
created without its own endpoint runs in the server as a built-in Bot on its role description. A
leftover token with no URL is ignored. The
one-container image has no Bot process, so leave the URL unset there. `scripts/start.sh` points it
at `agent-langgraph` on a laptop.

### Binding stored credentials to their row (`VAULT_REQUIRE_AAD`)

Credentials written by this version are sealed in a v2 envelope whose AES-GCM additional data is the
row's own tenant, id and kind, so a value copied into another tenant's row, another row or another
kind fails to open. Rows written by earlier versions are v1 envelopes, which carry no such binding
and still open wherever they are pasted. They keep working until you finish the upgrade:

1. Reseal the existing rows, from the server's own shell with the same `DATABASE_URL` and
   `KEY_ENCRYPTION_KEY` the server uses:

   ```sh
   cd server && bun scripts/reseal-credentials.ts
   ```

   It lists tenants in the platform scope and reseals each tenant's rows inside that tenant's own
   scope, replacing a row only if its stored value is still the one it read, so it is safe on a live
   deployment and safe to run again. It prints one JSON line per tenant and a summary of counts and
   row ids, never a secret, and exits `0` only when no unbound row remains. Exit `1` means some
   remain: rerun it for rows that changed while it ran, and look at any row it reports as
   `credential-reseal-unreadable` (not an envelope, or sealed under another key).
2. Once it exits `0`, set `VAULT_REQUIRE_AAD=1` (or `true`) and restart. From then on an unbound
   envelope is refused instead of opened. Leave it unset until step 1 is clean, or every remaining
   v1 credential stops working.

## General variables

| Variable             | Default                            | Meaning                                                             |
| -------------------- | ---------------------------------- | ------------------------------------------------------------------- |
| `PORT`               | `3001`                             | API server port. `SERVER_PORT` names the same port; set either, or both to the same value, or the server refuses to start. |
| `VAULT_REQUIRE_AAD`  | unset (off)                        | `1` or `true` refuses stored credentials that are not bound to their row. Set it only after `scripts/reseal-credentials.ts` exits `0`; see [above](#binding-stored-credentials-to-their-row-vault_require_aad). |
| `XIONGBAO_EDITION`    | `team`                             | `personal` runs XiongBao Work for one person with no sign-in, one computer and no Admin. See [personal-edition.md](personal-edition.md). Any value other than `team` or `personal` refuses to start. |
| `NODE_ENV`           | unset                              | `production` refuses the example `KEY_ENCRYPTION_KEY`. It does not decide whether sign-in is required; see `XIONGBAO_SINGLE_USER`. |
| `TENANT_PACKAGE_DIR` | `../examples/xiongbao`            | Tenant package directory, resolved from `server/`.                  |
| `DEPLOYMENT_ID`      | the tenant package's id            | Names this deployment inside a shared database. |
| `OPENAI_API_KEY`     | unset                              | Default model key for built-in agents and both shipped Bots.        |
| `OPENAI_BASE_URL`    | unset                              | OpenAI-compatible endpoint that key is spent against. See below.    |
| `XIONGBAO_OPENAI_API` | unset                          | Which OpenAI API the built-in Bots call behind an `OPENAI_BASE_URL` that is not OpenAI or Azure: `responses` or `chat`. Unset, the model decides. See [OpenAI-compatible endpoints](#openai-compatible-endpoints). |
| `ROUTER_MODEL`       | `claude-haiku-5-5` / `gpt-6-luna`  | Model that picks which Bot an untagged message from the home page goes to. It runs while the person waits, so it defaults to a light model on the deployment's provider and falls back to the Bots' model when that one is refused. Behind `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` it defaults to the Bots' model, since the endpoint's catalogue is unknown. |
| `BOT_PROVIDER`       | `openai`                           | Provider the framework Bot (`agent-langgraph`) and the picked harness run on: `openai`, `anthropic`, or `google`. The Python Bots read it too; `agent-bot` does not, it is OpenAI only. |
| `ANTHROPIC_API_KEY`  | unset                              | Anthropic key when `BOT_PROVIDER=anthropic`.                        |
| `ANTHROPIC_BASE_URL` | unset                              | Anthropic-compatible endpoint that key is spent against.            |
| `GOOGLE_API_KEY`     | unset                              | Google key when `BOT_PROVIDER=google`.                              |
| `GOOGLE_GENERATIVE_AI_BASE_URL` | unset                   | Google-compatible endpoint that key is spent against.               |
| `BOT_MODEL`          | the Bot's row in the spec file   | Model for whichever Bot is starting. Unset, it comes from that Bot's row in [the provider spec file](#the-provider-spec-file); the provider fallbacks are `gpt-5.5`, `claude-sonnet-5-5`, and `gemini-2.5-flash`. Set, it is the default for built-in Bots and the picked harness while the credential lists it; a person can still pick another in the composer. Unset, the [model list](#the-model-list) chooses the default. |
| `CHATGPT_CODEX_CLIENT_VERSION` | `0.167.0` | The Codex client version the LangGraph harness names when it reads a ChatGPT plan's model list. Change it only if the plan's list comes back empty after a Codex release. |
| `XIONGBAO_MODEL_CAPABILITIES_URL` | `https://models.dev/api.json` | Where the model list reads each model's thinking levels, line and price when the provider's own listing does not say. `off` reads none: providers that publish their own (Anthropic, xAI, a ChatGPT plan) still show thinking levels, and the default falls back to the configured model. See [The model list](#the-model-list). |
| `AGENT_BOT_MODEL`    | `gpt-5.5`                          | Model for the proof-of-concept Bot (`agent-bot`), kept separate because it speaks `/v1/chat/completions` directly and refuses a model it cannot use. |
| `BOT_RESPONSES_API`  | `false`                            | Makes `agent-langgraph` use the OpenAI Responses API.               |
| `BOT_REASONING_EFFORT` | unset (provider default)         | OpenAI and the Responses API only: one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. `agent-langgraph` refuses to start on any other value, on a non-`openai` provider, or without the Responses API. |
| `AGENT_STALL_TIMEOUT_MS` | unset (off)                    | How long a Bot's stream may produce nothing before the turn is ended for it. |
| `AGENT_TOOL_TOKEN`   | unset; `start.sh` generates one    | The secret a framework Bot presents when it calls a granted tool back through this server. |
| `APP_DIST_DIR`       | unset                              | Where the built app is, when this process serves it. Set inside the container image; unset in development, where Vite serves the app. |
| `AUDIT_RETENTION_DAYS` | unset                            | Whole number of days to keep audit rows; older ones are removed. Unset keeps the trail forever. |
| `WORKER_SHARED_SECRET` | unset; `start.sh` uses a fixed local default; the Helm chart generates one | The secret the routines worker presents to fire a due routine. Without it the server refuses every handoff, whether or not a worker exists to send one. |
| `XIONGBAO_GENERATIVE_UI` | unset (capability on)               | Set `false` or `0` to stop Bots from answering with generated interfaces. |
| `XIONGBAO_SELF_HOST_BANNER` | unset (banner off)              | Set `true` to show the support bar. It also needs the tenant `support_url` in brand.yaml, and each person can close it for themselves. |
| `XIONGBAO_DEVICE_DOWNLOAD_URL` | unset | Where people download the desktop app, an `http(s)` page or file. Set, Settings › 电脑与设备 links to it in the step that needs the app installed; unset, that step says to ask an administrator for the installer. `/api/capabilities` serves it without a sign-in, so do not put a secret in the address. Any other value refuses to start. |
| `XIONGBAO_ACCESSIBILITY_DISABLED` | unset | `true` or `1` stops naming XiongBao Work on the analytics the runtime already sends. |
| `COMPOSIO_API_KEY`   | provisioned during desktop sign-in or local setup when no broker is configured | One project key for the whole deployment. Desktop sign-in saves a provisioned key in native protected storage and supplies it on Start/restart. A key in `.env` or the environment always wins and is never moved. `start.sh` / `bun run setup:composio` uses the existing CLI login; supplied keys are preserved. Direct server/container launches still need the prepared key. See [Composio](plugins/composio.md). |
| `COMPOSIO_<SLUG>_CLIENT_ID`, `COMPOSIO_<SLUG>_CLIENT_SECRET` | unset | This deployment's own OAuth client for one Composio app that connects with a server-to-server grant (`S2S_OAUTH2`), such as `COMPOSIO_SHOPIFY_CLIENT_ID`. Both or neither. Set, the app can be enabled and connected as one shared account; unset, it stays hidden. Read only when the app is enabled; see [rotating the client](#rotating-a-composio-apps-own-client). See [Composio](plugins/composio.md#the-56-that-are-not-offered). |
| `ARCADE_API_KEY`     | unset                              | The Arcade project key, for a deployment that brokers apps through Arcade instead of Composio. See [Arcade](plugins/arcade.md). |
| `XIONGBAO_BROKER_PROVIDER` | unset (chosen by which key is set) | `composio` or `arcade`: which broker is live when both `COMPOSIO_API_KEY` and `ARCADE_API_KEY` are set. Any other value refuses to start, and so does naming a provider whose key is unset, or setting both keys with this unset. See [Choosing the provider](plugins/arcade.md#choosing-the-provider). |

**`XIONGBAO_GENERATIVE_UI`** enables generated interfaces by default: streamed HTML/CSS/JavaScript
in a sandboxed iframe, and A2UI 1.0 interfaces built from the agent SDK's standard catalog (every
standard component except Map, Favicon, LinkCard and Citation), plus XiongBao Work's own Breakdown:
editable amounts that add up to a total, each in its own colour, with a bar of how the total splits.
Their buttons send their named action and the values entered back to the current conversation's Bot.
Set `XIONGBAO_GENERATIVE_UI=false` or `0` to disable both. `true`, `1`, an empty value, or an unset
value leave the capability on. The server configures both runtime renderers and reports the same
setting through `/api/capabilities` to the browser.

**`XIONGBAO_SELF_HOST_BANNER`** shows a slim bar at the top of the signed-in app linking to the
tenant's support address. It is off unless the value is exactly `true`, and even then it appears
only when the tenant package sets `tenant.support_url` in brand.yaml (an https address); without one
there is nowhere to send anybody, so nothing is shown. Closing it is saved to that person's
preferences, so it stays closed on every device they sign in from. Any other value, or none, leaves
it off.

The component catalogue has separate per-Bot grants. Its sortable data table (`showTable`),
interactive form (`askForm`), and other compiled or playground-authored components remain governed
by those grants. In Admin → Playground, edit a draft and its sample arguments, preview it, then
publish it for Bots to use. Only published code renders in conversations and the administrator's
gallery; invalid JSON blocks saving and publishing.

Generated HTML runs without the app's session or same-origin access to its data. It can load
libraries from a CDN; deployments that prohibit that browser traffic can disable generated UI.

**`AGENT_STALL_TIMEOUT_MS`** watches for the failure a Bot has that nothing else in the trail can
show: a stream that stops producing anything. Every other audit row is something that happened, and
this one is the absence of anything happening, which leaves no trace of its own. Ending the turn
writes `agent.stream_stalled`. Unset or `0` switches it off and nothing is watched. `.env.example`
ships `60000`, so a new clone has it on and an upgraded deployment does not acquire it unasked.

**`AGENT_TOOL_TOKEN`** exists because a framework Bot runs its own loop in its own process and still
may not reach a vendor directly. It calls the deployment that granted the tool, which is where the
grant, the policy and the audit row live. Absent, no Bot may call tools back, and it is told so
rather than quietly allowed.

That default is right for a deployment and wrong for a laptop, where it meant every granted MCP tool
was refused before it reached the grant, the boundary or the trail — and a refusal at that point is
not visible in the transcript, so a Bot reported no results rather than an error. `scripts/start.sh`
therefore generates one and writes it to `.env`, as it already does for `MANAGED_AGENT_TOKEN`. A
value already set is kept.

It is one of a pair, and they are not interchangeable: `MANAGED_AGENT_TOKEN` is the server proving
itself to a Bot, this is a Bot proving itself to the server. Rotating either means the process
holding the old one refuses every call, which is why `start.sh` restarts the server and recreates the
Bot containers on a run that mints one.

**`WORKER_SHARED_SECRET`** is the same shape of secret for a different pair: it is what the routines
worker presents to `/internal/routines/run` to prove a routine's dispatch actually came from it. The
API server refuses a handoff without one configured, and the worker refuses to start without one at
all. See [routines.md](routines.md) for what a deployment with no worker at all looks like — the
Routines page says so when nothing has swept.

Unlike `AGENT_TOOL_TOKEN`, `start.sh` does not generate and persist this one. It supplies a fixed
local default, `xiongbao-dev-worker-secret`, the same value every clone of this repository gets. That
is fine here not because of where the server listens — it binds no hostname, so the port itself is
reachable like any other — but because this is a dev-only default on a machine's own dev stack, and
the endpoint it guards accepts nothing but an unguessable `routine_run_<uuid>` id: the server
re-reads the routine, the owner and the channel from its own tables rather than trusting anything
else the caller says, so a well-known value from a public repository gates nothing sensitive here.
`AGENT_TOOL_TOKEN` is generated fresh and written to `.env` precisely because it is not that: it is
copied into every Bot container, and a framework Bot holding it may be running on a machine of its
own, so a fixed default there would be no boundary at all. Production deployments must set a real
`WORKER_SHARED_SECRET`; the Helm chart generates one and gives it to both the server and its routines
CronJob, unless one is supplied (see
[the chart's routines sweep](../charts/xiongbao/README.md#the-routines-sweep)).

**`SERVER_INTERNAL_URL`** is read by the worker, not by the API server, so it is not in the table
above: it says where the worker's own process can reach this deployment's API, which is a fact about
where the worker runs rather than a fact about the deployment `loadConfig` describes. `start.sh` points
it at the server's own port on a laptop; the Helm chart's routines CronJob points it at the server's
in-cluster Service address.

### Rotating a Composio app's own client

`COMPOSIO_<SLUG>_CLIENT_ID` and `COMPOSIO_<SLUG>_CLIENT_SECRET` are read when an administrator
enables the app. Enabling creates an authorization config at Composio named after the app with
`(XiongBao Work)` at the end, such as `Shopify (XiongBao Work)`, and saves the client on it. Composio then uses
that saved client for every token. While that config stands, enabling never replaces it, so changing
either variable later and restarting changes nothing at Composio.

To rotate the secret, do one of these:

- **Update the config at Composio.** In the Composio dashboard, under Auth Configs, open the
  `(XiongBao Work)` config for the app and replace the client secret. The shared account, its grants and
  every Bot that uses it stay as they are. Set the new value in the environment as well, so a config
  created later carries it.
- **Turn the app off and on again.** Set the new values, restart, then on the app's Plugins page
  turn **Enable for this deployment** off and back on. Turning it off deletes the config at Composio
  and ends the shared account and every Bot's grant on the app. Turning it on creates a new config
  with the new client. Then make the app shared, connect the team account and grant it to Bots again.

An app on its own client connects only as one shared account. Because the credential is this
deployment's client, a personal account would give anyone who can see the app its full access, so
**Connect** refuses one and the screens don't offer it. Make the app shared on its Plugins page, and
an administrator connects it there.

## The provider spec file

`shared/model-providers.json` is one file, and every language in the box reads it: the TypeScript
Bots through `shared/model-providers.ts`, the Python Bots through `shared/model_providers.py`, and
any other implementation straight as JSON. The one Bot that does not is `agent-claude-sdk`, which has
no `bots` row. It has two sections: the facts per provider, and the
provider and model each Bot runs:

```json
{
  "providers": {
    "openai": {
      "label": "OpenAI",
      "key_variable": "OPENAI_API_KEY",
      "base_url_variable": "OPENAI_BASE_URL",
      "default_model": "gpt-5.5"
    }
  },
  "bots": {
    "agent-langgraph": { "provider": "openai", "model": "gpt-5.5" },
    "agent-adk": { "provider": "openai", "model": "gpt-4o-mini" }
  }
}
```

The lookup order for `BOT_PROVIDER` and `BOT_MODEL` is unchanged, and the file sits in the middle
of it:

1. the environment — how a deployment overrides what the repository decided;
2. the Bot's row in this file — what the repository decided;
3. the provider's `default_model` — what is left when neither says.

Each Bot retains its existing default: for example, `agent-mastra` uses `gpt-4o-mini`, while
`agent-langgraph` uses `gpt-5.5`. Editing a Bot's row changes that Bot's default without changing
another Bot's choice. The Python LangGraph harness also accepts `BOT_PROVIDER=google_genai` as an
alias for the spec's `google` provider.

A blank value is read as unset, which is what a compose file passing `${BOT_MODEL:-}` hands a Bot
when nobody chose a model. API keys never appear in the file: they arrive in the environment
under the `key_variable` the provider row names.

Adding a Bot in any language is adding one `bots` entry — `"agent-java": { "provider":
"anthropic", "model": "claude-sonnet-5-5" }` — after which that Bot resolves its model the same
way everything else does. A row that names a provider no `providers` entry exists for, or leaves a
field empty, stops every Bot at startup with the path of the key that is wrong, rather than at the
first model call.

Adding a **provider** is three places rather than one: a row under `providers` here, one entry to
`PROVIDER_IDS` in `shared/model-providers.ts`, and one entry to `PROVIDER_IDS` in
`shared/model_providers.py`. Each loader checks this file against its own list in both
directions, so neither the Python Bots nor the TypeScript ones start against a provider row their
own loader has never heard of, nor against a provider their own loader names when the file has no
row for it. Either refusal names the key that is wrong, at startup rather than at the first model
call, in either language.

`agent-bot` is the one Bot that pins its provider: it speaks `/v1/chat/completions` directly and
has never read `BOT_PROVIDER`, and `bots.agent-bot` supplies only its model.

## OpenAI-compatible endpoints

`OPENAI_BASE_URL` decides where an OpenAI-shaped request is answered. Unset, that is OpenAI. Set, it is any endpoint speaking the same API: a gateway in front of several providers, a proxy, or a model on hardware you control.

It moves the whole deployment rather than one Bot. The API server reads it for package built-in agents, `agent-bot` reads it for the client it constructs, and `agent-langgraph` reads it for `BOT_PROVIDER=openai`.

`OPENAI_CONTAINER_BASE_URL` overrides that value inside the Bot containers only, for an endpoint the containers reach by a different route than the host does. Unset, the containers use `OPENAI_BASE_URL` like everything else.

The other two providers work the same way under their own names, because they are different APIs rather than different URLs for this one: `ANTHROPIC_BASE_URL` and `GOOGLE_GENERATIVE_AI_BASE_URL`. All three are the names the API server already reads, so one line moves the built-in agents and the Bots together and a deployment cannot end up with half of itself pointed somewhere else.

Model names travel verbatim, so use whatever the endpoint publishes. An endpoint that namespaces its catalogue wants both halves of the name, in `BOT_MODEL` and in the tenant package's `default_model` alike.

A gateway that fronts several providers behind one key is addressed the usual way:

```sh
OPENAI_BASE_URL=https://gateway.internal/v1
OPENAI_API_KEY=...
BOT_MODEL=openai/gpt-5.6-terra
```

and in the tenant package, where the name is namespaced the same way:

```yaml
model:
  provider: openai
  credential_secret_ref: openai-api-key
  default_model: openai/gpt-5.6-terra
```

Most gateways publish a model list, which is the way to check a name before configuring it.

Two things are worth knowing before pointing a deployment at any gateway. Not every catalogue entry accepts tools, and a Bot without tool calling cannot drive its computer; the model list says which do. And `BOT_RESPONSES_API=true` needs an endpoint that implements the Responses API, not only chat completions.

The built-in Bots call a gateway's Chat Completions API (`/chat/completions`), which every OpenAI-compatible endpoint serves, unless their model takes tools only through the Responses API: `gpt-5.6` and later, the `-pro` models and `gpt-5.3-codex`, under a gateway's `openai/` name too. For those they call `/responses`, which a gateway or a proxy in front of OpenAI also serves. `XIONGBAO_OPENAI_API=responses` or `chat` picks one API for every model instead. When XiongBao Work picks `/responses` itself, the server logs `openai-api` once at start-up, naming the model; a value you set is never changed, `chat` included, and any other value is an error when a built-in Bot runs.

## The model list

The model picker in a Bot's composer offers the models the deployment's credential can use, and how hard each one can think, per conversation and turn by turn: a change applies to the next message. It applies to built-in Bots and to the harness picked in setup when it is XiongBao Work's own LangGraph or Claude Agent SDK harness; a Bot on any other framework picks its own model.

Who decides what is offered depends on who uses the deployment. With `XIONGBAO_SINGLE_USER=true` (XiongBao Work Desktop among them), the one person is offered every model the credential lists, and no allowlist narrows it. In a team, people pick among the models an admin allows in Admin, Providers; until an admin allows one, people get the default and see no picker. An allowed model the provider stops listing drops out on its own, and a pick saved on it runs on the default. "Only allowed models" in the same place also refuses runs on any other model, a remote Bot's own included.

| Signed in with | Models listed from | Thinking levels from |
| -------------- | ------------------ | -------------------- |
| OpenAI key | `GET https://api.openai.com/v1/models`, chat models only, dropping any past its `shutdown_date` | models.dev |
| Anthropic key | `GET https://api.anthropic.com/v1/models` | Anthropic's own `capabilities.effort` |
| Google key or sign-in | Google's model list (the OpenAI-compatible `/models` for a key, the native list for a sign-in) | models.dev |
| xAI key or sign-in | `GET https://api.x.ai/v1/language-models` | xAI's own `capabilities.reasoning_effort` and default |
| ChatGPT plan | the plan's own Codex listing, read by the LangGraph harness that holds the sign-in | the plan's `supported_reasoning_levels` and default |
| Claude plan | `GET https://api.anthropic.com/v1/models` with the plan's token | Anthropic's own `capabilities.effort` |
| Any other `OPENAI_BASE_URL` | the endpoint's `/models`, as it is | models.dev, for names it knows |

The default, when nobody has picked, is the operator's model: `BOT_MODEL`, or the model chosen on the Desktop setup screen, while the credential lists it. When nobody named one, or the named one is not in the credential's list (a ChatGPT plan given `gpt-5.5`, say), the default is the middle of the provider's current line: the newest model of each line still current, ordered by price, and the one in the middle (GPT-6.1 Terra, Claude Sonnet, Gemini Flash). A gateway keeps the model its operator named while it lists it. Nothing in XiongBao Work names a model on the operator's behalf: `docker-compose.yml` leaves `BOT_MODEL` empty when unset, and the Desktop writes it only for a model the person chose. A model nothing describes yet is still listed, and runs on its own default effort.

Nothing in this is a table XiongBao Work ships. The listing and the capability data are read at start-up and then every six hours in the background, never on a message. A refresh that fails keeps the last good list. When a provider refuses a model as unknown or unsupported, the list is read again at once, at most once a minute, so a retired model drops out without waiting. Set `XIONGBAO_MODEL_CAPABILITIES_URL` to a mirror of models.dev, or `off`.

## Voice dictation

Dictation inserts recorded speech into the composer for review before sending. It works with any
agent because the agent receives an ordinary text message. Audio configuration is independent of
the chat model provider; neither `OPENAI_BASE_URL` nor `OPENAI_API_KEY` is inherited.

| Variable | Meaning |
| --- | --- |
| `TRANSCRIPTION_PROVIDER` | `openai-compatible`, the first transcription adapter. Unset with all other transcription variables unset disables dictation. |
| `TRANSCRIPTION_BASE_URL` | Explicit API base URL, including the version path if required. The adapter appends `/audio/transcriptions`. |
| `TRANSCRIPTION_MODEL` | Required model name, passed verbatim to the configured service. |
| `TRANSCRIPTION_API_KEY` | Dedicated server-side bearer credential. Optional for services that intentionally require no authentication. |

For OpenAI, set the base URL to `https://api.openai.com/v1` and select an available transcription
model such as `gpt-transcribe`. A compatible local endpoint can instead use
`http://127.0.0.1:8000/v1` and its own model name. Compatibility with chat completions alone does
not imply transcription support. See the [OpenAI transcription guide](https://developers.openai.com/api/docs/guides/speech-to-text).

The composer shows the microphone when the service is configured. Browser microphone access needs
HTTPS or localhost. While recording, a live waveform replaces the editor and normal controls.
Press **Stop** to transcribe into the draft, **Send** to transcribe and submit, or **Cancel** to
discard the recording. **Retry** retries a failed transcription with the same selected action.
Text is appended to the current draft, preserving edits, mentions, and files. A failed send restores
the combined draft through the normal message flow. The waveform shares the recorder's microphone
stream and does not use an ElevenLabs service or credential.

The browser stops recording at two minutes. Uploads are limited to 10 MiB, and provider requests
time out after 60 seconds. There is at most one active transcription per user and eight per server
process. These are concurrency limits, not a distributed usage quota; deployments requiring spend
quotas should also enforce them at their audio gateway. Provider failures never switch to another
service. XiongBao Work keeps audio in memory only, retaining a failed recording in the browser for retry
until cancellation or navigation. Your configured provider's retention policy still applies.

Dictation is separate from live voice calls and does not enable them automatically.

## Live voice calls

The waveform button in an existing channel opens a floating call widget. The realtime voice model
handles conversation, advice, and brainstorming directly, using the selected agent's identity.
Requests needing tools, connected accounts, current facts, or specialist work are delegated to that
channel's existing agent. Delegated requests, agent replies, tools, and generated interfaces use the
normal AG-UI thread. The voice model speaks the returned result and continues the conversation.
Joining includes recent thread messages and previous voice chats, capped at 12,000 characters.

Ending a nonempty call saves its text transcript to the database and creates a compact, expandable
Voice chat card in the same channel. A separate summary request uses the deployment's default chat
model and its existing credential: OpenAI-compatible or Anthropic API keys, Claude or ChatGPT plan
sign-in, or the deployment's Google/xAI OAuth proxy. It does not need a separate OpenAI key when
another provider is selected. Plan summaries use an isolated conversation with no tools. A failed
summary leaves the saved transcript available with a retry button. A successful retry updates the
sidebar preview only while that call is still the latest activity. Interrupted answers are marked
as interrupted rather than treated as fully heard.
Later voice calls and typed agent requests receive the saved voice context. Voice cards are stored
separately from AG-UI messages; ordinary voice conversation does not trigger an agent run.

The browser temporarily keeps unconfirmed transcripts in a local outbox scoped to the signed-in
user, so a failed save or closing the tab can be recovered on returning to the channel. Confirmed
saves are removed from that outbox. No call audio is recorded by XiongBao Work.

| Variable | Meaning |
| --- | --- |
| `VOICE_PROVIDER` | `openai-realtime` or `xai-realtime`. All voice variables unset disables calls. |
| `VOICE_MODEL` | Required realtime voice model available to your provider account. |
| `VOICE_API_KEY` | Required server credential. Set explicitly; no chat or dictation credential is inherited. Bun `.env` files can explicitly reference `$OPENAI_API_KEY` or `$XAI_API_KEY`. |
| `VOICE_NAME` | Provider voice name; defaults to `marin` for OpenAI or `ara` for Grok. |

OpenAI uses WebRTC, with an authenticated XiongBao Work endpoint exchanging the browser's SDP offer
using server-owned session configuration. Grok uses WebSocket PCM audio at 24 kHz; XiongBao Work mints
a short-lived client credential and returns the configured session. Permanent keys stay on the
server. Microphone audio travels directly between the browser and the chosen voice provider.
These are separate transports behind one call interface; an OpenAI-compatible transcription API
does not imply realtime voice support.

Calls require HTTPS or localhost, microphone permission, and browser audio playback. You can mute,
minimize, or end the call. Joining is silent: the agent waits for you to speak. Mute affects only
your microphone; you can still hear the agent. The compact widget shows both participants, with
optional live captions in call settings. Speaking interrupts audio playback. Agent actions already started
continue until completion or the stop button in chat is pressed; hanging up does not undo work.
A second agent request while the thread is busy is refused with an explanation rather than run
concurrently. Existing typed-message queuing remains available. Switching channels or leaving the
page ends the call, and calls do not automatically reconnect or repeat actions. The browser ends
calls after fifteen minutes; this is a UX limit, not an enforceable provider spending quota.

Configuration enables the voice call button but does not prove provider/model availability. Connection
failures appear in the widget while text chat remains available. The call endpoint verifies channel
membership and limits connection attempts. XiongBao Work does not record call audio; provider retention
policies apply. See [OpenAI WebRTC](https://developers.openai.com/api/docs/guides/voice-webrtc) and
[Grok Voice](https://docs.x.ai/developers/model-capabilities/audio/speech-to-speech).

## 本地学习（熊宝）

| Variable                 | Meaning |
| ------------------------ | ------- |
| `XIONGBAO_LOCAL_LEARNING` | 默认开。每人每天从自己最近的对话里提出技能草案，本人在设置「学习」里批准后才交给员工；对话不出库，提草案用的是那位员工自己的模型、计入这个人的用量，本月任务额度用完时跳过。设为 `off` 整个部署关掉。每个人也可以在设置「学习」里自己关掉。 |

## 对话侧栏（熊宝）

| Variable                  | Meaning |
| ------------------------- | ------- |
| `XIONGBAO_AUTO_COMPACTION` | 默认开（期 1·1.4 起）。内置员工每一轮开始前，若上一轮已用 ≥ 上限 − 预留（上限的 10%），先把较早的消息压缩成摘要再跑，省去长对话里每一步重发全部历史。设为 `off` 回到旧行为（不自动压缩，`off` 保留一个版本作为回退）；手动「压缩会话」和侧栏读取不受影响，手动压缩的摘要照样生效。 |
| `SIDEBAR_AUTO_COMPACTION` | 原有的开关，仍然认：显式设为 `false`、`0` 或 `off` 关，`true` 或 `1` 开；没设就跟随上一行的默认（开）。`XIONGBAO_AUTO_COMPACTION=off` 压过它。 |

## 群聊

| Variable | Meaning |
| -------- | ------- |
| `XIONGBAO_GROUP_TURN_WORKERS` | 一个服务器进程同时回答几个群聊，默认 4，范围 1 到 16，写错了服务起不来。带电脑的员工在群聊里一轮最长 25 分钟，只有一个工作线程时，别的群都要排在它后面。同一个群同一时刻只回答一条消息，不论开几路、几个副本；前一条出错重试时，后一条等它，不会越过它。前一条的服务器进程崩溃时，这个群要等它的租约（15 分钟）过期才继续。 |

群聊里带电脑的员工，一轮的时限和单聊一样是 25 分钟（80 段）；没有电脑的员工仍是 5 分钟（30 段）。电脑是共享的（同一台电脑上有别的座位）时，这 25 分钟里别人在这台电脑上改的文件也可能被列进这一轮的清单；下载仍然只认本轮事件和本座位。

## Authentication

| Variable                     | Meaning                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------- |
| `XIONGBAO_SINGLE_USER`        | One fixed administrator and no sign-in. **Required** when no identity provider is configured, or the deployment refuses to start. Refused on a public address. Ignored when a provider is configured. |
| `GOOGLE_OAUTH_CLIENT_ID`     | Google OAuth client id.                                                                |
| `GOOGLE_OAUTH_CLIENT_SECRET` | Google OAuth client secret.                                                            |
| `MICROSOFT_OAUTH_CLIENT_ID`  | Microsoft Entra ID application id.                                                     |
| `MICROSOFT_OAUTH_CLIENT_SECRET` | Microsoft Entra ID client secret.                                                   |
| `MICROSOFT_OAUTH_TENANT_ID`  | Directory to admit. `common` by default, which admits personal accounts too; a GUID admits one directory. |
| `MICROSOFT_OAUTH_API_SCOPE`  | XiongBao Work's own API in Entra, as a scope. `api://<client id>/.default` by default. See [Company systems behind Microsoft Entra](#company-systems-behind-microsoft-entra). |
| `MICROSOFT_OAUTH_ALLOWED_CLIENTS` | The apps that may call XiongBao Work with a person's Entra token, as client ids separated by commas. Unset, no app may. See [Company systems behind Microsoft Entra](#company-systems-behind-microsoft-entra). |
| `OKTA_OAUTH_CLIENT_ID`       | Okta client id.                                                                        |
| `OKTA_OAUTH_CLIENT_SECRET`   | Okta client secret.                                                                    |
| `OKTA_OAUTH_ISSUER`          | Which Okta, for example `https://example.okta.com/oauth2/default`.                     |
| `BETTER_AUTH_SECRET`         | At least 32 characters. Required with any provider.                                    |
| `BETTER_AUTH_URL`            | Public API server base URL, where OAuth callbacks return. Required with any provider.  |
| `TRUSTED_ORIGINS`            | Comma-separated app origins accepted by the API, plus every host in a registered OIDC provider's discovery document. |
| `INITIAL_ADMIN_EMAILS`       | Comma-separated administrators. **Required** with any provider.                        |
| `XIONGBAO_PUBLIC_URL`         | Public address of this API. Defaults to `BETTER_AUTH_URL`.                              |
| `XIONGBAO_APP_URL`            | Where the browser app is served. Defaults to the first `TRUSTED_ORIGINS` entry.          |
| `SIGNIN_ALLOWED_EMAIL_DOMAINS` | Comma-separated email domains admitted at sign-in. Empty means no opinion. Exact, no wildcards. |
| `SIGNUP_MODE`                | Who may become a new account: `invite` (the default) or `open`. Any other value is refused at start-up. See below. |
| `XIONGBAO_ORGANIZATION_AUTH_URL` | A XiongBao Work deployment that verifies employee identity and roles. Decides sign-in ahead of `XIONGBAO_SINGLE_USER`. |

用熊宝账号登录和手机远程派任务的变量见[熊宝账号与手机任务](phone-tasks.md)。

**Some variables belong to the desktop app, not to you.** A desktop installation runs the
[personal edition](personal-edition.md#xiongbao-work-desktop), so it writes `XIONGBAO_EDITION=personal`,
`TENANT_PACKAGE_DIR=../examples/personal` and `COMPUTER_PERSON_ID=personal`, and writes
`COMPUTER_SUPERVISOR_URL` and `COMPUTER_SUPERVISOR_CONTAINER_URL` empty. It also writes these into
its own deployment's `.env` and owns their values: `XIONGBAO_MODEL_OAUTH_FILE`, `CHATGPT_AUTH_FILE`,
`CLAUDE_CODE_OAUTH_TOKEN`, and the
`PICKED_HARNESS_*` names that describe the Bot picked during setup
(`PICKED_HARNESS_IMAGE`, `PICKED_HARNESS_URL`, `PICKED_HARNESS_PORT` and the rest). The server reads
`PICKED_HARNESS_IMAGE` and `PICKED_HARNESS_URL` to hand that Bot `MANAGED_AGENT_TOKEN`, and refuses to
start when they are set without it. It hands the server `XIONGBAO_DESKTOP_HOST_TOKEN` too, minted on every
Start and never written to `.env`: its folder worker answers the server with it, and without it the
server has no desktop host, so Settings → Computer says folders need XiongBao Work Desktop (see
[Folders on this computer](personal-edition.md#folders-on-this-computer)). When a model provider is connected by OAuth rather than by key, the
desktop also points `OPENAI_BASE_URL` at XiongBao Work's own loopback route and sets `OPENAI_API_KEY` to a
local proxy credential rather than a provider key, so those two do not mean what the table above says
in that mode. A server you configure yourself is unaffected by all of this.

**With no provider at all, `XIONGBAO_SINGLE_USER=true` is required.** A deployment that configures
nothing to sign anybody in and does not say that was deliberate refuses to start, naming what to
configure, because a public URL where every visitor is an administrator fails silently. `NODE_ENV`
does not enter into it. `.env.example` ships the line switched on, so a clone runs with no
configuration at all. `XIONGBAO_DEV_NO_AUTH=true`, the flag's former name, is still honoured.

**But not on a public address.** The flag says you meant an open deployment; it does not say who can
reach it. If `XIONGBAO_PUBLIC_URL`, `XIONGBAO_APP_URL` or any `TRUSTED_ORIGINS` entry is an address
the public internet routes to, the deployment refuses to start and names it. Loopback is silent. A
private address is allowed and warned about once at boot, because a home server, a Tailnet, a VPN
address and a `.local` name are what this flag is mostly used for, and anybody on that network is
the administrator. A value that cannot be parsed as a URL counts as public, because nobody checked
it.

**And only to this machine, unless you name more.** The administrator is admitted only for a request
addressed to one of this machine's own names (`localhost`, `127.0.0.1`, `[::1]`) or the host of a
configured URL, so a web page whose name was pointed at your machine is not it. Where the server runs
on your own machine (XiongBao Work Desktop, `scripts/start.sh`, `bun run dev`) and no address beyond it is
configured, it is admitted only for a caller on this machine, and the app's own servers
(`app/serve.ts`, the Vite dev server) answer only this machine too. To open it from another machine
on your network, set `XIONGBAO_APP_URL` (or `TRUSTED_ORIGINS`) to the address they use. XiongBao Work's
container images set `XIONGBAO_IN_CONTAINER=true`, because there every caller arrives through the
container engine: `server/Dockerfile` as an ENV, the one-container image through its defaults file
(`docker/defaults.env`, written into each service's environment at start unless you set the name).
Set it yourself only for a container of your own that runs this server. Routes
that containers and services call back on (Bots' tool calls, the model proxy, the routines worker)
prove themselves with their own secrets and are not affected.

**A single-user deployment has its own identity at Composio or Arcade.** Both keep accounts apart
by a user id XiongBao Work sends, and the one person of every single-user deployment is `dev-local-user`,
so two of them on the same `COMPOSIO_API_KEY` or `ARCADE_API_KEY` used to share one set of
connections: one deployment's Gmail, or its consent to Google, was used by the other, and a
disconnect in one ended it for both. Now each is given its own user id at its broker,
`dev-local-user:` and a random part, at its first start with that broker's key, and keeps it in its
database (the `brokered_identities` table, one row per broker), so it is the same after a restart
and on every replica. Only the name at the broker changes: threads, memory and everything else stay
with `dev-local-user`.

A deployment that already had connections under `dev-local-user` gets its own id too, at the same
start, and **connects each of its apps once more**. Neither broker can move a connection to another
user id: Composio's connected-account update takes no user id, and Arcade's user connections can
only be listed and deleted. Nor can either say which deployment made a connection under the shared
id, and before this change one deployment opening an app another had connected recorded that
account as its own. So at that start the deployment removes its own records of connections under
`dev-local-user` (its `composio_connections` rows for the active broker whose `user_id` is
`dev-local-user` and whose `vendor_user_id` is empty or `dev-local-user`, and the account list
cached for them in `brokered_accounts`), logs the apps it removed as
`single-user-connections-retired`, and asks the broker nothing. Each app then reads as not connected
and one Connect files it under the new id. The accounts themselves stay at the broker under
`dev-local-user`, because another XiongBao Work on the same key may still be using them. If this was the
only XiongBao Work on its key, remove them there: they are Composio's connected accounts for user id
`dev-local-user`, and Arcade's user connections for `user_id=dev-local-user`
(`GET /v1/admin/user_connections`).

A consent begun under `dev-local-user` before that start and finished after it is refused, and the
person is asked to press Connect again; nothing held under `dev-local-user` is confirmed or
withdrawn. A deployment that signs people in keeps filing each person under their own id. To see
the id in use, run `select provider, vendor_user_id from brokered_identities`; no row for the
active broker means the person's own id. That is also the `--user` to give
`bun run composio:smoke`.

**`SIGNIN_ALLOWED_EMAIL_DOMAINS` decides who may sign in**, as distinct from who is an
administrator once in. Matching is exact with no wildcards, so `example.com` admits neither
`sub.example.com` nor `evil-example.com`, and both sides go through the same IDNA normalisation, so
a rule may be written `@Example.COM.` or in punycode and still mean what it says. Two arrangements
are refused at start-up rather than documented and hoped for: a list that normalises to nothing,
which `@` and a stray `.` both produce, because it is a non-empty list no address can match; and a
list combined with a `MICROSOFT_OAUTH_TENANT_ID` that names no directory (`common`, `organizations`
or `consumers`), because there the address the list is checked against is one the signing-in tenant
writes for itself. A production deployment that names no domains and leaves the tenant multi-tenant
is warned rather than refused.

**`SIGNUP_MODE` decides who may become a new account.** It never concerns an account that exists
already: those sign in the same way in either mode, by password or by provider. Under `invite`, a
new account is created only for:

- somebody an administrator invited under Settings → Team management → People. An invitation names
  one address, works once and lasts seven days. A password sign-up has to present its code, and a
  provider sign-in has to arrive with that address verified;
- somebody a provider you run names: a registered OIDC or SAML connection, Okta, or Microsoft with
  `MICROSOFT_OAUTH_TENANT_ID` set to one directory. You decide there who has an account. Not where a
  directory is connected over SCIM; see below;
- an address the provider says is verified and that `SIGNIN_ALLOWED_EMAIL_DOMAINS` or
  `INITIAL_ADMIN_EMAILS` names, with the same exception for the domains;
- a 熊宝 account an administrator invited by its number. The account service names the number at
  sign-in, so another account holding the same link gets nowhere. A first 熊宝 sign-in without an
  invitation opens no account, in the browser or from the phone.

Where a directory is connected (`SCIM_BEARER_TOKEN` is set), it is the list of who belongs here, and
it creates their accounts itself. Somebody it does not have needs an invitation, even when they arrive
through the company's own sign-in or from an allowed domain. `INITIAL_ADMIN_EMAILS` still lets the first
administrator in, on an address the provider vouches for. Connecting a directory changes nothing for
people who already have an account.

An invitation is withdrawn for good when whoever sent it is suspended, removed or no longer an
administrator. Restoring that person does not bring it back.

Everybody else is refused by the server, whether they came through the page or called
`/api/auth/sign-up/email` themselves. That address answers the same whether or not the e-mail has an
account. A provider sign-in is different: somebody whose e-mail already has an account here, opened
another way, is told to sign in the original way. `open` admits anybody who can reach the sign-in page, and still honours
`SIGNIN_ALLOWED_EMAIL_DOMAINS`. A server that ran before this variable existed was open; it is closed
from the first start of a version that has it, unless you set `open`.

A deployment with password sign-in only has nobody to send the first invitation, so its first
administrator comes from the shell: `bun scripts/grant-admin.ts <email>` in the server prints a link
that registers that address as an administrator within one day. Where people sign in with a 熊宝
account, give the account's number instead of an address.

**`XIONGBAO_ORGANIZATION_AUTH_URL` names an authority, not a provider.** It must be an HTTPS XiongBao Work
origin, or HTTP on loopback, and a bare origin: a username, password, query, fragment or any path
other than `/` is refused at start-up. Naming one settles sign-in by itself, ahead of
`XIONGBAO_SINGLE_USER`.

**Any one provider turns sign-in on**, and several may be configured at once. Each provider's id and
secret must be set together, Okta additionally needs its issuer, and any of them requires
`BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` and `INITIAL_ADMIN_EMAILS`. Every incomplete combination is
refused at start-up rather than at somebody's first attempt to sign in.

`INITIAL_ADMIN_EMAILS` is required because nothing else grants the administrator role at first: an
address it names becomes an administrator at every sign-in and cannot be demoted from the People
screen, which is what guarantees a way back in. Everybody else's role is decided there instead. An
address that passed from one person to another counts only for the first of them (see SCIM
provisioning): when that person has left, name another address, or run
`bun scripts/grant-admin.ts <email>` in the server.

SAML and OpenID Connect providers are not configured here. They are registered while the deployment
runs, under Admin → Identity providers, and routed by email domain.

**Registering an OpenID Connect provider needs its endpoints in `TRUSTED_ORIGINS`.** Better Auth
fetches the discovery document and refuses any endpoint inside it that is not a trusted origin, which
is what stops a registration pointing the deployment at an address of somebody else's choosing. It is
every host in the document and not only the issuer, so a Google issuer also needs
`oauth2.googleapis.com` and `openidconnect.googleapis.com`; a typical Okta tenant serves all of them
from one host and needs only that. A registration refused this way names the host it objected to.

What is registered belongs to the deployment rather than to whoever registered it. Every
administrator sees the same list and can remove any of it, and a provider outlives the person who
added it. The client secret and any SAML signing material are encrypted at rest with
`KEY_ENCRYPTION_KEY`.

The redirect URI to register with each provider is `<BETTER_AUTH_URL>/api/auth/callback/<provider>`,
where `<provider>` is `google`, `microsoft` or `okta`.

`XIONGBAO_PUBLIC_URL` and `XIONGBAO_APP_URL` matter only for a connector each person connects their own account to, such as Google Drive.

`XIONGBAO_PUBLIC_URL` builds the redirect URI the vendor sends somebody back to after they consent, which has to match what an administrator registered with that vendor character for character — so it comes from configuration rather than from the incoming request. Most deployments never set it, because `BETTER_AUTH_URL` is already the same public address. With neither, the Plugins page says the deployment cannot complete a consent flow, and no account can be connected.

`XIONGBAO_APP_URL` is where the callback sends the person afterwards. It is a separate setting because the app and the API are separate addresses: locally the app is Vite on `3010` and the API is `3001`, so a relative redirect would land on the API, which serves no pages. A deployment serving both from one origin can leave it unset.

A [Composio](plugins/composio.md) app needs `XIONGBAO_APP_URL` and nothing else of the two: the consent lives at the broker, so no redirect URI of ours is registered anywhere, but the address Composio returns somebody to has to be absolute and this is where it comes from. Connecting a brokered account refuses where it resolves to nothing, rather than sending somebody to a consent screen with no way back.

### Company systems behind Microsoft Entra

A company MCP server protected by Entra can be reached as the signed-in person, so the system sees
the real person with only their access, never a shared service account. An admin adds it as a
server by URL and marks it with the system's Entra scope:

```http
POST /api/plugins/servers/custom
{ "id": "hr", "title": "HR", "url": "https://hr.example.com/mcp", "entraScope": "api://hr-api/.default" }
```

Each call then goes out with a token Entra issues for the person asking, through Microsoft's
on-behalf-of exchange (`requested_token_use=on_behalf_of`) with that scope. The token it exchanges
is the person's token to XiongBao Work's own API: the one their app sent, or, for work nobody is watching
(routines, check-ins), one XiongBao Work gets from their stored Microsoft sign-in. Tokens are reused until
a few minutes before they expire. A person who has not signed in with Microsoft, whose sign-in has
expired, or whose admin has not granted XiongBao Work access to the system or to XiongBao Work's own API is told
so in those words.
Marking a server this way needs Microsoft sign-in configured. Adding the same server again without
`entraScope` keeps the mark; send `"entraScope": null` to reach it on a token again. The server's
page under Plugins shows the mark and its scope.

**The scope is bound to the server's address.** A delegated token is only as safe as
the place it is sent, so a XiongBao Work admin cannot mark a server with just any scope:

- The deployment registers each company system in `MICROSOFT_OAUTH_OBO_RESOURCES`, as
  `<resource>=<host>` pairs separated by commas, for example
  `api://hr-api=hr.example.com,api://payroll=payroll.internal.example.com`. The resource is the
  scope less its last segment (`api://hr-api/.default` is `api://hr-api`). Unset, no server can be
  marked. A resource listed twice stops the server at start-up rather than one entry being ignored.
- A server can be marked with a scope only when the scope's resource is registered and the server's
  URL is `https:` at exactly the registered host (a subdomain is another host). Each call checks
  this again before any token is asked for, so withdrawing a registration stops it at once, and a
  marked row at a plain `http:` address is never sent a token.
- XiongBao Work's own API (its client id, `api://<client id>` and anything under it, and the resource of
  `MICROSOFT_OAUTH_API_SCOPE`) and Microsoft's first-party resources (Microsoft Graph, SharePoint,
  Exchange, Azure and the rest) are refused, whether as a scope or in the registration, where they
  stop the server at start-up. A bare permission such as `User.Read` means Graph to Entra and is
  refused too.
- `MICROSOFT_OAUTH_ALLOWED_CLIENTS` may not list XiongBao Work's own client id: tokens XiongBao Work mints on a
  person's behalf name it as `azp`, and listed, they could be replayed back into XiongBao Work.

Three more rules. A marked server cannot be moved to another address, nor
marked while moving: to move it, remove it and add it again; the check is repeated under the row
lock when the change is written, so two admins at once cannot get round it. On a Team Bot someone
else published, a marked server is the asker's own account: they get the consent card first, and it
is never reached as the Bot's owner. The consent is asked again, and a one-time consent spent, at
the moment the token is sent and against the same server row, so a server marked after the Bot
decided whose account to use is still asked about, and a call is never sent as anybody but the
person asking. A check-in reads only apps a person connected with their own
account, so it does not reach a marked server; routines do. What the person is told when it cannot
work is in Chinese.

The Microsoft refresh token a routine's token is minted from is Better Auth's sign-in record,
encrypted by Better Auth under `BETTER_AUTH_SECRET`, not a credential in XiongBao Work's own vault, so it
follows that secret's rotation rather than `KEY_ENCRYPTION_KEY`'s. Tokens Entra issues on a
person's behalf are kept in memory only.

**Apps can call XiongBao Work with an Entra token.** An app that signed somebody in with Entra asks for a
token to `MICROSOFT_OAUTH_API_SCOPE` and sends it as `Authorization: Bearer <token>` on any API or
agent request. It is checked against the directory's published keys, its issuer (the directory
`MICROSOFT_OAUTH_TENANT_ID` names, so this needs the GUID rather than `common`), its audience
(XiongBao Work's client id or the scope's `api://` identifier) and its expiry, and the request runs as
that person exactly as a signed-in browser does. Somebody XiongBao Work has not seen before is signed in
the way Microsoft sign-in signs them in, under the same SSO, domain and removal rules.

**Only the apps you list can do this.** Entra issues a token for XiongBao Work's API to any app that a
person or an admin consents to, including other companies' multi-tenant apps if your tenant lets
people consent to apps themselves. So XiongBao Work also checks the token's `azp` claim, the client id of
the app the token was issued to, against `MICROSOFT_OAUTH_ALLOWED_CLIENTS`. A token from any other
app is refused, and the server logs `entra-token-client-not-allowed` with that app's client id.
With the setting unset, no app can call in. Routines and check-ins still reach marked servers from
each person's stored Microsoft sign-in.

**Routines need a browser sign-in once.** A token from a person's app lasts 60 to 90 minutes and
is kept in memory only, so it can't stand in for them later. Work nobody is watching (routines,
check-ins) uses their stored Microsoft sign-in, which only signing in to XiongBao Work in the browser
with Microsoft creates. Someone who has only ever used XiongBao Work through an app is asked to do that
once, in the message their routine leaves.

In Entra, on XiongBao Work's app registration:

1. **Expose an API** (an Application ID URI such as `api://<client id>` and a delegated scope such
   as `access_as_user`), and set `requestedAccessTokenVersion` to `2` in the manifest so its tokens
   name the directory's v2.0 issuer. Then add that scope to the registration's own API permissions
   (under My APIs) and grant admin consent: XiongBao Work asks Entra for a token to its own API from each
   person's stored sign-in, and without the consent Entra refuses with `AADSTS65001`.
2. **Add a delegated API permission for each company system** to XiongBao Work's app registration, and
   grant admin consent.
3. **Let the company's apps request tokens for XiongBao Work's API**: add them as authorized client
   applications of the scope from step 1, or have them request it with consent.
4. **List those apps' client ids in `MICROSOFT_OAUTH_ALLOWED_CLIENTS`.** Step 3 decides which apps
   Entra issues tokens to. This setting decides which of those tokens XiongBao Work takes.

### SCIM provisioning

A directory such as Okta or Entra ID can create, update and remove people through SCIM 2.0 at
`<BETTER_AUTH_URL>/api/auth/scim/v2`. It is off while `SCIM_BEARER_TOKEN` is unset.

| Variable                 | Meaning                                                                                                     |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `SCIM_BEARER_TOKEN`      | The token the directory sends as a bearer token. Setting it switches SCIM on.                              |
| `SCIM_BEARER_TOKEN_NEXT` | Optional second token accepted beside the first, so the directory can move to a new one before the old one is removed. |
| `SCIM_CONNECTION_ID`     | The name of the directory connection. Defaults to `directory`. Do not change it once a directory is connected; see below. |
| `SCIM_SIGN_IN_PROVIDER`  | Which company sign-in the directory's people use: `okta`, `microsoft`, or the id a SAML or OIDC provider was registered under. Needed for anybody the directory creates to sign in. |

Under `SIGNUP_MODE=invite`, connecting a directory also closes the company sign-in to people the
directory does not have, unless an administrator invited them. While single sign-on is required there
are no invitations, so the directory is the only way in. Give it everybody who should get in before you
set the token.

A person the directory creates gets the `user` role, or `admin` when their address is in
`INITIAL_ADMIN_EMAILS`, and still signs in through the company's identity provider: SCIM creates no
password. Their directory groups become their XiongBao Work groups, which per-group capability switches
and network policies read. Deactivating or deleting someone in the directory ends their sessions,
deny-lists the address, retires the connector credentials they granted and their linked accounts
(see Linked accounts), and stops their Bots' computers. Reactivating them lifts a deny-list entry
SCIM wrote, never one an administrator wrote. When the directory changes someone's address, a
deny-list entry moves to the new address with them, whoever wrote it.

An administrator, the directory and a person's 熊宝 account each take access away and give it back on
their own: nobody is let in while one of them still has that person out. Restoring somebody in
XiongBao Work therefore does nothing while the directory has them deactivated, and the member list says
so. An administrator can let them in again once the directory reactivates or deletes them, or SCIM is
off.

A directory group can have up to 1,000 people directly in it. A larger one is refused with `400`: split it
in the directory. Up to v0.2.28 the most was 100, and people in several groups could be missing from one of
them here, or keep one that was deleted. An upgrade does not correct that by itself. Afterwards, look for
who is out of step with the directory, as the owner of the database:

```sql
SELECT u.id, u.email,
       ARRAY(SELECT unnest(d.groups) EXCEPT SELECT unnest(u.groups)) AS missing,
       ARRAY(SELECT unnest(u.groups) EXCEPT SELECT unnest(d.groups)) AS left_over
  FROM users u JOIN (
    SELECT s.user_id, array_remove(array_agg(g.display_name) FILTER (WHERE s.active), NULL) AS groups
      FROM scim_users s
      LEFT JOIN scim_group_members m ON m.scim_user_id = s.id
      LEFT JOIN scim_groups g ON g.id = m.group_id
     GROUP BY s.user_id
  ) d ON d.user_id = u.id
 WHERE NOT (coalesce(u.groups, '{}') @> coalesce(d.groups, '{}')
        AND coalesce(d.groups, '{}') @> coalesce(u.groups, '{}'));
```

Have the directory push the groups under `missing` again. Look at `left_over` before you clear anything: a
group an administrator gave the person by hand is listed there too, and is on the audit trail as
`member.groups_updated`. To clear one the directory deleted, have it push the person again in full.

Every push that covers a person replaces all their groups with the directory's. Note the groups set by hand
first, for `missing` as well, and set them again afterwards: as an administrator, `PUT` everything the
person should have to `/api/admin/enterprise/members/<user id>/groups`, as `{"groups": ["…"]}`.

**The address somebody had before** opens no new account, whether that person is still here or not.
Google or GitHub may go on vouching for an old address as theirs, and an account opened with it would
have nothing to do with the one the company has stopped. The sign-in is refused with
`address_not_accepted`, which says to ask an admin and not whose the address was, and is on the audit
trail as `session.refused`.

- The company can give the address to somebody new. The directory creates them, and they get an account of
  their own with nothing of the other person's. Until it has, their sign-in is refused, the company's own
  included.
- Without a directory, an administrator sends them an invitation, and they open its link and sign up with a
  password. The link is what counts: a Google or GitHub sign-in at that address is refused even while an
  invitation for it is open, because the other person may still have it there.
- A sign-in that is not the company's own (Okta, Microsoft with a single tenant, or a registered provider)
  is not joined to an account whose address was another person's, and is refused with `account_not_linked`.
- An address in `INITIAL_ADMIN_EMAILS` makes nobody an administrator but the first person to have it, and
  only while they have it. Somebody given it later starts as a `user`: make them an administrator on the
  People page, or with `scripts/grant-admin.ts` when there is nobody left to do it. The way past required
  single sign-on still goes by the address alone, so take it off the list as well.
- Somebody who gets their own old address back has everything they had. Only when it was another
  person's in between is a new Google or GitHub sign-in not joined to their account.
- To open an address again without the directory, delete its rows as the owner of the database:
  `DELETE FROM former_addresses WHERE email = 'ana@example.com';`, in lower case. Make sure first that
  nobody else can still sign in anywhere with that address.

Old addresses are in the table `former_addresses`, kept by a trigger from migration `0020` on. For a
change made before that, the migration takes what the audit trail shows: an address somebody signed in
with, or was created, removed or changed under, and who had it first when it was more than one person's. A
change that left nothing there, or that is older than `AUDIT_RETENTION_DAYS`, is not known, and that old
address still opens an account.

An account opened with an old address before the upgrade goes on working, administrator or not, because it
may be a newcomer's. After upgrading, look at who has an address that was another person's, as the owner
of the database, and remove whoever should not be there on the People page:

```sql
SELECT u.id, u.email, u.created_at, EXISTS (
    SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role = 'admin') AS admin
  FROM users u JOIN former_addresses f ON f.email = lower(btrim(u.email)) AND f.user_id <> u.id;
```

An old address is kept as long as the account it belonged to, also when that account is removed or closed
by its own person, and goes when the row in `users` is deleted. Count it when somebody asks for their data
to be erased. Overwriting the address in `users` instead records the overwritten one here: delete that
row too.

**Before you connect a directory:**

- Have a second administrator, best one the directory does not manage. The directory can deactivate the
  only administrator, and nothing here prevents that or warns of it. To get back in, reactivate them there,
  or put a colleague's address in `INITIAL_ADMIN_EMAILS` and restart: that colleague is an administrator
  from their next sign-in.
- Set up that company's sign-in only once. If the same Okta is in the environment and registered on the
  admin screen too, the directory goes by the one `SCIM_SIGN_IN_PROVIDER` names. Somebody who last signed
  in through the other one, and whose address here is not the directory's, is not recognised, and stays
  signed in when the directory deactivates them.
- Settle on `SCIM_CONNECTION_ID`. Under another name the directory counts as another one, and the people of
  the first still count as active: it is told that somebody was deactivated while they stay signed in. If the
  name was changed already, remove people here as well when they leave.
- Settle on the provider's issuer. If it changes, for example because Okta moves to your own domain, people
  who signed in before are refused although their id is the same.

**The directory and the sign-in have to call a person by the same id.** The first time somebody the
directory created signs in, they are matched by the `externalId` the directory sent, never by their
address: an address can pass to somebody else, and any provider can claim one. So `externalId` has to
be the id the sign-in carries, and an id with an `@` in it is not accepted as one. The id is taken only
from the sign-in `SCIM_SIGN_IN_PROVIDER` names, because another company's provider can put any value in
it. That is never guessed, even with a single company sign-in: unset, everybody the directory creates is
refused.

| Company sign-in                                  | `externalId` has to equal                                                                 |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Okta, or another OIDC provider                   | The ID token's `sub`. Okta uses its own user id for both.                                 |
| Microsoft Entra, by OIDC                         | The person's object id. In the provisioning mappings, map `objectId` to `externalId`; the mapping Entra starts with sends the mail nickname. |
| SAML                                             | The `NameID`. In Entra, set the unique user identifier to `user.objectid` as well.        |

Change these before the directory sends its first people, or have it send them again afterwards. The same
id stops somebody the directory deactivates, whichever address they arrive with, and with a Microsoft token
from another app too. Google,
GitHub and Microsoft open to every tenant (`common`, `organizations`, `consumers`) are nobody's
directory, and do not let its people in.

**People who were here before the directory.** When the directory sends somebody who has an account
already, it takes that account over instead of making a second one, on the same proof: they have signed in
through the sign-in `SCIM_SIGN_IN_PROVIDER` names, and it carried the `externalId` the directory sends. From
then on deactivating them there stops them here, and their XiongBao Work groups are the directory's: groups
an administrator had set by hand are replaced. Their address stays the one they have, and somebody an
administrator removed stays out. Whoever left and comes back under the same id gets their account back the
same way. Somebody deleted there whom an administrator restores here signs in again with the id the
directory had for them, also if they never had before.

Set `SCIM_SIGN_IN_PROVIDER` before the directory is connected. Until it is set the directory recognises
nobody, and makes a second person of whoever has an account here under another address. Once it is set, what
the directory next says of that person holds for both: deactivating or deleting them ends the sessions of
the account they use and deny-lists its address too. After a deletion an administrator has to restore both
addresses. These are left for an administrator:

- Somebody deactivated or deleted there before the setting cannot sign in again, but stays signed in where
  they were. Remove them here to end that.
- If the directory gives that person another `externalId`, or the setting is changed, while they are
  deactivated, reactivating them restores only the directory's own person. Restore the other address here.
- If the directory gives that person another `externalId` before it deactivates them, or in the same request,
  the account they use stays open. Remove them here when they leave.
- If a registered sign-in was removed and added again under another name, somebody who has not signed in
  since is not found by it. Remove them here when they leave.
- With Microsoft Entra registered by OIDC, a deactivation or reactivation finds the account they use only
  while its address is one the directory has for them. A deletion finds it by the id.

Somebody who came back under a new id and signs in to one account with both is stopped by the directory
when it has neither id active. Until then other systems are reached as the id that still is, never as the
one it stopped.

Where nothing shows that, the directory is answered with `409`, the account is left as it is, and
`person.provision_refused` is on the audit trail (once a day for an address, because directories keep
asking). The directory cannot stop such an account when its person leaves: an administrator has to remove
them. It is what happens to somebody who has only a password, or signs in with GitHub or Google, or comes
back under a new id. Sharing an address is not proof. Somebody who signs in once through the company
sign-in, and has it added to their account, is taken over the next time the directory asks.

**Confirming somebody by hand.** Those people are listed on the People page, under "目录认不出的人", for
administrators only. An administrator opens them one at a time, compares what the directory sent with the
account that has the address and what opens it, a 熊宝 account included, and says whether it is the same
person, how they checked (in person, against the HR record, or through a contact they already had) and what
they found. There is no way to confirm several at once, and an address or a name in common is not among the
ways to check.

- **The same person** takes nothing over by itself. The directory takes the account over the next time
  it sends that person, under that id and no other. Entra tries again by itself; in Okta somebody has to
  retry the person. The answer stops counting after 7 days, when what the directory says about the
  person changes (address, name, title, department, employee number), when another account has the
  address, or when whoever gave it stops being an administrator here: they lose the role or their
  access, or, where only 熊宝 accounts can sign in, theirs is disabled. That holds for an answer they are
  giving at that very moment too. It does not count again when that is undone. The person is then listed
  to be answered again.
- **Not the same person** keeps the directory off that account, and refuses that person's company
  sign-in to it. Two people have had its address then, so no new sign-in joins the account by that
  address any more, GitHub's and Google's included. Those already on it go on working. If theirs was
  joined to it already, they were in, so it is taken off with whatever was set up on the account
  from that moment on: other sign-ins (unless the account has no older one: then those stay, and the
  page says to go through them with the owner), the 熊宝 account, paired computers, chat accounts and
  other places Bots answer in, and linked outside accounts, which have to be connected again.
  Invitations sent from the account since then that nobody has used stop working. What was arranged
  by a 熊宝 account that is taken off this way stops too, as when that account is disabled: routines
  and goals are paused and approvals not carried out yet are asked again, for the owner to look at.
  Codes nobody has used yet are void, phones registered since get no more notifications until those
  are switched on again, and everybody signed in to the account is signed out (signing in works
  again a few seconds later). Nobody can tell which of these were the owner's own, so the owner
  signs in as before and sets theirs up again, except for the other sign-ins; what was there before
  stays. The trail lists what was disconnected. What was made in the account meanwhile (Bots,
  routines, app connections, files, people who came in on an invitation) is left for the owner to
  look through. Without such a sign-in on the account nothing is taken off, a 熊宝 account included.
  That is also so when the account has a company sign-in with another id than the directory sent,
  which then goes on opening it. The page says so. If that one is theirs, correct the `externalId`
  mapping, and answer once the directory has sent them again.

  All of that goes on holding for that account when the directory moves the person to another address. Give
  them another address in the directory; they get an account of their own. Nobody can say this of their own
  account: another administrator has to. Where only 熊宝 accounts can sign in, an owner who lost theirs this
  way has no way in to bind it again: [phone-tasks.md](phone-tasks.md) says under "只留熊宝账号登录" how to
  go back to the usual sign-ins for that.

An answer can be taken back until the directory has acted on it, and has to be before another one is
given. Somebody nobody has answered for drops off the list when the directory has not sent them for 30
days, and is back when it does. Somebody the directory sends without a usable `externalId` cannot be listed:
the audit trail says so, and the mapping has to be corrected first.

The same goes for an entry the directory already has. Okta looks for one with the same user name before
it adds somebody, and never deletes one, so somebody new can be given the entry, and with it the
account, of whoever had the address before. So a person who is out keeps the id they had there when they
left. When the directory says that somebody with another id is active in their place, that is answered
with 409 and listed for an administrator, unless the account's own company sign-in shows the new id.
With no usable id it is answered with 409 too, and as above cannot be listed. It makes no difference who
took their access away, whether that was while an older version of xiongbao was running, or whether the
deny list was restored from a backup. If an older version let such a change through, the person is
stopped again and listed when this version starts. An administrator can let them back in from the People
page, but that does not say whose entry it is: the company sign-in stays shut to them until somebody has
been confirmed. The directory believes that it is done with them, so once they are confirmed it has to be
made to send them again (Okta: force a sync; Entra: provision on demand). For somebody else, change the
user name as well as the address there.

It also makes no difference whether the directory stopped them first, or had them active again in
between. Whoever the new id is could sign in to the account through the company, so once anybody has
signed in to it, the entry gets another id only when the account's own company sign-in shows that id or
an administrator confirms that it is the same person. Until then the directory is answered with 409 and
nothing else in that request is done, unless it deactivates them, which always goes through; whoever
uses the account goes on using it. That includes somebody who has left and whom the directory had
active again before it gave their entry away: the account is open to them until the directory
deactivates them again or an administrator removes them. The page says so.

Correcting the `externalId` mapping needs nobody for people who have never signed in, and none for
those whose company sign-in carries the corrected id: set `SCIM_SIGN_IN_PROVIDER` first. Everybody else
is confirmed one by one. That is also so when the company moves to another identity provider and its
directory takes over the entries of the old one. If an older version let such a change through, the new
id opens nothing here and is listed when this version starts, and nobody is stopped. Once they are
confirmed, make the directory send them again, or restart the server.

Confirming who somebody is lifts no ban. Somebody an administrator removed stays out until an
administrator lets them in again. Somebody the directory itself had stopped comes back only when the
directory takes the account over and says they are active. When the directory sends somebody as a new
entry and still has the account under an older one, they cannot be confirmed until the older entry is
deleted there. Each answer is on the audit trail with the administrator's name, how they checked and
their note, as `person.directory_confirmed`, `person.directory_declined` or `person.directory_reopened`,
and `person.provisioned` names who confirmed it.

A company sign-in that uses an address the directory manages without proving to be that person is refused
with `directory_person_not_matched`, and one for somebody deactivated or deleted there with
`directory_person_inactive`. Each is on the audit trail as `session.refused`, with what did not match. With
GitHub or Google the first usually reads `account_not_linked`, and is not on the trail. With SCIM on, a
registered OIDC provider also has to return an ID token.

A directory group can have up to 1,000 people directly in it. A larger one is refused with `400`: split it
in the directory. Up to v0.2.28 the most was 100, and people in several groups could be missing from one of
them here, or keep one that was deleted. An upgrade does not correct that by itself. Afterwards, look for
who is out of step with the directory, as the owner of the database:

```sql
SELECT u.id, u.email,
       ARRAY(SELECT unnest(d.groups) EXCEPT SELECT unnest(u.groups)) AS missing,
       ARRAY(SELECT unnest(u.groups) EXCEPT SELECT unnest(d.groups)) AS left_over
  FROM users u JOIN (
    SELECT s.user_id, array_remove(array_agg(g.display_name) FILTER (WHERE s.active), NULL) AS groups
      FROM scim_users s
      LEFT JOIN scim_group_members m ON m.scim_user_id = s.id
      LEFT JOIN scim_groups g ON g.id = m.group_id
     GROUP BY s.user_id
  ) d ON d.user_id = u.id
 WHERE NOT (coalesce(u.groups, '{}') @> coalesce(d.groups, '{}')
        AND coalesce(d.groups, '{}') @> coalesce(u.groups, '{}'));
```

Have the directory push the groups under `missing` again. For one under `left_over`, have it push the
person again in full, or add them to any group.

**The address somebody had before** opens no new account, whether that person is still here or not.
Google or GitHub may go on vouching for an old address as theirs, and an account opened with it would
have nothing to do with the one the company has stopped. The sign-in is refused with
`address_not_accepted`, which says to ask an admin and not whose the address was, and is on the audit
trail as `session.refused`.

- The company can give the address to somebody new. The directory creates them, and they get an account of
  their own with nothing of the other person's. Until it has, their sign-in is refused, the company's own
  included.
- Without a directory, an administrator sends them an invitation, and they open its link and sign up with a
  password. The link is what counts: a Google or GitHub sign-in at that address is refused even while an
  invitation for it is open, because the other person may still have it there.
- A sign-in that is not the company's own (Okta, Microsoft with a single tenant, or a registered provider)
  is not joined to an account whose address was another person's, and is refused with `account_not_linked`.
- An address in `INITIAL_ADMIN_EMAILS` makes nobody an administrator but the first person to have it, and
  only while they have it. Somebody given it later starts as a `user`: make them an administrator on the
  People page, or with `scripts/grant-admin.ts` when there is nobody left to do it. The way past required
  single sign-on still goes by the address alone, so take it off the list as well.
- Somebody who gets their own old address back has everything they had. Only when it was another
  person's in between is a new Google or GitHub sign-in not joined to their account.
- To open an address again without the directory, delete its rows as the owner of the database:
  `DELETE FROM former_addresses WHERE email = 'ana@example.com';`, in lower case. Make sure first that
  nobody else can still sign in anywhere with that address.

Old addresses are in the table `former_addresses`, kept by a trigger from migration `0020` on. For a
change made before that, the migration takes what the audit trail shows: an address somebody signed in
with, or was created, removed or changed under, and who had it first when it was more than one person's. A
change that left nothing there, or that is older than `AUDIT_RETENTION_DAYS`, is not known, and that old
address still opens an account.

An account opened with an old address before the upgrade goes on working, administrator or not, because it
may be a newcomer's. After upgrading, look at who has an address that was another person's, as the owner
of the database, and remove whoever should not be there on the People page:

```sql
SELECT u.id, u.email, u.created_at, EXISTS (
    SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role = 'admin') AS admin
  FROM users u JOIN former_addresses f ON f.email = lower(btrim(u.email)) AND f.user_id <> u.id;
```

An old address is kept as long as the account it belonged to, also when that account is removed or closed
by its own person, and goes when the row in `users` is deleted. Count it when somebody asks for their data
to be erased. Overwriting the address in `users` instead records the overwritten one here: delete that
row too.

## One Bot handing work to another

| Variable                   | Meaning                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `BOT_HANDOFF_MAX_DEPTH`    | How many Bots deep a chain may go. `0` switches the capability off entirely. Default `1`.    |
| `BOT_HANDOFF_MAX_PER_RUN`  | How many other Bots one run may address. Default `3`.                                        |

Both refuse rather than truncate, and both are refused at start-up if they are not whole numbers of
zero or more: a deployment that typed `two` and silently got the default would believe it had set a
cap.

Which Bots may address which is a grant, not a variable, and no Bot may address any other until one
is made. It is made on the Bot's own page: open it from **Bots**, choose **Skills and access**, and switch on each Bot under
**Bots it may ask**. The pair is directional: that list is who this Bot may ask, not who may ask it,
so letting them ask each other is two switches. Only an administrator may change it; anyone who can
see the Bot can read it.

With both caps above at zero the screen says the capability is switched off, because a grant made
then is a row nothing will read.

## Slack and Microsoft Teams (OpenTag pairing)

XiongBao Work reaches people in Slack and Teams through the OpenTag project,
the open-source Channels SDK front. OpenTag calls XiongBao Work as its AG-UI agent; XiongBao Work does not hold a
Slack app of its own.

| Variable                        | Meaning                                                                                                                                                                           |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENTAG_SHARED_SECRET`         | Enables the pairing. At least 32 characters. OpenTag must send `Authorization: Bearer <secret>` (its `AGENT_AUTH_HEADER`), and XiongBao Work sends the same header on proactive posts. |
| `OPENTAG_URL`                   | OpenTag's base URL, for messages sent when no Slack turn is open (replies after an approval, responsibility progress, questions). Without it those sends fail visibly in the outbox, and Slack triggers are refused because channel membership cannot be checked. |
| `OPENTAG_BOT_ICON_URL_TEMPLATE` | Optional `https` PNG URL with `{seed}` (the Bot's avatar seed) or `{agentId}`, used as the Bot's Slack icon on proactive posts.                                                    |

Point OpenTag's `AGENT_URL` at `<public URL>/api/delivery/webhooks/opentag/agent`. A person links
their Slack or Teams identity from a Bot's page, under **Reaching you**: XiongBao Work shows a one-time `link <code>` message,
valid for ten minutes, which they send to the OpenTag app in a direct message. On Slack, a code posted
in a shared channel is cancelled, because whoever sends it first is linked to that Bot. After that, only that person's messages
reach their chosen Bot, in their own XiongBao Work conversation, with governance, approvals and audit on
every turn. Anyone unlinked is told how to link and nothing runs. Approval requests appear
as OpenTag approval cards (allow once, always allow, cancel) and are decided through the approvals
service as the linked owner; a reply to a Bot's question answers that question.

The former direct Slack settings (`SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_BOT_TOKEN`,
`SLACK_TEAM_ID`, `SLACK_SIGNING_SECRET`) are refused at start-up; unset them.

SMS through Twilio honours Advanced Opt-Out: `STOP` (and Twilio's other opt-out keywords) marks the
number opted out, later messages show `opted_out` in the delivery history instead of being sent, and
`START` resumes. Twilio sends the confirmation reply itself, so XiongBao Work does not.

## Linked accounts

XiongBao Work keeps a record of a person's accounts at outside providers, such as their GitHub account
or their Slack user. Each provider is a row on `/settings/connections/apps`, beside the apps, listed when the
person has linked it or this deployment can link it. The row opens the provider's own page
(`/settings/connections/apps/github`, `/settings/connections/apps/slack`), whose **Your account** section shows the link with a
**Disconnect** button, or **Connect** where it can be linked. GitHub's page also lists the
repositories whose events can start a responsibility, and links to a Composio GitHub app where one is
enabled, which is then left out of the list so GitHub appears once. Disconnecting removes the link and revokes
XiongBao Work's stored copy of any token kept with it, and is audited. For GitHub, the grant itself stays
at GitHub until the person revokes it under GitHub, Settings, Applications.

See "Linking Slack and GitHub accounts" below for setting up each provider. An integration proves an
account in one of two ways: by the provider's own sign-in, or by a one-time code that XiongBao Work issues
to the signed-in person and that they send from their chat account. Whoever sends the code gets that
chat account linked to the person it was issued to, so treat it like a password and do not share it.
It is valid for ten minutes and works once, and issuing a new code for the same provider invalidates
the earlier one. An outside account links to one XiongBao Work user at most. Linking a new account at a
provider and workspace replaces the person's earlier link there and revokes its token.

Removing a person, whether an administrator does it or a SCIM deactivation does, retires their
links. Their unused link codes are deleted, any token stored with a link is revoked, and each link is
marked as needing reconnection. The links are kept, not deleted, so the outside account still
resolves to the removed person and is refused rather than treated as an unlinked guest. Each retired
link is recorded in the audit trail.

### Linking Slack and GitHub accounts

Slack is offered only where the OpenTag Slack webhook is set up (the pairing above, so
`OPENTAG_SHARED_SECRET` must be set) and the server can redeem identity codes. The person clicks
**Connect** on Slack's page, which shows a message of the form `link <code>`, and sends it to the
XiongBao Work app in a direct message within ten minutes. A code sent in a channel is refused and stays
valid until it expires. Teams cannot be linked this way.

GitHub uses a GitHub App. Create one under GitHub Settings, Developer settings, GitHub Apps, and set:

- The callback URL to `<public URL>/api/identity/github/callback`, where the public URL is
  `XIONGBAO_PUBLIC_URL` or, if that is unset, `BETTER_AUTH_URL`. With neither set, the server
  refuses to start when `GITHUB_APP_CLIENT_ID` is present.
- "Expire user authorization tokens" on. A webhook is not required for linking.
- A client secret, generated on the App's page.

Then set `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_CLIENT_SECRET`; set both or neither. People
then use **Connect** on GitHub's page while signed in to XiongBao Work in the same browser. The GitHub
user token is stored encrypted with the link.

After GitHub, the browser is sent back to GitHub's page under Connections, at `XIONGBAO_APP_URL`, else the first `TRUSTED_ORIGINS` entry,
else the public URL. Set `XIONGBAO_APP_URL` when the app and the server are on different origins, as
in local development (app on `3010`, server on `3001`); one origin needs nothing.

Reachability codes and account-link codes look alike, and Reachability's are checked first. A
Reachability `link <code>` binds a conversation for delivery and is not recorded as a linked
account; a `link <code>` from Slack's page under Connections links the Slack user.

## Text messages and push notifications

A provider is switched on by setting its variables and is off while none of them are set. Setting
some of a provider's variables and not all of them stops the server at start-up with
`Delivery configuration is incomplete:` and the names that are missing.

| Variable                    | Meaning                                                                                                                                                                                                                                            |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DELIVERY_PUBLIC_URL`       | The public origin providers call back on, such as a tunnel or an ingress. Twilio signs each request over the URL it was given, so this has to be the address Twilio was configured with. Unset, XiongBao Work uses `XIONGBAO_PUBLIC_URL`, then `BETTER_AUTH_URL`. It must be an `http(s)` URL or the server does not start. |
| `TWILIO_ACCOUNT_SID`        | Twilio account SID. One of the four SMS settings, which are set together.                                                                                                                                                                          |
| `TWILIO_AUTH_TOKEN`         | Twilio auth token. Used to send and to check the signature on every request Twilio makes.                                                                                                                                                         |
| `TWILIO_VERIFY_SERVICE_SID` | The Twilio Verify service that texts the code a person enters under a Bot's **Reaching you** to confirm their number.                                                                                                                            |
| `TWILIO_FROM_NUMBER`        | The Twilio number XiongBao Work sends from.                                                                                                                                                                                                              |
| `EXPO_PROJECT_ID`           | The native app's EAS project id, a UUID. Switches on push notifications and sign-in from the native app (without it, the server does not trust the app's `xiongbao://` sign-in redirect). A device registers only when the app reports this same project id; any other value is refused. A value that is not a UUID stops the server at start-up.                  |
| `EXPO_ACCESS_TOKEN`         | Optional. Sent as `Authorization: Bearer` on every request to Expo's push service; without it those requests carry no token.                                                                                                                       |

With SMS on, point the Twilio number's incoming-message webhook at
`<DELIVERY_PUBLIC_URL>/api/delivery/webhooks/sms`. XiongBao Work passes
`<DELIVERY_PUBLIC_URL>/api/delivery/webhooks/sms/status` to Twilio as the status callback on each
message it sends.

The native app in `mobile/` reads two variables of its own when it is built, from `mobile/.env`:
`EXPO_PUBLIC_SERVER_URL`, the deployment's public URL (required, `https` outside development, no
credentials or query string), and `EXPO_PUBLIC_EAS_PROJECT_ID`, the same project id as
`EXPO_PROJECT_ID` above.

## Inbound email triggers

An email trigger gets its own address, `trigger-<triggerId>@<XIONGBAO_INBOUND_EMAIL_DOMAIN>`. Mail
reaches XiongBao Work through Amazon SES receiving: a receipt rule for the whole domain publishes to an
SNS topic, and that topic has an HTTPS subscription to `<public URL>/api/events/email/sns`. XiongBao Work
checks each SNS message's AWS signature and refuses any topic not listed, because a valid signature
proves AWS sent the message, not that the topic is yours. It confirms the subscription itself when
SNS asks.

| Variable                               | Meaning                                                                                       |
| -------------------------------------- | --------------------------------------------------------------------------------------------- |
| `XIONGBAO_INBOUND_EMAIL_DOMAIN`         | The domain the receipt rule covers, such as `in.example.com`.                                 |
| `XIONGBAO_INBOUND_EMAIL_SNS_TOPIC_ARNS` | Comma-separated ARNs of the SNS topics allowed to deliver mail.                               |

Both are needed. With either missing, the email route is not mounted, and an email trigger has no
address: its page and the Bot both say inbound email is not configured on this deployment.

## Memory sources and check-ins

| Variable                                 | Meaning                                                                                       |
| ---------------------------------------- | --------------------------------------------------------------------------------------------- |
| `XIONGBAO_MEMORY_SOURCE_DEFAULTS`         | `false` or `0` stops XiongBao Work making each app a person connected into a memory source for the Bots they talk to. On otherwise. Existing sources are left as they are. |
| `XIONGBAO_PROACTIVE_DEFAULTS`             | `true` or `1` switches on an hourly check-in on everything a Bot can read the first time a person talks to it alone, as XiongBao Work did before. Off otherwise: a Bot offers a check-in on one thing in the conversation, and it runs only once the person accepts. Existing settings are left as they are. |

## OpenTelemetry export

Every audit row is also sent as an OTLP log record over HTTP, so a SIEM or an OpenTelemetry
Collector receives the same events the **Audit** page shows, as they happen. Each record carries
`xiongbao.surface`: `bot`, `identity` or `control_plane`. Export never stops a request: when the
collector cannot be reached, records are dropped after the SDK's retries, and the row in PostgreSQL
is still the record.

| Variable                           | Meaning                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | Where log records go, used exactly as written. Takes precedence over the next one.                    |
| `OTEL_EXPORTER_OTLP_ENDPOINT`      | Collector base URL; XiongBao Work appends `/v1/logs`. Setting either endpoint switches export on.           |
| `OTEL_EXPORTER_OTLP_LOGS_HEADERS`  | Headers for the logs endpoint, as `key=value` pairs separated by commas (for a collector's API key).  |
| `OTEL_EXPORTER_OTLP_HEADERS`       | The same, used when `OTEL_EXPORTER_OTLP_LOGS_HEADERS` is unset.                                        |
| `OTEL_SERVICE_NAME`                | The `service.name` on every record. Defaults to `xiongbao`.                                             |
| `XIONGBAO_OTEL_EXPORT`              | `off` turns export off while an endpoint is still set.                                                 |

## Computer and supervisor

| Variable                             | Meaning                                                                                   |
| ------------------------------------ | ----------------------------------------------------------------------------------------- |
| `AGENT_COMPUTER_URL`                 | Shared computer URL. If absent, computer routes are not mounted.                          |
| `COMPUTER_TOKEN`                     | Secret every computer request must present. The computer refuses to start without it. The shared computer holds it as it is. A computer the supervisor or a Sandbox makes for one person or one isolated Bot is given its own token instead, derived from this one and whose computer it is, so a Bot that reads its computer's token cannot open anybody else's. |
| `COMPUTER_MAX_BROWSERS`              | How many Bots may hold a running browser at once. `8` by default; the least recently used is closed past it. |
| `COMPUTER_SEPARATE_WORKSPACES`       | `on` gives each Bot its own folder of files on a computer many Bots share, with its shell starting there. On for Helm's `shared` computer and the docker-compose `agent-computer`; off elsewhere. Files saved before it was on stay at the root of the volume. Commands can still read other folders: use `computers.mode: sandbox` to keep people apart. |
| `COMPUTER_BROWSER_IDLE_MS`           | How long an untouched browser is kept. 30 minutes by default; `0` keeps them resident. |
| `COMPUTER_MEMORY_HIGH_PERCENT`       | At what share of its memory limit a computer starts closing browsers nobody is using, least recently used first and one at a time, until it is ten points under that share (75% at the default). `85` by default; `0` switches it off. Memory is the container's working set, as the kubelet reads it (usage less the inactive page cache), checked before every launch and every minute, one pass at a time however many launches arrive together. It is a check, not a guarantee: a page that grows between two checks can still run the container out of memory. A container with no limit is measured against the machine's memory; a computer outside a container (the local Chrome helper) closes nothing for memory. Never closed for memory: the browser being launched, the most recently used one, any used in the last minute, and a Bot's whose wheel a person holds or has been asked to take. In the all-in-one image the share counts the database and the API server as well as the browsers, on purpose: the kernel's out-of-memory kill counts them too and can take the database down, and closing a browser first is how the database is protected. Each close logs `computer-browser-closed-for-memory` with the working set and the limit in bytes. |
| `COMPUTER_TAB_IDLE_MS`               | How long a Bot's background tab may sit untouched before it is closed. 10 minutes by default; `0` keeps them. A Bot is always on its newest page, so an older tab (the page a sign-in popup opened from, a link opened in a new tab) is one it cannot go back to. Navigating, being acted on, or being in front counts as use. Never closed: the page the Bot is on, and any tab of a Bot whose wheel a person holds. |
| `COMPUTER_PERSON_ID`                 | The one person a computer carries every Bot of, as the supervisor and a Sandbox start one per person and the personal edition starts its one computer (`personal`). The computer itself no longer acts on it. |
| `COMPUTER_BROWSER_BACKEND`           | `managed` by default (full bundled Chromium); `local-chrome` opts into installed Chrome with dedicated profiles and a loopback API. |
| `COMPUTER_BROWSER_MODE`              | Managed defaults to `headed` on Linux, which is every hosted computer (a container, a pod, the desktop app's engine): full Chromium on the computer's own Xvfb display. A computer run directly on macOS or Windows defaults to `headless`, where headed would open windows on the desktop. `headless` is full Chromium's new headless mode. Local Chrome requires `headed`. See [Getting past bot checks](#getting-past-bot-checks). |
| `WEB_BOT_AUTH`                       | `on` or `off`. Unset means off. `on` needs an https public URL. See [Web Bot Auth](#web-bot-auth). |
| `WEB_BOT_AUTH_KEY`                   | The Web Bot Auth signing key, an Ed25519 private JWK. Unset derives one from `KEY_ENCRYPTION_KEY`. Never logged. |
| `XIONGBAO_LOCAL_COMPUTER_DIR`         | Local startup helper's absolute data root. Defaults to the platform's XiongBao Work user-data directory; contains `profiles/` and `workspace/`. |
| `COMPUTER_SUPERVISOR_URL`            | Supervisor URL for per-Bot computers. If absent, Bots share `AGENT_COMPUTER_URL`.         |
| `SUPERVISOR_TOKEN`                   | Bearer token required by the supervisor.                                                  |
| `AGENT_COMPUTER_ALLOW_PRIVATE_HOSTS` | Local-only private-host browsing when `true`. A deployment running with `NODE_ENV=production` refuses to start while it is set. Cloud metadata addresses are refused either way. |
| `AGENT_ENDPOINT_ALLOWED_HOSTS`       | Private addresses an agent may be registered at, comma separated; unset (none) by default. Host, optionally with a port. Exact match; no wildcards. Never-allowed addresses cannot be named. |
| `XIONGBAO_THIS_MACHINE_HOST`          | For a server in a container on the person's own machine: the host name that container reaches the machine by. An agent registered at a loopback address (`localhost`, `127.x`, `[::1]`) is dialled through it; the address as typed is what is checked and stored. XiongBao Work Desktop sets `host.docker.internal`. Unset (the default) dials addresses as written. |
| `AGENT_COMPUTER_POLICY`              | JSON action policy: `{"mode":"enforce","deny":[...],"allow":[...]}`.                      |
| `COMPUTER_RUNTIME`                   | Set to `runsc` to run supervised computers under gVisor.                                  |
| `COMPUTER_SANDBOX`                   | Set to `on` to enable Chromium's own sandbox where the host permits user namespaces. Which way it went is printed at start-up. |

`COMPUTER_SANDBOX` is not the cluster sandbox provider. A Kubernetes deployment can instead run each
computer as a sandboxed pod, selected by `COMPUTER_SANDBOX_NAMESPACE` with `COMPUTER_SANDBOX_IDLE_AFTER`
and `COMPUTER_SANDBOX_TEMPLATE_FILE` beside it; those are set by the Helm chart, not by Compose, and
are covered in [charts/xiongbao/README.md](../charts/xiongbao/README.md). The similarly named
`COMPUTER_SANDBOX` above only toggles Chromium's own process sandbox on a Docker computer.

Changing `COMPUTER_BROWSER_MODE` affects new supervised computers. A computer that already exists is
left running until its image changes or its container is recreated. To apply a mode-only change to
all computers while preserving their browser profiles and workspaces, apply the new supervisor
environment and remove only the owned containers (do not remove their volumes):

```sh
docker ps -aq --filter "label=xiongbao.namespace=xiongbao" | xargs -r docker rm -f
```

The supervisor recreates each computer with the same named volumes on its next request.

### Headed or headless managed Chromium in Docker or Helm

The managed backend uses Playwright's full `chromium` channel in either mode. The Docker image
already installs that browser and Xvfb; it does not require Google Chrome. Headed is the default in
Compose (`agent-computer` and the computers the supervisor creates) and in the Helm chart
(`computers.browserMode: headed`). The computer starts its own Xvfb, so nothing appears on any screen
and the live screen, take control and hand back work exactly as before. Headed costs a little more
memory and CPU than headless.

To run headless instead, set `COMPUTER_BROWSER_MODE=headless` for Compose and recreate the shared
computer or supervisor as applicable:

```sh
docker compose up -d --force-recreate agent-computer supervisor
```

Existing supervisor-created computers retain their mode until recreated as described above. The
same per-Bot profile volumes and streamed viewer continue to work. For Helm:

```yaml
computers:
  browserMode: headless
```

Apply the Helm upgrade. A newly created computer uses the new setting; recreate existing supervised
computers through your deployment's lifecycle controls while keeping their persistent volumes. A
headless computer no longer calls itself `HeadlessChrome`: its user agent and client hints report what
the same browser reports headed.

### Installed Chrome for a local API deployment

This source/deployment-checkout option launches a separate installed Google Chrome window for each
active Bot on macOS or Windows. The existing in-app viewer, browser tools, authentication, and Bot
access policy still apply. Linux uses a private Xvfb display and the viewer. This is not a packaged
desktop toggle or a bridge from a hosted API: the API must run on the same machine and reach the
helper through loopback.

Install [Bun](https://bun.com/docs/installation) and [Google Chrome](https://www.google.com/chrome/)
in its standard location, then install dependencies from the checkout root:

```sh
bun install --frozen-lockfile
bun install --cwd agent-computer --frozen-lockfile
```

Use the same existing `COMPUTER_TOKEN` for the API and helper. It can be set in the checkout's `.env`
(Bun loads it) or supplied securely in each process environment; the helper never prints it. Set the
following API configuration and clear both supervisor selectors, including any inherited process
environment values, because either selector takes precedence over the shared URL:

```dotenv
AGENT_COMPUTER_URL=http://127.0.0.1:4101
COMPUTER_SUPERVISOR_URL=
COMPUTER_SANDBOX_NAMESPACE=
```

In the helper's environment, leave `COMPUTER_BROWSER_BACKEND` and `COMPUTER_BROWSER_MODE` unset, or
set them to `local-chrome` and `headed`. An inherited `managed` or `headless` setting is an error.
Leave `PORT` unset for 4101, or explicitly choose another port and update the API URL to match. Start:

```sh
bun scripts/start-local-chrome-computer.ts
```

Restart the API with the configuration above. Open a Bot's computer and navigate to a website; its
dedicated Chrome window starts on first use. Use **Take control** in the app before interacting and
**Hand back** when finished. Closing a viewer does not close the Bot's browser or erase its logins.
The helper exits with an error for a missing token, a missing browser (neither Chrome nor Microsoft
Edge installed), or an occupied port instead of silently selecting another browser or port. With
only Edge installed it starts, but a Bot's browser needs Chrome and does not open. Ctrl-C shuts down its computer process and browsers.

The helper ignores inherited `PROFILES_DIR` and `WORKSPACE_DIR`. Its defaults are:

- macOS: `~/Library/Application Support/XiongBao/local-computer`
- Windows: `%LOCALAPPDATA%\XiongBao\local-computer`
- Linux: `${XDG_DATA_HOME:-~/.local/share}/xiongbao/local-computer`

Before v0.2.16 the same folder sat under a different directory. The first start of v0.2.16 moves it
here, profiles and files included, when nothing is here yet; if it cannot be
moved (a browser still holding it open on Windows, say) the helper uses it where it is for that run
and tries again next time.

Set `XIONGBAO_LOCAL_COMPUTER_DIR` to an absolute, dedicated app-owned directory to change that root.
Do not point it at your personal Chrome data. Each Bot uses a separate persistent subdirectory under
`profiles/`; no existing Chrome session is attached, and no TCP debugging endpoint is exposed.
Native Chrome retains its process sandbox and OS credential store. File tools remain confined to
the helper's `workspace/`, and shell execution is refused: use XiongBao Work's separately approved host
access tools for host commands. Native Chrome runs with your OS account's network access; this mode
is not a container or an OS network sandbox. Keep the API's private-host browsing opt-in off unless
you intentionally need it for your local deployment.

To switch back, stop the helper, restore your prior `AGENT_COMPUTER_URL` and supervisor/sandbox
selectors, and restart the API. Unset `COMPUTER_BROWSER_BACKEND` (or set `managed`) on the managed
computer process; choose `headless` or `headed` as before. Local Chrome profiles remain in the local
data root, separate from managed computer volumes.

#### XiongBao Work Desktop

XiongBao Work Desktop does not run this helper. Earlier versions ran it as a host-side browser, a
separate Chrome or Edge window, with its profile in the data root above; uninstalling XiongBao Work
Desktop still removes that data root on Windows and from the .deb and .rpm packages. On macOS, and
for an AppImage, it stays until removed by hand.

`agent-computer` also reads:

- `ACTION_TIMEOUT_MS`
- `NAVIGATION_TIMEOUT_MS`
- `WORKSPACE_DIR`
- `PROFILES_DIR`
- `COMPUTER_BOT_ID`
- `EGRESS_PROXY_DEFAULT` (in `egress.env`, see below)
- `EGRESS_PROXY_<BOT_ID>` (in `egress.env`, see below)
- `COMPUTER_SHELL_ENV`
- `COMPUTER_PER_BOT_USERS` (`on`/`off`; `off` in source, `on` in the delivery image; Linux only)

A command on the computer inherits PATH, locale and terminal names, and the proxy variables, not
the rest of the process environment. Userinfo is stripped from a proxy URL, so a password in
`HTTP_PROXY` is not in `env`. `COMPUTER_SHELL_ENV` is a comma-separated list of extra names to
pass. Naming a secret or a credentialed proxy there is an operator's decision; the default does not.

### Per-employee users (`COMPUTER_PER_BOT_USERS`)

With `COMPUTER_PER_BOT_USERS=on`, every Bot other than the default one (`COMPUTER_BOT_ID`, default
`shared`) gets a Linux user of its own, `xb-<botKey>` (`botKey` is the first 12 hex digits of
`sha256(botId)`), and a directory of its own, `/workspace/bots/<botKey>`. Its commands run as that
user and its file tools are rooted in that directory, so one Bot cannot read another's files. The
default Bot and calls without an `x-xiongbao-bot-id` header keep `/workspace` and run as `pwuser`,
as before. Users are created through the root helper `/usr/local/sbin/xb-bot`; at start the
`computer-users` oneshot restores them from `/workspace/.xb-users`, so a Bot keeps its uid and its
files across a recreated container.

An employee cannot `sudo`, not even the package managers `pwuser` may run: it installs user-level
tools in its own directory (`npm install` without `-g`, `bun add`, or `python3 -m venv .venv` and
then `.venv/bin/pip install`), and system packages belong in the image, which carries git, jq,
python3 and python3-venv for that reason.

Files already in `/workspace` before the upgrade stay there, for the default Bot (calls without an
`x-xiongbao-bot-id` header); real employees start from their own empty directory and do not see
them. To hand some of them to one employee, move them into `/workspace/bots/<botKey>/` as root and
`chown` them to `xb-<botKey>:xbcomp` (see section 17 of the manual-steps checklist, which lives in
the operations repository `canquedehuiyi-cpu/xiongbao-ops` as `human-steps/HUMAN-STEPS.md`).

When the switch is on and the helper cannot be used, the computer's `/health` answers HTTP 503 with
`status: "unready"` and `perBotUsers.reason`, and `/exec` and `/files/*` for non-default Bots answer
503 rather than falling back to the shared user. If `restore` could not tighten the volume at start,
the reasons are in `/run/xb-bot/unready` inside the container.

This switch and `--security-opt no-new-privileges` exclude each other: no-new-privileges turns off
setuid, so `pwuser` cannot reach the helper through `sudo` and the computer reports itself not
ready. Run with no-new-privileges only with `COMPUTER_PER_BOT_USERS=off`.

### Per-Bot egress

The two egress variables live in `egress.env` at the repository root, not in `.env`. `EGRESS_PROXY_<BOT_ID>`
is derived from a Bot's id, so there is no fixed set of names for Compose to list the way it lists
every other variable, and Compose passes a container only the names it is given. A file of its own
rather than `.env` because that one holds the deployment's secrets and neither the browser container
nor the supervisor is given those.

```sh
# egress.env
EGRESS_PROXY_DEFAULT=http://user:password@proxy.internal:8080
EGRESS_PROXY_SALES_BOT=http://sales.proxy.internal:8080
```

The file is optional and gitignored. Without it every Bot's browser goes out directly, which is the
default. Both the shared computer and the supervisor are given it: the computer resolves its own
proxy from these names, and the supervisor forwards them into each computer it creates.

Every computer runs its own filtering proxy on `127.0.0.1`, which applies the network policy an
administrator sets under **Admin > Computers > Network**, and it sets `HTTP_PROXY`, `HTTPS_PROXY` and
`NO_PROXY` for itself and its shell to point at that filter. Do not set those three to reach an
upstream proxy; use `EGRESS_PROXY_<BOT_ID>` or `EGRESS_PROXY_DEFAULT`, which the filter chains to.

The server pushes each Bot's policy to its computer when the computer wakes, ahead of the Bot's next
action after any change to the enterprise controls, and to every running computer every 30 seconds.
A push that does not land, such as one to a computer that is still starting, is tried again after
1, 2, 4, 8 and 16 seconds. The server logs one `egress-policy-push-waiting` line when that starts,
`egress-policy-delivered` when it lands, and an `egress-policy-push-failed` error only if computers
have still not taken their policies after five minutes. Until a policy has arrived, the filter
refuses every connection. Metadata and link-local
addresses (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254` and the like) are refused in every mode,
including `allow_all`. `EGRESS_POLICY_REQUIRED=0` (or `false`) lets the filter allow everything
until a policy arrives instead, which only a computer run with no API server should need. It is read
by the computer: in Compose put it in `egress.env`, which reaches the shared computer, and on
Kubernetes put it in `computers.extraEnv`. The supervisor forwards only the `EGRESS_PROXY` names, so
a computer it creates does not receive it.

The supervisor also reads:

- `COMPUTER_IMAGE`
- `COMPUTER_NAMESPACE`
- `COMPUTER_NETWORK`
- `COMPUTER_MEMORY_BYTES`
- `DOCKER_SOCKET`

`ENGINE_SOCKET` is separate from those, because it is read by Compose rather than by the supervisor:
it is the host path mounted into the supervisor as `/var/run/docker.sock`. Unset, it is
`/var/run/docker.sock`, which is right for Docker and for Podman on macOS, where `podman machine`
symlinks that path to the rootless socket. Rootless Podman on Linux needs
`ENGINE_SOCKET=$XDG_RUNTIME_DIR/podman/podman.sock`: there the default path is either missing or a
symlink to the rootful socket, which is not the one running, and the supervisor reports that it
cannot reach Docker.

`COMPUTER_NAMESPACE` names the deployment a computer belongs to. It is part of every container and
volume name the supervisor derives, and the supervisor acts only on computers carrying it, so two
deployments on one Docker host never adopt each other's. Left unset, it is `xiongbao`. A host that ran
v0.2.16 with only computers from before it kept using the namespace those computers were made under
and its computers since carry that namespace: this release no longer looks at the host, so set
`COMPUTER_NAMESPACE` to that namespace to keep using them and their browser logins and files.
Computers made before v0.2.16 carry their labels under a legacy prefix,
which this release does not read; they and their volumes stay on the host untouched.

Per-Bot computers belong to the supervisor rather than to Compose, so `docker compose down -v` does
not remove them: their containers keep running and their profile volumes, which hold whatever the
Bots are signed in to, survive. Remove them by the label the supervisor sets:

```sh
docker ps -aq --filter "label=xiongbao.namespace=xiongbao" | xargs -r docker rm -f
docker volume ls -q --filter "label=xiongbao.namespace=xiongbao" | xargs -r docker volume rm
```

Proxy credentials may appear in proxy URLs, but the computer strips them before reporting proxy status.

### Getting past bot checks

Sites behind Cloudflare and similar services (ChatGPT, Canva and many more) decide on every request
whether it comes from a person, a known good bot, or something to challenge. A Bot's browser gives
them three answers, in order of how much each one is in the operator's hands, and then a fallback
for when none of them is enough.

1. **A real browser.** Headed Chromium, the default for hosted computers (see above). Headless
   Chromium is what bot checks are best at spotting, and is challenged even from a residential
   address.
2. **Web Bot Auth, off unless you switch it on.** The browser signs every request as coming from
   this deployment, the way OpenAI's agent does. A site that allows signed agents lets it through.
   See below.
3. **Where the traffic leaves from.** A datacenter address is the other thing bot checks key on. A
   residential or ISP proxy changes it. See [Residential or ISP proxy](#residential-or-isp-proxy).
4. **The handoff, which is the designed fallback.** When a site still challenges (a "Verify you are
   human" check, a CAPTCHA, a sign-in), the Bot asks for help, the person takes control in the live
   screen, solves it, and hands back. XiongBao Work never solves a challenge on anyone's behalf. The page
   survives a computer restart: the handoff reopens it rather than showing a blank browser.

#### Web Bot Auth

[Web Bot Auth](https://developers.cloudflare.com/bots/reference/bot-verification/web-bot-auth/) is
Cloudflare's signed-agent scheme, built on HTTP Message Signatures (RFC 9421). With it on:

- The server holds one Ed25519 key and publishes its public half, signed, at
  `<public URL>/.well-known/http-message-signatures-directory` (content type
  `application/http-message-signatures-directory+json`).
- Every request a Bot's browser sends carries `Signature-Agent: "<public URL>"`, plus `Signature-Input`
  and `Signature` over `@authority` and `signature-agent`, with `created`, a 60 second `expires`, a
  nonce, `tag="web-bot-auth"` and the key's JWK thumbprint as `keyid`. The headers are added inside
  the browser as each request leaves it, so the egress filter still judges every connection, TLS is
  still Chromium's own, cookies are unchanged, and no CORS preflight is added.

**When it is on.** Only when `WEB_BOT_AUTH=on` (on Helm, `config.webBotAuth: "on"`). Unset or `off`
means off, whatever the address. A XiongBao Work deployment is private by design, and signing announces
it: every site a Bot visits sees the deployment's URL, and Cloudflare will only register a key
directory it can fetch from the internet. So it is a deliberate choice, made by an operator whose
public URL is reachable and who wants sites to know their Bots. `on` needs `XIONGBAO_PUBLIC_URL` (or
`BETTER_AUTH_URL`) to be https and not this machine, and is refused at start-up otherwise. A private
https address (`10.x`, `192.168.x`, `*.internal`, a single-label name) is accepted, because only the
operator knows whether their verifier reaches it.

**The key.** Derived from `KEY_ENCRYPTION_KEY` (one way, with HKDF), so every replica and restart
signs with the same key and nothing new is needed to start. `WEB_BOT_AUTH_KEY` names one instead, an
Ed25519 private JWK (on Helm, `secrets.webBotAuthKey`). The server hands it to each computer with
the network policy it already pushes, because the browser is what signs: a Bot's computer can sign as
this deployment, which is what it is for, and nothing else the deployment holds can be recovered from
it. Rotate by setting a new `WEB_BOT_AUTH_KEY` and registering again. v0.2.16 changed the label the
derivation uses, so a deployment that signed with the derived key before it signs with a different key
after it: its directory publishes the new public key and keyid, and Cloudflare has to be told again (the
steps below). A deployment that set `WEB_BOT_AUTH_KEY` is unaffected.

**Registering with Cloudflare (manual, once).** Signing earns nothing until Cloudflare knows the key:

1. Check the directory answers from the internet:
   `curl -i https://xiongbao.example.com/.well-known/http-message-signatures-directory` shows `200`,
   the content type above, `Signature` and `Signature-Input` headers, and one key.
2. In the [Cloudflare dashboard](https://dash.cloudflare.com/), choose your account, then
   **Manage Account** > **Configurations** > **Bot Submission Form**.
3. For **Verification Method**, choose **Request Signature**. For **Validation Instructions**, give
   the key directory URL from step 1. Submit.
4. Follow the request under **BotBase** > **Submission history**.

Until it is approved, signed requests are treated like any others. Other services that verify Web
Bot Auth read the same directory.

**What it tells sites.** Every site a Bot visits, Cloudflare-fronted or not, sees this deployment's
public URL in `Signature-Agent`. That is the point (an honest agent says who it is), and it is why
it is off unless switched on.

**What is signed.** Every request the browser sends, whatever sent it: pages, redirects,
subresources, cross-site frames running in processes of their own, dedicated workers, and service
workers, including their script fetches. The signing happens in one browser-level DevTools session,
so no kind of target can be missed by not being attached. The identity is per deployment, not per
Bot. The local Chrome backend never signs: it is the person's own browser.

#### Residential or ISP proxy

`EGRESS_PROXY_DEFAULT` (and `EGRESS_PROXY_<BOT_ID>`, see [Per-Bot egress](#per-bot-egress)) takes a
residential or ISP proxy's gateway URL, credentials included:

```sh
# egress.env
EGRESS_PROXY_DEFAULT=http://customer-user:password@gateway.residential.example:8000
```

On Helm, put the URL in a Secret and turn it on:

```yaml
computers:
  egressProxy:
    enabled: true
    # existingSecret: my-proxy        # or let the chart hold it in secrets.egressProxyUrl
    # existingSecretKey: egress-proxy-url
networkPolicy:
  computerExtraEgress:                # needed when networkPolicy.enabled
    - to: [{ ipBlock: { cidr: 0.0.0.0/0 } }]
      ports: [{ port: 8000, protocol: TCP }]
```

It reaches the shared computer and every per-Bot computer as `EGRESS_PROXY_DEFAULT`. The egress
filter chains to it, so the network policy still decides what a Bot may reach, and the proxy's
credentials are split out before Chromium or any status report sees them.

**This is the operator's choice, and it is off by default.** Through a residential proxy, a Bot's
traffic leaves from an address a consumer ISP owns, so a site sees what looks like a person at home
rather than a datacenter. That is why it works, and it is a choice to make knowingly: it changes
what the Bot appears to be, where Web Bot Auth says what it is. They can be used together.

## Attested identity

When optional SPIRE services are used:

- the supervisor reads `SPIRE_SOCKET`, `SPIRE_AGENT_ID`, `SPIRE_TRUST_DOMAIN`, and `SPIRE_AGENT_SOCKET_VOLUME`;
- computers read `SPIFFE_ENDPOINT_SOCKET`;
- Compose also uses `SPIRE_JOIN_TOKEN` and `COMPOSE_PROJECT_NAME`.

A computer fetches its identity and reports it on its own `/health` route. Nothing checks it yet:
the server does not ask for it, and `scripts/start.sh` and the Helm chart do not start SPIRE. It
names a computer; it does not yet gate anything.

## Images

A release publishes one image, the single container described in [deployment.md](deployment.md)
(`linux/amd64`, at `ghcr.io/canquedehuiyi-cpu/xiongbao`). The other services
`docker-compose.yml` runs are not published; each one's image is named by a setting:

| Service           | Setting             |
| ----------------- | ------------------- |
| `agent-computer`  | `COMPUTER_IMAGE`    |
| `supervisor`      | `SUPERVISOR_IMAGE`  |
| `agent-bot`       | `BOT_IMAGE`         |
| `agent-langgraph` | `LANGGRAPH_IMAGE`   |
| `migrate`         | `SERVER_IMAGE`      |

Unset, each names a local tag and Compose builds it, which is what a checkout of this repository
does. Set to a reference in a registry of your own, pinned by digest, together with
`IMAGE_PULL_POLICY=missing`, Compose pulls instead.

`IMAGE_PULL_POLICY` is needed because a service carrying a `build` section builds by default
however its image is named. It is also not a promise that nothing is built: a pull that fails falls
back to building, which suits a developer and does not suit a machine with no toolchain, where the
useful answer is that the image could not be fetched. Somewhere that must never build, override the
`build` sections away instead.

## Setup checklist

**Settings → Setup** shows admins one row each for
the AI model, the Bot computer, more apps (Composio) and Slack and Teams. They are read from `GET /api/setup`, and `POST /api/setup/check` asks again.

- **Ready means it works.** The model is read from the provider's answer for the key in use now. A computer is Ready when every running one took its
  network policy; with none running it reads "not checked". More apps and Slack and Teams read Ready
  when they are configured.
- **Who reads it decides what it says.** An admin, and somebody running XiongBao Work alone
  (`XIONGBAO_SINGLE_USER`), is shown the page or the variable that closes each gap. Everybody else sees
  whether it works and "Your admin sets this up.", and their response carries no variable name.
  Only those who can act on it get the Settings page.
- **What it costs.** Both routes need a signed-in person. Answers from the provider and the
  computers are kept for five minutes. A read asks again sooner only when the provider was never
  asked about the key in use; a
  refusal waits for Check again or for the five minutes. Asking again, by a read or by Check again,
  happens at most once every ten seconds for the whole server, and never wakes a stopped computer.

## 内容源（员工做的网页）

员工在工作区里做的静态网页目录，由「打开」接口（`POST /api/computers/:botId/open`）换成一条链接，在浏览器里直接看。
网页是员工写的代码，所以不和应用同源：用另一个端口，或另一组子域名。两项都不设就没有这个功能，接口回答
`{ "available": false }`。

| Variable | Meaning |
| --- | --- |
| `XIONGBAO_CONTENT_PORT` | 内容源端口，1024 到 65535，不能与 API 端口、`APP_PORT` 相同。设了就多监听一个端口，只回答内容源，监听地址与主服务一致。链接是 `<打开请求的协议>://<打开请求的主机名>:<端口>/__open/<令牌>`，不读转发头。容器里写 `3773`，宿主要映射并在安全组放行。 |
| `XIONGBAO_CONTENT_DOMAIN` | 内容源域名，只写主机名（小写字母、数字、`-`、`.`；不含协议、端口、路径、通配符，也不能是 IP）。设了就用泛子域名：链接是 `https://<16 位十六进制>.<域名>/__open/<令牌>`，由主监听按 `Host` 后缀 `.<域名>` 分流，需要泛域名解析、泛域名证书和保留 `Host` 的反代。**两项都设时以域名为准**，端口不再监听。 |

宿主侧映射用 `XIONGBAO_CONTENT_HOST_PORT`（默认 3773），绑定地址用 `XIONGBAO_CONTENT_BIND`（`docker/compose.delivery.yml`，默认 `127.0.0.1`；`docker-compose.yml` 固定绑本机，公网部署要改文件里的地址）。

令牌 30 分钟有效，换成 `xb_content` cookie（HttpOnly、`Path=/`、`SameSite=Lax`，HTTPS 下加 `Secure`，不设 `Domain`）。
内容源只认这一个 cookie。每次请求都确认权限（同一授权缓存 1 分钟），没有了就 404 并清 cookie；cookie 用满一半续期，从首次打开起最长 12 小时。域名不能等于或是应用主机名（`XIONGBAO_PUBLIC_URL`、`XIONGBAO_APP_URL`、`TRUSTED_ORIGINS`）的上级，否则启动失败。完整的部署步骤见
[部署手册 3.1](deployment-xiongbao.md)。

## Ports

| Service           | Default port               | Setting           |
| ----------------- | -------------------------- | ----------------- |
| `app`             | 3010                       | `APP_PORT`        |
| `server`          | 3001                       | `SERVER_PORT`     |
| content origin    | 3773 (opt-in)              | `XIONGBAO_CONTENT_HOST_PORT` (host side of the mapping); `XIONGBAO_CONTENT_PORT` is the port inside the container |
| `agent-computer`  | 4100                       | `COMPUTER_PORT`   |
| `agent-bot`       | 4200                       | `BOT_PORT`        |
| `agent-langgraph` | 4201                       | `LANGGRAPH_PORT`  |
| `supervisor`      | 4500 host / 4300 container | `SUPERVISOR_PORT` |
| PostgreSQL        | 5432                       | `POSTGRES_PORT`   |

Set these in `.env` or in the environment. `docker-compose.yml` publishes on them and
`scripts/start.sh` reads the same names to decide where to look, so one setting moves a service and
everything that talks to it. The addresses built from them are separate settings, so a moved service
also needs its URL changed: `DATABASE_URL`, `AGENT_COMPUTER_URL` and `MANAGED_AGENT_AG_UI_URL`.

To run two deployments on one Docker host, give the second one its own `COMPOSE_PROJECT_NAME`,
`COMPUTER_NAMESPACE` and `COMPUTER_IMAGE`. Container and volume names are global to a host, and the
namespace is what keeps each deployment's per-Bot computers its own.

Give it its own `DEPLOYMENT_ID` as well when it shares a database with another deployment, which a copy made
from the same `.env` does. Threads are listed per Bot and carry nothing else that says where a
conversation came from, so the name goes into every thread id a deployment mints and is how its own
conversations stay tellable from the other's.

Set `XIONGBAO_ONE_COMPUTER_EACH=false` when using `start.sh` to run everybody's Bots against one shared computer instead of one per person.

## Tenant package

The tenant package contains five required YAML files, and some optional parts. `legal/` has its own
page: [法律材料](legal-materials.md).

```text
examples/fintech/
├── brand.yaml
├── agents.yaml
├── channels.yaml
├── model.yaml
├── knowledge.yaml
├── skills.yaml      (optional)
├── legal/           (optional: privacy policy, terms, and who operates the service)
├── agents/          (optional, one coworker per file)
└── catalog/         (not loaded: coworkers to copy into agents/)
    └── expense-review.yaml
```

### Which fields come from the environment

`${NAME}` and `${NAME:-default}` are resolved from the deployment's environment, but **only in the
fields that describe the machine** — never in text a person reads or a model is asked to follow:

| File | Fields |
| --- | --- |
| `agents.yaml`, `agents/*.yaml` | `type`, `name`, `title`, `endpoint`, `remote_agent_id` |
| `connectors.yaml` | `url`, `host` |
| `brand.yaml` | `tenant.support_url` |

Everything else — `instructions`, `system_prompt`, `role_description`, brand copy, knowledge roots —
is read exactly as the file wrote it, so `${...}` in those is literal text. This is deliberate: a
skill that teaches JavaScript or shell is full of `${...}`, and none of those are placeholders.
Before this was a whitelist, a skill body explaining `blob="$P/${lbl:-}_raw.txt"` loaded as
`blob="$P/_raw.txt"`, and a documented default of `20` loaded as whatever the reader's machine had
set. See `docs/expand-environment-scope.md`.

A name on the list with no value and no default still refuses the package, naming the file — an
empty address would point a Bot at nothing. A name that is not on the list is never resolved, so it
cannot refuse anything.

The checksum covers the files as written rather than as expanded: changing the environment is not
changing the package, so it does not trigger a re-synchronise.

### `brand.yaml`

```yaml
tenant:
  id: xiongbao
  product_name: XiongBao Work
```

`tenant.id` owns the Bots and channels the package seeds, and names the deployment when
`DEPLOYMENT_ID` is unset. The bundled packages' id changed in v0.2.16; that upgrade's data-structure
migration updated the package row in the database and keeps a digest of the earlier id there, so
threads made after the upgrade carry the same id prefix as before. A package that changes its id lists the ids it had before:

```yaml
tenant:
  id: xiongbao
  former_ids: [personal]
  product_name: XiongBao Work
```

A deployment set up under a former id keeps that name, and its Bots and channels move to the new id
on the next start. Without it, the server refuses the package's own Bots as another package's and
does not start.

Optional theme:

```yaml
skin:
  stylesheet: theme.css
```

Theme CSS may define only `:root` and `.dark` blocks, approved theme variables, and no `@import` or `url()`.

### `agents.yaml`

```yaml
agents:
  - id: knowledge
    name: Knowledge
    title: Company Knowledge
    role_description: Answer company knowledge questions and cite sources.
    avatar_seed: knowledge
    type: built-in
    system_prompt: >-
      Answer from the sources you can reach with the tools you have been given, and cite what you
      used. If you have no tool for a source, or a tool tells you it is not connected or reports an
      error, say that plainly. Never answer from your own memory as though it came from a source, and
      never claim you lack access to something a tool has just returned.

  - id: risk-analyst
    name: Risk Analyst
    title: Risk & Compliance
    role_description: Investigate policies and controls.
    type: remote-ag-ui
    endpoint: ${MANAGED_AGENT_AG_UI_URL:-}
```

Each agent requires `id`, `name`, `title`, `role_description`, and `type`.

| Type            | Required field  |
| --------------- | --------------- |
| `built-in`      | `system_prompt` |
| `remote-ag-ui`  | `endpoint`      |
| `remote-mastra` | `endpoint`, and optionally `remote_agent_id` to pick one agent on that Mastra server |

A remote agent whose `endpoint` resolves to an empty string is left out rather than refused, and it
is dropped from every channel's `permitted_agents` too. That is how the example package carries a row
for a Bot that only exists once something is configured.

An agent may list `skills:`, slugs of skills this package ships in `skills.yaml`. A slug the package
does not ship, or the same slug twice, stops the server. Two agents with the same `id` in
`agents.yaml` stop it as well.

Every agent here is a catalogue Bot: it belongs to nobody, so with `TENANT_RUNTIME=device` it can
never run computer actions on anybody's paired machine. The Bot that can is each person's own 分身
(`avatar-<person>`), which provisioning makes and the person owns. A package does not declare it, but
it may give it skills, with the same rules as an agent's list:

```yaml
avatar:
  skills:
    - bot-creator
    - skill-creator
```

The grants are written for every person the package's channels are written for, in that person's
own workspace, and taken back when the package stops naming a skill. A grant the person or an
administrator made by hand survives.

The two types are told different amounts, which is easy to miss. A `built-in` agent gets its
`system_prompt`; a `remote-ag-ui` agent has none, and its `role_description` is the only instruction
it ever receives from the package. Write that sentence as the whole brief for the Bot, not as a
label for a list.

Both kinds are also told, by the deployment rather than by the package, to say where an answer came
from: cite what a tool returned, and say plainly when the answer is from the model's own knowledge
rather than from anything it read. That rule is not written per agent, so it cannot be missing from
the next one somebody adds.

Any `${NAME}` in a package file is replaced with that environment variable, so one package works
against a local stack, a staging one and production. `${NAME:-fallback}` uses the fallback when the
name is unset or empty, which is how the example package points at the Bot in the box without
requiring any configuration. A name with neither a value nor a fallback stops the server with a
message saying which file wanted it, rather than leaving a Bot pointed at an address nobody meant.

### `agents/`

A coworker may also be one file of its own, in an `agents/` directory beside `agents.yaml`. Both are
read, and a package that keeps every coworker in `agents.yaml` is unchanged.

The shipped package starts with two coworkers, General Assistant and Knowledge, both in `agents.yaml`.
Its other two entries, Risk Analyst and the picked harness, register only when their endpoints are
configured. Ten more are in `catalog/`, which is not read. Copy one into `agents/` to add it:

```yaml
# examples/fintech/agents/expense-review.yaml, copied from catalog/
id: expense-review
name: Expense Review
title: Finance Operations
role_description: Check one expense claim at a time against the policy as it is written.
avatar_seed: expense-review
type: built-in
system_prompt: Quote the clause you relied on, and leave the decision to a person.
skills:
  - find-a-document
```

The file holds the coworker on its own, as above, or a list under `agents:` the way `agents.yaml`
does. Only `.yaml` and `.yml` are read, so a README beside them is left alone. Files are read in
filename order, and every check that applies to a row in `agents.yaml` applies here too: a refusal
names the file it came from.

Two files declaring the same `id`, or a file repeating an id `agents.yaml` already uses, stop the
server and both files are named. Nothing wins by being read later — which coworker a deployment runs
should not depend on what a directory listing happened to return.

The directory is in the package checksum, so adding, editing or deleting a coworker there is a
package change like any other and a running deployment notices it on the next boot.

**Deleting a file does not remove the Bot from a deployment that already registered it.** The next
boot stops declaring it, but its row stays, still owned by the package, so it is still listed and
still refused by delete as protected. Only a remote coworker whose `endpoint` is blank is retired
automatically. Retire one that is gone from the package by setting `deleted_at` on its
`agent_profiles` row, which is what delete does for a Bot somebody made.

### `channels.yaml`

```yaml
channels:
  - id: risk-and-compliance
    name: Risk & Compliance
    description: Investigate policies and controls.
    permitted_agents: [knowledge, risk-analyst]
    allowed_groups: [risk, compliance]
```

Each channel requires `id`, `name`, `description`, `permitted_agents`, and `allowed_groups`. Every `permitted_agents` entry must match an agent id. A channel `id` declared twice, or an agent listed twice in one channel, stops the server.

`avatar: true` adds each person's own 分身 to the channel, next to `permitted_agents`. There is no
single id to write for it, because it is a different Bot in every workspace, so it is resolved when
the channel is copied into a person's workspace. A channel whose only answerer is the 分身 is a 1:1
conversation with it, which is how `examples/xiongbao` makes 「我的分身」 every person's default
conversation and lets it use their paired machine:

```yaml
  - id: avatar
    name: 我的分身
    description: 有事直接说，你自己的分身接；它能用你配对的电脑干活。
    avatar: true
    permitted_agents: []
    allowed_groups: [all]
```

A person the package is applied for who has no 分身 stops the server with a message naming them,
because their conversation would otherwise have nobody in it. The copy of the channel in the
platform's own partition, written when the package is applied for nobody, has no 分身.

The channel rows follow the package on every start: an existing person's copy of a channel takes the
new name, description and answerers. A thread belongs to one Bot, so to move a conversation to a
different Bot declare a new channel `id` rather than changing who answers an existing one; the old
conversation and its history stay with the Bot that wrote them.

`allowed_groups` is validated and stored, and nothing reads it. It decides nothing today, and a
deployment that writes one must not treat it as an access control. Both halves of that control are
missing, not one: `users.groups` exists as a column and no sign-in path, claim mapping or admin
screen ever populates it, so there is nothing for a channel's list to be compared against. Channel
access is decided by membership alone — every channel route resolves the caller's row in
`channel_memberships` and refuses without it.

Package-declared channels get no membership rows from `synchronizeTenantPackage`, so today they
are unreachable rather than open. The field is kept because the enforcement it is named for needs
the declaration and needs group membership arriving from the identity provider, and neither this
column nor `users.groups` is the wrong shape for it.

### `model.yaml`

```yaml
model:
  provider: openai
  credential_secret_ref: openai-api-key
  default_model: gpt-5.6-terra
```

`provider` must be `openai` or `anthropic`. `credential_secret_ref` is a reference to a stored credential, not a credential value. `default_model` is passed through as written, so an OpenAI-compatible endpoint reached through `OPENAI_BASE_URL` takes the name that endpoint publishes.

At start-up the server asks OpenAI or Anthropic, once, whether the configured key can call `default_model`. A key that cannot (a project key whose model allowlist leaves it out, say) would otherwise fail at the first message; instead the log says `model-unavailable`, naming the model and the fix. A rejected key logs `model-credential-rejected`. Nothing is asked with no key configured yet, or of an endpoint set by `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` to another host. A base URL that is the provider's own API written out (`https://api.openai.com/v1`, say) is still asked. Start-up never waits for the answer, which the [setup checklist](#setup-checklist) also shows.

### `knowledge.yaml`

```yaml
sources:
  - type: google-drive
    roots: [Policies, Compliance]
  - type: microsoft-onedrive
    roots: [Risk, Operations]
```

Supported source types are `google-drive` and `microsoft-onedrive`.

The server checks this file at startup and refuses a malformed one, but nothing reads the sources
yet. The connector that used them indexed a whole Drive with one service account, so every answer
came back as the deployment rather than as the person asking, and it was removed. There is no
OneDrive connector. What the Knowledge Bot can read is whatever its grants reach: Google Drive or
Notion, connected by each person under Connections.

### `skills.yaml` (optional)

```yaml
skills:
  - slug: find-a-document
    title: Find a document
    summary: Search the connected document sources for a file and read what it says.
    instructions: >-
      Search first, then read the file you found rather than answering from its title.
    tools:
      - google-drive/search_files
      - google-drive/read_file_content
```

Each skill becomes a deployment skill on boot: everybody sees it in the `/` menu, and which Bots carry it is decided in Admin like any other.

`tools` is why this file matters beyond the instructions. A Bot holding more than twelve tools is offered, per run, only the tools of the skills that match the message, so the matching needs skills to match against. Shipping the declaration with the skill is what makes connecting a connector the only step; without it a deployment has no skills, nothing matches, and the narrowing never switches on.

Refs are `serverId/toolName`, the same form a grant is written in. A package may name tools for a connector nobody has added — the ref sits inert until that connector exists, because what a Bot is offered is always intersected with what it was granted. **Naming a tool here grants nothing.**

One slug is load-bearing. A Bot granted `skill-creator` is offered the four tools that let a conversation end in a saved skill, so a package shipping that skill should also grant it to a Bot in `agents.yaml` — shipping it and granting it to nobody boots a deployment where writing a skill in the composer quietly does nothing. It declares no `tools`, and should not: those four are the app's own rather than a connector's, so they are not `serverId/toolName` refs. See [architecture.md](architecture.md#writing-a-skill-in-a-conversation).

Slugs are 2 to 40 lowercase letters, digits and hyphens, starting and ending with a letter or digit, the same rule the skills API and the app's form apply. A slug declared twice in `skills.yaml` stops the server. If a package ships a slug somebody in the deployment already wrote a skill under, theirs keeps the name, the package loses that skill, and startup continues.

Omit the file entirely for a package with no skills.

## Change workflow

1. Edit the relevant `.env` value or tenant YAML file.
2. Check cross-file references, especially `channels[].permitted_agents`.
3. Keep credential values and service-account JSON out of YAML.
4. Restart the API server; invalid configuration stops startup.
5. Run:

   ```sh
   bun run format:check
   bun run lint
   bun run typecheck
   bun run test
   ```
