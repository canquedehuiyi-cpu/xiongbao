# Approvals

A Bot asks you before some actions. What asks is decided in this order, in
`server/src/approvals/policy.ts`, and the first answer wins:

1. **Kinds of action.** Deleting, sending to other people, sharing, posting, paying, and changing a
   password or account settings ask, in every edition, whatever your own switch says. They are open
   by default: you can allow each one once, for the conversation, or always. An admin can close a
   kind for everybody (see [What an admin can close](#what-an-admin-can-close)).
2. **Rules.** Yours, the admin's in the team edition, and what you allowed for this conversation.
   The strictest one that matches wins, so a team rule that asks beats anything you allowed.
3. **Auto-review**, when you or the admin turn it on.
4. **Always ask before making changes**, your own switch in Settings → Approvals. It is off unless you turn
   it on, in both editions.

A task started from a check-in asks before every change, whatever the above says.

## What a card shows

Everything you would be approving: every recipient, the whole command or message, and every argument of
an app's call. An argument sent as `null`, which can clear what was set, is named under **写明为空**
(sent empty). Passwords, keys and tokens in it read `[private value]`. A long list or text is folded,
and the fold says how much is behind it, such as **共 25 人，还有 5 人没显示** (25 people, 5 not
shown). Open it to see the rest. An action of more than about 100,000 characters isn't loaded whole: the
card keeps the short parts, such as who it goes to, and says how much of the long ones is not shown and
how much of them opens.

A Feishu, DingTalk, WeCom or WeChat message, a phone notification and a task card name the action without
its contents. They say what is left out and how much of it there is, and where to read all of it before
you answer: **待审批**. A card in Slack or Teams lists the start of each argument and says what it leaves
out.

## Answering a card

| Answer | What it does |
| --- | --- |
| **Allow once** | The Bot does it this time. The next one asks again. |
| **Allow for this conversation** | The Bot does it now, and does the same action again in this conversation without asking: the same Bot, the same tool, the same place and the same account. It doesn't reach another conversation, another Bot or another tool. It ends when you turn it off (the line above the message box says what is allowed, with **Turn off**) or delete the conversation. |
| **Always allow here** | The Bot does it now, and the same action anywhere from now on. It is saved as one of your rules in Settings → Approvals, where you can remove it. |
| **Deny** | The Bot doesn't do it, and is told you said no. |

Some actions ask every time whatever has been allowed: a dangerous command, a file that holds keys, a
window whose title mentions passwords or payments, a local app's tool that may change something, turning
on a local app, and a command on your
computer when an admin caps those. Their card offers **Allow once** and **Deny** alone, because a
standing answer would never be used.

Every action run under one of these answers is still on the audit trail. A conversation answer's
row says **Allowed for this conversation**.

Settings → Approvals opens with what you have allowed so far: who may do what, until when, and a button
that takes it back. What each shared Bot may do with your own accounts is in the same list.

Taking one back takes back that one. The same thing is often allowed twice, by a rule and in a
conversation, or for one shared Bot and for every shared Bot, and the other one still holds. The line
says which, and an app that shared Bots were given more than one answer for has **Take back all** under
them, which takes back every answer you gave for it, an unused Allow once included, or none if it fails.
With **Always ask before making changes** off, an ordinary change was never asked about, so taking a
rule back doesn't make it ask.

An allow reaches a kind of action only when it was given on that kind's card. "Always allow here" on
an ordinary click on a site does not let the Bot press that site's Send or Place your order button,
and a rule you type in Settings, or a team rule, doesn't open a kind either. A rule that asks or hands
off always applies.

**On your own computers, Allow once is for one computer**, and the card names it. With more than one
paired, each conversation stays on its own: what you allow is done on the computer you were asked
about, also when the Bot has started something on another one since, or the server restarted. If you
removed that computer, or the conversation has had to move off it, nothing is done on the other one:
the Bot is told that it changed, and asks again. A request opened by a version that didn't note the
computer is asked again too. **Allow for this conversation** and **Always allow here** are for all
your computers, and so is **Deny**: until you write again, the Bot doesn't try the same action on
another one. Operating the desktop, and a sensitive step in it, only ever offer Allow once and Deny.

## What asks

| What the Bot is about to do | How it is recognised |
| --- | --- |
| Pay, buy or move money: a payment, a checkout, a refund, a transfer or payout, placing an order, paying an invoice, running payroll, a paid plan | Payment words anywhere in the action and its page. A transfer, payout, withdrawal, charge, order, purchase, paid invoice or order, payroll run, plan upgrade or change, or app subscription in an app's tool name. A button labelled Transfer, Withdraw, Pay, Buy, Place your order, Complete purchase, Upgrade, Downgrade, Change plan, or Send with an amount, and Subscribe when its label or page is about a paid plan. |
| Change a password, two-factor setting or other credential, or security and sharing settings | Credential and security-setting words anywhere in the action and its page. For credentials the page is read by its address up to the path: a query string or fragment that carries a signature or a token (`X-Amz-Credential=`, `access_token=`) doesn't make an ordinary form a credentials page, while a password field, a Change password button or a `/security/2fa` page still does. |
| Delete something | Delete, trash, destroy, erase, purge, wipe or discard in an app's tool name, or remove or archive as its action (removing a collaborator asks as sharing). Any app tool its app marks destructive, whatever it is called. A button labelled Delete, Move to trash, Empty trash, Discard, Erase or Destroy, or exactly Remove, Yes, remove or Remove permanently. |
| Send something to other people | Send, reply, forward, respond, notify, broadcast, invite, comment, a new message or a scheduled send in an app's tool name, or an app call addressed to someone's email address (a calendar event with attendees, for example). A button labelled Send, or exactly Comment or Reply. Cmd+Enter or Ctrl+Enter in the browser, and Enter in a box for writing a message, a reply or a comment. |
| Share something with other people | Share, sharing, a shared link, permissions, collaborators or granting access in an app's tool name. A button labelled Share, Invite or Add people. |
| Post or publish something | Publish, tweet, repost or a release in an app's tool name, posting something (a comment, a photo, a thread) or creating a post. A button labelled Post, Publish, Tweet, Repost or Go live. |

Each asks with Allow once, Allow for this conversation, Always allow here and Deny.

**One exception: changing a password or other credential on a website.** The Bot would type it into
a form, and only you have it, so no answer of yours can stand in for it. It is handed to you: **This
needs you.** You do it yourself and mark it done, or tell the Bot not to. A credential an app's own
tool changes (rotating an API key, say) asks like everything else.

Deleting, sending, sharing and posting do not ask every time with Allow once and Deny only, and
payments and account changes are not handed to you. XiongBao Work opens these by default; closing them is the organisation's call.

## What an admin can close

In the team edition, **Admin → Approvals → Actions that ask first** sets each kind for everybody:

| Setting | What members see |
| --- | --- |
| **Members choose** (the default) | Allow once, Allow for this conversation, Always allow here, Deny. |
| **Ask every time** | Allow once and Deny only. What members allowed before for that kind stops applying. |
| **Members do it themselves** | **This needs you.** The Bot never does it. |

A team rule that asks or hands off also beats anything a member allowed, saved or for the
conversation. Turning **Let members set personal rules** off turns off members' conversation answers
too. Each change is on the audit trail.

You are asked once. A Bot XiongBao Work runs is told that XiongBao Work asks before these, so it doesn't put
its own approval card in front of XiongBao Work's (`APPROVAL_GUIDANCE` in `shared/bot-prompt.ts`). A tool
its app marks destructive can be called anything, so its description, as the Bot is offered it, also
says that XiongBao Work asks before it runs (`DESTRUCTIVE_TOOL_NOTE`). A remote Bot is not told so, because
its own tools don't go through this policy.

They are recognised by what the action is called, never by what it carries. A document that says
"delete the old draft", a note about a purchase, or an email draft addressed to someone is an
ordinary change. In an app's tool name the action is its first verb, so a word that only names what
it acts on doesn't count: marking a comment as spam, bookmarking or liking a post, editing a
comment, cancelling a scheduled send, listing archived mail or reading archive settings, or a
request sent with the web's POST method (`STRIPE_POST_V1_PLANS_OVERVIEW`). A button counts when its
label starts with the action ("Delete", "Yes, delete"), so opening a folder called Sent, a tab called
Posts or a list called Shared with me is browsing.

Archive asks as deleting because some apps call their delete that: HubSpot deletes a contact with
`HUBSPOT_ARCHIVE_CONTACT`, and Gmail's archive takes mail out of the inbox. Unarchive is not archiving.

An app can also say a tool destroys something, whatever it is named: an MCP server with the tool's
`destructiveHint` annotation, and Composio with the same tag.
XiongBao Work records that when it lists the app's tools (`destructive` on `mcp_tools`), and such a tool
asks as deleting does. Composio tags `HUBSPOT_ARCHIVE_CONTACT` this way. An action a broker says
nothing about (no label from Composio) is not destructive: it is an ordinary
change, which asks only when Always ask before making changes or a rule says so.

## What doesn't ask

With Always ask before making changes off, a Bot reads and makes ordinary changes without asking: drafting
an email, editing your documents, creating a calendar event for yourself, labelling mail, saving a
page, writing a file on its own computer.

**One thing asks only when nobody is watching: handing work to another Bot.** When you asked for the
work, the Bot hands it on without a card — you are there to see the answer arrive. A run you did not
start, whether a routine, a scheduled wake or another Bot passing work on, has nobody watching, so its
first hand-off waits for you. A rule that allows delegating answers it as any rule does, and a run with
no conversation to ask you in is refused rather than left waiting, saying nothing was done. Without
this, one routine could wake four computers at 3am and nobody would know until the morning.

A Bot's own computer is its scratch space. Writing, reading and deleting files there, and the
commands it runs there, are not account actions and don't ask unless Always ask before making changes,
Auto-review or a rule says so. A folder on your own computer is different: the XiongBao Work desktop app
asks before every edit or command in it, and **Commands on your computer** in Settings → Approvals
can refuse commands there altogether. Settings → Approvals says this above its switches.

## What isn't recognised

- **A button with no label**, such as an icon with no accessible name. There is nothing to read.
- **Other keyboard sends**, such as Enter in a box whose label doesn't say it is for a message,
  or a mail app's own shortcut like Alt+S. Ctrl+Enter that only inserts a page break asks too.
- **A button labelled with another word**, such as Confirm or Done on its own, or Remove with more
  after it. Editors and filters use that for ordinary changes ("Remove filter", "Remove formatting").
- **An app tool that names none of the words above and that its app doesn't mark destructive**, such
  as one that trashes mail by changing its labels (`GMAIL_BATCH_MODIFY_MESSAGES` with the `TRASH`
  label). Turn on Auto-review or Always ask before making changes, or add a rule, to cover it.
