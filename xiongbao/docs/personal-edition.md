# Personal edition

`XIONGBAO_EDITION=personal` runs XiongBao Work for one person on their own machine: nobody signs in, there
is one computer, and the deployment starts with a single Bot, the Personal Assistant. Unset, or
`team`, is XiongBao Work as an organization runs it, unchanged.

## Set it up

```sh
bash scripts/use-personal-edition.sh
```

That writes the settings in `.env.personal.example` into `.env` (starting from `.env.example` when
there is no `.env`), replacing any line for the same key. Then fill in `OPENAI_API_KEY` (or the key
for your `BOT_PROVIDER`), and start it:

```sh
bash scripts/start.sh
```

`start.sh` reads the edition from `.env`: it starts the one shared computer and no Bot containers,
because the Personal Assistant runs inside the server on the model in
[`examples/personal/model.yaml`](../examples/personal/model.yaml).

## XiongBao Work Desktop

XiongBao Work Desktop installs the personal edition: it writes `XIONGBAO_EDITION=personal` and the settings
below into its deployment's `.env` on every Start (`desktop/src-tauri/src/env.rs`). It runs
PostgreSQL, the one computer, the server and the worker, and no supervisor and no bundled Bot
containers.

The server's container is given the supervisor by name in `docker-compose.yml` unless
`COMPUTER_SUPERVISOR_CONTAINER_URL` is set, so the desktop sets it empty as well as
`COMPUTER_SUPERVISOR_URL`.

A new installation starts with one Bot, the Personal Assistant. When a Bot was picked during setup,
the Personal Assistant runs on what was picked: it takes the `picked-harness` row's id and
connection, and the Personal Assistant's instructions, skills and conversation, and its subtitle
says what runs it ("Everyday life. Powered by LangChain."). With nothing picked, as
`start.sh` leaves it, `PICKED_HARNESS_URL` is empty, the `picked-harness` row in
[`examples/personal/agents.yaml`](../examples/personal/agents.yaml) is dropped, and the Personal
Assistant runs inside the server ("Everyday life. Powered by XiongBao Work."). Either way it is an
ordinary Bot: its name, subtitle and instructions can be changed on its Setup page. On XiongBao Work
Desktop, after a change of AI provider, Start moves it to the new framework, renamed or not, and
rewrites the "Powered by" part of its subtitle, keeping any words around it. A connection the person
set on the Setup page is left alone.

The starter is seeded once, into a new installation only (`personalStarterSeed` in
`server/src/tenant-package.ts`). An existing installation keeps the Bots it has: where the Personal
Assistant and the picked Bot are two Bots, they stay two, and neither is rewritten from the package
on Start. Only the picked Bot's connection still follows the installer.

An installation from an earlier XiongBao Work Desktop, which ran the team edition, becomes the personal
edition on its next Start. Its Bots and conversations stay in the database. The team edition's
settings stored there are not read (see [What is fixed](#what-is-fixed)). The package keeps the
`xiongbao` tenant id (set in the database by the v0.2.16 data-structure migration) so the picked Bot retains its package ownership across that switch. It was
`personal` up to v0.3.1, and lists that as a former id, so a personal edition set up with
`start.sh` then keeps its Bots, conversations and deployment name. Stop still stops each
computer the supervisor made for a Bot.

Its Bots' files and browser logins come along. The supervisor gave the person a computer of their
own, whose volumes keep each Bot's files in `computers/<bot>` and its browser profile in `<bot>`; the
one computer keeps them in `computers/<person>~<bot>` and `<person>~<bot>`. Start copies each Bot's
files and profile from the old volumes into the new places, with their owners and modes, once
(recorded in `.xiongbao-carried-over/` in each new volume), in a short-lived container from the
computer's own image (`stack::carry_over_person_computers`). Nothing already there is replaced: a
Bot's files are merged into its folder, and a profile the one computer already has for that Bot is
kept whole, as the supervisor's own carry-over does. The old volumes are left as they were.

## What the server requires

The server refuses to start in the personal edition unless all of these hold, and says which
variable to change:

| Requirement | Why |
| --- | --- |
| `XIONGBAO_SINGLE_USER=true` | Nobody signs in. Single-user mode is still refused on a public address. |
| No `GOOGLE_OAUTH_*`, `MICROSOFT_OAUTH_*`, `OKTA_OAUTH_*` or `XIONGBAO_ORGANIZATION_AUTH_URL` | There is no sign-in to configure. |
| `AGENT_COMPUTER_URL` set, and no `COMPUTER_SUPERVISOR_URL` or `COMPUTER_SANDBOX_NAMESPACE` | One computer, shared by every Bot. |

## What is fixed

Settings an admin changes in the team edition are fixed here. Values left in the database by a team
deployment are not read: capability switches, enterprise settings, network policies, team approval
settings and team rules.

| | Personal edition |
| --- | --- |
| Use Bots, cloud browser, network and computer, local computer access (folders, in XiongBao Work Desktop), custom rules, password manager, apps a Bot uses as you, check-ins | On |
| Slack and Teams, Team Bots, Isolated Bots | Off |
| Always ask before making changes | Off for anybody who has not chosen otherwise. Paying, and deleting, sending, sharing or posting in your apps and on websites, ask anyway, as does every edit or command in a folder on this computer. A Bot's own computer is its scratch space. See [Approvals](approvals.md) |
| Stop idle computers | Never: there is one |
| Check-ins per Bot per day | 24, as in the team edition |
| SSO, action recording, model and MCP allowlists, skill sharing | Off |

The password manager uses a saved login only after the person picks it in the private sign-in
form, and taking over the browser is always offered.

### Folders on this computer

In XiongBao Work Desktop, Settings → Computer → **Folders on this computer** lets a Bot use folders on
your own machine. Every safeguard the team edition has applies here too:

- You pick each folder in the desktop's own folder picker (**Choose folder** on the Bot's row). A
  Bot sees only the folders picked for it.
- A folder is read-only. Before a Bot changes a file or runs a command in it, the desktop app asks
  you in a dialog of its own. Set **Commands on your computer** in Settings → Approvals to Never to
  refuse every command.
- Every folder chosen, every file read or changed and every command is in Activity.
- Access ends when XiongBao Work stops, when the desktop app goes offline, or when you press **Revoke** or
  **Stop folder access**. Nothing is remembered across a restart.

Only the desktop can open a folder. It hands the server a token minted on every Start
(`XIONGBAO_DESKTOP_HOST_TOKEN`), and its folder worker answers the server with it. A personal edition
started with `scripts/start.sh` has no such token, so the section says it needs XiongBao Work Desktop and
offers no picker, and the server refuses a folder request at once (`409`) rather than waiting for a
desktop that will never answer. See `server/src/host-access/` and
`desktop/src-tauri/src/desktop_host_access.rs`.

## What the app shows

The menu is **Bots**, **Connections** and **Settings**. There is no Admin and no Capabilities page.

**Connections** is every way a Bot signs in to something, because adding an app and connecting your
account are the same decision when one person makes both:

- `/settings/connections/apps` is one searchable grid of the apps that connect in one press, plus your GitHub
  account, connected ones first. **Connect** adds the app and goes straight to signing in; **Add**,
  for an app with no account (a free search provider), turns it on. Apps that need a key or an OAuth
  client typed first wait behind **Show apps that need setup**, and a search finds them too. With a
  broker set up, the last tile browses its directory of more apps.
- Connecting an app gives **every Bot every tool** it lists, including the ones that change things.
  Ordinary changes just happen. Deleting, sending, sharing, posting and paying ask first in the
  conversation, where you can allow each once, for the conversation, or always. Turn on **Ask before
  making changes** in Settings → Approvals to be asked about every change. See
  [Approvals](approvals.md). An app can't be taken from one Bot; turning it off takes it from all of
  them. See `server/src/plugins/personal-defaults.ts`.
- A connected tile opens `/settings/connections/apps/<app>`: its tools, your account, and turning it off.
- **Sign-ins and keys**, below the grid, links to saved website logins and API keys, which live under
  Settings.
- **Routines is always on**, here as in the team edition: every Bot has all of its tools, and it
  can't be turned off. See [Routines](routines.md).
- **Parallel Search is on from the start**, and can be turned off. See
  [Web search is on from the start](#web-search-is-on-from-the-start).

**In a conversation**, when a Bot needs an app that isn't connected, it shows a card. For an app
you sign in to, **Connect** turns the app on and opens its sign-in in a new tab, and the
conversation carries on once it is connected. An app with nothing to sign in to, or whose sign-in
isn't known until it is on, shows **Turn on**, and one that takes a key shows **Set up**, which
opens its page under Connections. The Bot is told which button the card shows, so it names that one
(`server/src/plugins/app-access-tool.ts`).

**Bots** lists your Bots and, under **What your Bots know**, Skills and Memory. A Bot's own page has
four settings: Routines, Memory, **What it can do** (the apps and skills it has, what it asks before
doing, and its goals) and Setup.

**Settings** holds Saved logins, Keys, Skills for every Bot, Learning, Computer and Activity (the audit trail).
An old
`/admin/...` or `/settings/plugins/...` address opens the same page where it is now. There is no Sharing, Visibility, Isolated, or Reaching you, which are
all about other people, other computers or Slack and Teams.

**Settings → Learning** is where the skills XiongBao Work learns from your conversations wait for
your review.

The server answers `404` for the API behind the team-only screens: people, identity providers,
enterprise controls (except `/api/admin/enterprise/me`, which any page may ask), the check-in
settings, and SCIM and SSO registration. See `server/src/edition-routes.ts`.

## Web search is on from the start

The first time the server starts, it turns on **Parallel Search**, Parallel's free web search that
needs no key, so every Bot can search the web and read pages with nothing set up. Every Bot gets its
`web_search` and `web_fetch` tools, including Bots made later.

What a Bot searches for goes to Parallel: the search queries and the addresses of the pages it asks
to read, and a session identifier for the conversation. Full conversations are not sent. See
[Public-web research](web-research.md#choice-and-controls).

It is turned on once. Turn it off on its Connections page and it stays off: the server writes down
that it turned it on (`personal_default_apps` in `enterprise_settings`) and never does it again.
Starting offline doesn't stop the server. Parallel is turned on without its tools, and the server
asks for them again in the background, and on every start, until Parallel answers, so nobody has to
press Refresh. See `ensurePersonalDefaultApps` in `server/src/plugins/personal-defaults.ts`.
