import {
  addApp,
  describeApps,
  describeHeldApps,
  removeApp,
  setAppEnabled,
  testApp,
} from "./apps.js";
import {
  createDesktopCard,
  openSettings,
  restartApp,
  wireNotice,
} from "./desktop.js";
// --- app discovery (sub-project 3) ---
import { describeCandidates, toggleCandidate } from "./discover.js";
// --- end app discovery ---
import {
  addFolder,
  describeFolders,
  describeHeldFolders,
  removeFolder,
  WRITE_WARNING,
} from "./folders.js";
import { createLook, createSaying } from "./look.js";
import {
  describeFailedTry,
  describeState,
  forgetServer,
  forgetWarning,
  screenFor,
  submitPairing,
  triedWell,
} from "./pairing.js";
import {
  connectComputer,
  describeConnect,
  describeWhose,
  lasts,
  openServer,
  readPrompt,
  signInStep,
} from "./start.js";
import { describeUpdate, updateNow } from "./update.js";

const invoke = window.__TAURI__.core.invoke;
const $ = (id) => document.getElementById(id);
/** For the folders and apps, which are the connected account's. */
const shared = createLook(invoke, readLists);
const saying = createSaying(say);
/** The lists could not be read. They are read again once the runner settled one way or the other, a few times at most. */
let unread = false;
let readsLeft = 0;

let submitting = false;
/** The workspace page's 「连接这台电脑」 brought this window up (main.rs `show_connect`). */
let askedToConnect = false;
let shown = "";
/**
 * What started the last try to connect: the code form or 「连接这台电脑」, empty once it worked. What goes
 * wrong is said there, and the step stays open for the next try.
 */
let triedBy = "";
/** Counts the tries: a state read before the last one was started says nothing about it. */
let tries = 0;
/** Why the form was not taken any further. It stays until the form is sent again. */
let formRefused = "";
/** Why the service could not be started from the status page. */
let statusRefused = "";
/** The shell's state when the connect step last asked whose this computer is. */
let askedIn = "";
/** The same for the status page, the question under way, and whether its answer may still change. */
let whoseIn = "";
let whoseAsked = 0;
let whosePending = false;
let whoseWarned = false;
/** The runner was not there for a while: what the lists say is from before that. */
let wasAway = false;
let lastView = {};

function render(view) {
  if (triedBy && triedWell(view)) {
    // Paired: what the page asked for is done, also where a code was for another account.
    triedBy = "";
    askedToConnect = false;
  }
  const screen = submitting ? "pairing" : screenFor(view, askedToConnect);
  // Not while it is still starting: whatever is in the way of the runner then may yet go.
  const settled = ["online", "offline", "failed", "stopped"].includes(
    view.state.state,
  );
  if (settled && lastView.state?.state !== view.state.state) readsLeft = 3;
  lastView = view;
  $("start").hidden = screen !== "start";
  $("connect").hidden = screen !== "connect";
  $("by-code").hidden = !["start", "connect"].includes(screen);
  $("waiting").hidden = screen !== "pairing";
  $("status").hidden = screen !== "status";
  // Changing the server is for anybody who has one, whether or not this computer is connected to it.
  $("advanced").hidden = !["status", "connect"].includes(screen);
  if (screen === "start") renderStart();
  if (screen === "connect") {
    if (!$("server-input").value) $("server-input").value = view.server ?? "";
    // Entering the step asks whose account it is; after that a look at the window does, and this
    // computer coming online or going, which can change the answer under the person's eyes.
    const entering = shown !== "connect";
    if (entering || askedIn !== view.state.state) {
      askedIn = view.state.state;
      if (entering) connectRefused = "";
      // 「已经连接」 is not left standing while the server is asked: it is no longer known to be so.
      void refreshConnect(entering || connectDone);
    }
  }
  const entered = screen === "status" && shown !== "status";
  if (screen === "status" && (entered || whoseIn !== view.state.state)) {
    whoseIn = view.state.state;
    void refreshWhose(entered);
  }
  if (!["online", "offline"].includes(view.state.state)) wasAway = true;
  const cameBack = wasAway && view.state.state === "online";
  if (cameBack) wasAway = false;
  // Another account may have been connected since the lists were read.
  if (entered) readShared();
  // The same where the runner was started again under this page. What is being typed stays.
  else if (screen === "status" && cameBack) readListsAfresh();
  // What was in the way of the runner was in the way of the lists: files in use, for the most part.
  else if (screen === "status" && settled && unread && readsLeft > 0) {
    readsLeft -= 1;
    unread = false;
    readLists();
  }
  shown = screen;
  // The folders are the connected account's, offered once this computer is paired to it.
  $("folders").hidden = screen !== "status";
  $("apps").hidden = screen !== "status";
  $("desktop").hidden = screen !== "status";
  syncDesktop();
  $("browser").hidden = !view.browserMissing || screen !== "status";

  drawTry();
  const described = describeState(view.state);
  $("state").textContent = described.text;
  $("state").dataset.tone = described.tone;
  $("server").textContent = view.server ?? "";
  $("name").textContent = view.name ?? "（使用本机名称）";
  $("autostart").textContent = view.autostart ? "已开启" : "未开启";
  $("log").textContent = view.log;
  const update = describeUpdate(view.version, view.update);
  $("version").textContent = update.text;
  $("version").dataset.tone = update.tone;
  $("update-action").hidden = update.action === null;
  $("update-action").textContent = update.action ?? "";
}

$("open-workspace").addEventListener("click", () => {
  void invoke("open_workspace");
});

$("update-action").addEventListener("click", async () => {
  $("update-action").hidden = true;
  await updateNow(invoke);
  await refresh();
});

/** The 「桌面操作」 card, drawn from the shell's answer. Text only. */
function drawDesktop(described) {
  if ("error" in described) {
    $("desktop-error").textContent = described.error;
    return;
  }
  $("desktop-error").textContent = "";
  $("desktop-title").textContent = described.title;
  $("desktop-rows").replaceChildren(
    ...described.rows.map((item) => {
      const row = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = item.label;
      const right = document.createElement("span");
      const state = document.createElement("span");
      state.className = "state";
      state.textContent = item.status;
      state.dataset.tone = item.allowed ? "ok" : "wait";
      right.append(state);
      if (item.action) {
        const { kind } = item.action;
        const open = document.createElement("button");
        open.type = "button";
        open.textContent = item.action.text;
        open.addEventListener("click", async () => {
          const result = await openSettings(kind, invoke);
          if (result.error) $("desktop-error").textContent = result.error;
        });
        right.append(open);
      }
      row.append(label, right);
      return row;
    }),
  );
  $("desktop-note").textContent = described.note ?? "";
  $("desktop-note").hidden = !described.note;
  $("desktop-guide").hidden = !described.guide;
  if (described.guide) {
    $("desktop-guide-image").src = described.guide.image;
    $("desktop-guide-text").textContent = described.guide.text;
  }
  $("desktop-restart").hidden = !described.restart;
  if (described.restart) {
    $("desktop-restart-text").textContent = described.restart.text;
    $("desktop-restart-button").textContent = described.restart.button;
  }
}

const desktop = createDesktopCard({ invoke, draw: drawDesktop });

/** Polled only while the card is on screen: its section shown and the window not hidden. */
function syncDesktop() {
  desktop.setVisible(
    !$("desktop").hidden && document.visibilityState !== "hidden",
  );
}
document.addEventListener("visibilitychange", syncDesktop);

$("desktop-restart-button").addEventListener("click", async () => {
  const result = await restartApp(invoke);
  if (result.error) $("desktop-error").textContent = result.error;
});

/** The runner said a desktop action needs a grant (main.rs `show_desktop`). */
window.showDesktop = () => {
  void desktop.refresh();
  $("desktop").scrollIntoView();
};

for (const details of document.querySelectorAll("#about details")) {
  wireNotice(details, invoke);
}

async function refresh() {
  const before = tries;
  try {
    const view = await invoke("status");
    if (before === tries) render(view);
  } catch (error) {
    say("form-error", String(error));
  }
}

// --- signing in, then connecting this computer (start.js) ---
let otherServer = false;
/** The last sign-in could not reach the server: the next press opens the page anyway. */
let openAnyway = false;

function renderStart() {
  const step = signInStep(lastView, otherServer);
  $("start-address").hidden = !step.asksAddress;
  $("start-other").hidden = !step.offersOther;
  $("start-hint").textContent = step.hint;
  $("sign-in").textContent = openAnyway ? "仍然打开" : "登录";
}

$("start-other").addEventListener("click", () => {
  otherServer = true;
  openAnyway = false;
  $("start-error").textContent = "";
  renderStart();
  $("start-server").focus();
});
$("start-server").addEventListener("input", () => {
  openAnyway = false;
  renderStart();
});
$("start-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("start-error").textContent = "";
  $("sign-in").disabled = true;
  const typed = !$("start-address").hidden;
  const result = await openServer(
    typed ? $("start-server").value : (lastView.defaultServer ?? ""),
    openAnyway,
    invoke,
  );
  $("sign-in").disabled = false;
  openAnyway = !result.ok && result.retry;
  $("start-error").textContent = result.ok
    ? ""
    : result.retry
      ? `${result.error}如果用浏览器能打开它，可以点「仍然打开」。`
      : result.error;
  await refresh();
});

let connectAsked = 0;
/** The last question is not answered yet. */
let connectPending = false;
let connectAccount = "";
/** 「这台电脑已经连接」 is what is shown. */
let connectDone = false;
/** Why the account could not be read. */
let connectUnread = "";
/** What the last press was refused with. It stays until the next press or another visit to the step. */
let connectRefused = "";
/** What is shown can turn into something else by itself (`describeStanding`). */
let connectChanging = false;
/** 「连接这台电脑」 is pressed and not answered yet: nothing may be redrawn under it. */
let connecting = false;

/** An alert is read out each time it is written, so the same words are written once. */
function say(id, text) {
  if ($(id).textContent !== text) $(id).textContent = text;
}

/**
 * What went wrong, where the person tried: at the form for a typed code, else next to the buttons (the
 * press, or the service itself, and reading the account). With it, what became of the connection this
 * computer had, and the ways on from there. The status page has them too, for whoever left the step.
 */
function drawTry() {
  const state = lastView.state ?? {};
  const failed = state.state === "failed" ? state.message : "";
  const byCode = triedBy === "code";
  if (!submitting) say("form-error", formRefused || (byCode ? failed : ""));
  const pressed = connectRefused || (byCode ? "" : failed);
  say("connect-error", connecting ? "" : [pressed, connectUnread].join(""));

  const left = lastView.state ? describeFailedTry(lastView, byCode) : null;
  const under = submitting || connecting;
  const draw = (id, button, here) => {
    say(id, here ? (left?.text ?? "") : "");
    $(id).hidden = !$(id).textContent;
    $(button).hidden = !here || !left?.restore;
  };
  draw("form-stopped-text", "form-restart", byCode && !under);
  $("form-stopped").hidden = $("form-stopped-text").hidden;
  draw("connect-stopped", "connect-restore", !byCode && !under);
  draw("status-stopped", "restart", true);
  say("status-error", statusRefused);
  $("status-again").hidden = !left;
  if (!left) $("restart").hidden = !["failed", "stopped"].includes(state.state);
  $("restart").textContent = left ? "恢复原来的连接" : "重新启动设备端服务";
}

function renderConnect(answer) {
  const described = describeConnect(answer, lastView.state?.state, {
    comesBack: lastView.comesBack,
    again: Boolean(lastView.state?.before),
  });
  const on = document.activeElement;
  connectAccount = described.accountId;
  connectChanging = described.changing;
  connectDone = described.connected;
  connectUnread = described.error;
  if (connectDone) connectRefused = "";
  $("connect-title").textContent = described.title;
  say("connect-lead", described.lead);
  $("connect-account").textContent = described.account;
  $("connect-server").textContent = described.server || (lastView.server ?? "");
  $("connect-scope").replaceChildren(
    ...described.scope.map((line) => {
      const row = document.createElement("li");
      row.textContent = line;
      return row;
    }),
  );
  $("connect-lasts").textContent = lasts(
    described.connected,
    lastView.autostart,
  );
  $("connect-lasts").hidden = !described.ready;
  // Already connected: nothing is being agreed to, so nothing to read before agreeing.
  $("connect-terms").hidden = !described.ready || described.connected;
  say("connect-again", described.warning);
  $("connect-again").hidden = !described.warning;
  $("connect-yes").textContent = described.action;
  $("connect-yes").hidden = described.signIn || described.connected;
  $("connect-yes").disabled = !described.ready;
  $("connect-back").hidden = !described.connected;
  $("connect-later").hidden = described.connected;
  $("connect-sign-in").hidden = !described.signIn;
  drawTry();
  // The button somebody was on is gone: they go on from the one in its place.
  if (on?.hidden && $("connect-buttons").contains(on)) {
    $("connect-buttons")
      .querySelector("button:not([hidden]):not(:disabled)")
      ?.focus();
  }
}

/**
 * Whose account it would be, asked again whenever the person comes back to this window. `afresh` clears
 * what the last answer said; without it that stays until the new one is here.
 */
async function refreshConnect(afresh = true) {
  if (connecting) return;
  const mine = ++connectAsked;
  connectPending = true;
  if (afresh) renderConnect({});
  const answer = await readPrompt(invoke);
  if (mine !== connectAsked) return;
  connectPending = false;
  renderConnect(answer);
}
window.addEventListener("focus", () => {
  if (shown === "connect" && !connectAccount) void refreshConnect();
  // Somebody else may have signed in to the workspace meanwhile.
  if (shown === "status") void refreshWhose(false);
});
setInterval(() => {
  if (document.hidden) return;
  if (shown === "connect" && connectChanging && !connectPending)
    void refreshConnect(false);
  if (shown === "status" && whoseWarned && !whosePending)
    void refreshWhose(false);
}, 10_000);

/** Whose this computer is, on the page where folders and apps are added to it. */
function renderWhose(answer) {
  const { account, warning } = describeWhose(answer);
  whoseWarned = Boolean(warning);
  say("whose", account);
  for (const id of ["folder-whose", "app-whose"]) {
    say(id, warning);
    $(id).hidden = !warning;
  }
}

async function refreshWhose(afresh) {
  const mine = ++whoseAsked;
  whosePending = true;
  if (afresh) renderWhose({});
  const answer = await readPrompt(invoke);
  if (mine !== whoseAsked) return;
  whosePending = false;
  renderWhose(answer);
}

$("connect-yes").addEventListener("click", async () => {
  connecting = true;
  triedBy = "";
  connectRefused = "";
  // An answer still on its way belongs to before the press.
  connectAsked++;
  connectPending = false;
  $("connect-yes").disabled = true;
  // Pressed and under way: 「暂不」 could no longer keep the promise that nothing is connected.
  $("connect-later").disabled = true;
  drawTry();
  const refusal = await connectComputer(connectAccount, invoke);
  connecting = false;
  $("connect-later").disabled = false;
  if (refusal) {
    // The account may be another one by now: show who it is, and keep what was said.
    connectRefused = refusal.message;
    await refreshConnect();
    return;
  }
  // Not before it was taken on: this computer may be online for the account it had until then.
  triedBy = "button";
  tries++;
  // Asked again even if the state is the one from before the press: it may have failed at once.
  askedIn = "";
  await refresh();
});
/** Back to the workspace. 「暂不」 answers whoever asked there; going to sign in does not. */
async function backToWorkspace(declined) {
  askedToConnect = false;
  await invoke("connect_later", { declined });
  await refresh();
}
$("connect-later").addEventListener("click", () => backToWorkspace(true));
$("connect-sign-in").addEventListener("click", () => backToWorkspace(false));
$("connect-back").addEventListener("click", () => backToWorkspace(false));

/** The workspace page asked for this step (main.rs `show_connect`). */
window.showConnect = async () => {
  const already = shown === "connect";
  askedToConnect = true;
  // Drawn first: a section that is not shown yet cannot be scrolled to.
  await refresh();
  if (already) {
    connectRefused = "";
    void refreshConnect();
  }
  $("connect").scrollIntoView();
};
/** The tray's 「设备设置…」, and this window closed (main.rs `leave_connect`). */
window.leaveConnect = () => {
  askedToConnect = false;
  void refresh();
};
// --- end signing in ---

$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  formRefused = "";
  $("form-error").textContent = "";
  submitting = true;
  let sent = false;
  const message = await submitPairing(
    {
      server: $("server-input").value,
      code: $("code-input").value,
      name: $("name-input").value,
    },
    (command, args) => {
      sent = true;
      return invoke(command, args);
    },
  );
  submitting = false;
  tries++;
  if (message) formRefused = message;
  else triedBy = "code";
  await refresh();
  // Not started, but what was running is stopped by now: the way back belongs next to that too.
  if (message && sent && lastView.state?.before === "untouched") {
    triedBy = "code";
    drawTry();
  }
});

/** What nobody can be shown to have added is said above the list it is missing from. */
function sayHeld(id, text) {
  $(id).textContent = text;
  $(id).hidden = !text;
}

/**
 * The connected account's folders and apps, read again each time the window comes to show them. What
 * the lists and forms held goes first: it may be another account's.
 */
function readShared() {
  $("folder-form").reset();
  renderWriteWarning();
  $("app-form").reset();
  renderAppKind();
  readListsAfresh();
}

/** The lists alone, cleared first for the same reason. */
function readListsAfresh() {
  shared.afresh();
  // A scan whose answer never arrives holds nothing up.
  scansInFlight = 0;
  for (const id of ["folder-list", "app-list", "discover-list"])
    $(id).replaceChildren();
  for (const id of ["folder-empty", "app-empty", "app-status"])
    $(id).textContent = "";
  for (const id of ["folder-error", "app-error", "discover-status"])
    saying.forget(id);
  sayHeld("folder-held", "");
  sayHeld("app-held", "");
  lastDiscovered = undefined;
  unread = false;
  readLists();
}

function readLists() {
  void refreshFolders();
  void refreshApps();
  void refreshDiscovered();
}

/** The folder list, drawn from what the runner printed. Text only: a path is never markup. */
function renderFolders({ roots, held }) {
  const described = describeFolders(roots);
  saying.say("folder-error", "read", "");
  sayHeld("folder-held", describeHeldFolders(held));
  const list = $("folder-list");
  list.replaceChildren(
    ...described.items.map((item) => {
      const row = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = item.name;
      const mode = document.createElement("span");
      mode.className = "mode";
      mode.textContent = item.mode;
      mode.dataset.writable = String(item.writable);
      label.append(mode);
      const path = document.createElement("span");
      path.className = "path";
      path.textContent = item.path;
      label.append(path);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "移除";
      remove.setAttribute("aria-label", item.remove);
      remove.addEventListener("click", async () => {
        const result = await removeFolder(item.ref, shared.change);
        saying.say("folder-error", "change", result.error ?? "");
        if (!("error" in result)) renderFolders(result);
      });
      row.append(label, remove);
      return row;
    }),
  );
  $("folder-empty").textContent = described.empty ?? "";
}

async function refreshFolders() {
  try {
    renderFolders(await shared.read("list_roots"));
  } catch (error) {
    unread = true;
    saying.say("folder-error", "read", String(error));
  }
}

/** The warning is shown only while the write box is ticked; unticked (read only) is the default. */
function renderWriteWarning() {
  const ticked = $("folder-write").checked;
  $("folder-write-warning").textContent = ticked ? WRITE_WARNING : "";
  $("folder-write-warning").hidden = !ticked;
}
$("folder-write").addEventListener("change", renderWriteWarning);

$("folder-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  saying.say("folder-error", "change", "");
  const result = await addFolder(
    {
      name: $("folder-name").value,
      path: $("folder-path").value,
      write: $("folder-write").checked,
    },
    shared.change,
  );
  if ("error" in result) {
    saying.say("folder-error", "change", result.error);
    return;
  }
  $("folder-name").value = "";
  $("folder-path").value = "";
  // Back to read only after each add, so the next folder is not made writable by accident.
  $("folder-write").checked = false;
  renderWriteWarning();
  renderFolders(result);
});

/** The tray's 「添加本地文件夹…」 opens the window here (main.rs `show_folders`). */
window.showFolders = async () => {
  askedToConnect = false;
  await refresh();
  void refreshFolders();
  $("folders").scrollIntoView();
  $("folder-name").focus();
};

/** The app list, drawn from what the runner printed (env values already masked). Text only. */
function renderApps({ apps, held }) {
  const described = describeApps(apps);
  saying.say("app-error", "read", "");
  sayHeld("app-held", describeHeldApps(held));
  $("app-list").replaceChildren(
    ...described.items.map((item) => {
      const row = document.createElement("li");
      const title = document.createElement("strong");
      title.textContent = `${item.name}（${item.kind}，${item.status}）`;
      row.append(title);
      const detail = document.createElement("span");
      detail.className = "detail";
      detail.textContent = item.detail;
      row.append(detail);
      for (const line of item.env) {
        const env = document.createElement("span");
        env.className = "env";
        env.textContent = line;
        row.append(env);
      }
      const actions = document.createElement("div");
      actions.className = "actions";
      const button = (text, label, onClick, danger = false) => {
        const el = document.createElement("button");
        el.type = "button";
        el.textContent = text;
        el.setAttribute("aria-label", label);
        if (danger) el.className = "danger";
        el.addEventListener("click", onClick);
        return el;
      };
      const show = (result) => {
        if ("error" in result) $("app-status").textContent = result.error;
        else if ("apps" in result) {
          $("app-status").textContent = "";
          renderApps(result);
        } else $("app-status").textContent = result.message;
      };
      actions.append(
        button("测试连接", `测试 ${item.name}`, async () => {
          $("app-status").textContent = "正在测试，请稍候…";
          show(await testApp(item.ref, shared.ask));
        }),
        button(item.toggle, `${item.toggle} ${item.name}`, async () => {
          show(await setAppEnabled(item.ref, !item.enabled, shared.change));
        }),
        button(
          "删除",
          item.remove,
          async () => show(await removeApp(item.ref, shared.change)),
          true,
        ),
      );
      row.append(actions);
      return row;
    }),
  );
  $("app-empty").textContent = described.empty ?? "";
}

async function refreshApps() {
  try {
    renderApps(await shared.read("list_apps"));
  } catch (error) {
    unread = true;
    saying.say("app-error", "read", String(error));
  }
}

// --- app discovery (sub-project 3) ---
/** The 发现的应用 list. Names, source labels, a switch and a note: nothing else comes from the runner. */
function renderDiscovered(reply) {
  const described = describeCandidates(reply);
  $("discover-list").replaceChildren(
    ...described.items.map((item) => {
      const row = document.createElement("li");
      row.dataset.disabled = String(item.disabled);
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = item.on;
      box.disabled = item.disabled;
      box.id = `discover-${item.ref}`;
      box.setAttribute("role", "switch");
      const text = document.createElement("label");
      text.className = "text";
      text.htmlFor = box.id;
      const name = document.createElement("strong");
      name.textContent = item.name;
      const source = document.createElement("span");
      source.className = "source";
      source.textContent = item.source;
      text.append(name, source);
      if (item.note) {
        const note = document.createElement("span");
        note.className = "note";
        note.textContent = item.note;
        text.append(note);
      }
      box.addEventListener("change", async () => {
        box.disabled = true;
        saying.say(
          "discover-status",
          "change",
          box.checked ? "正在启用并测试，请稍候…" : "",
        );
        const result = await toggleCandidate(item, box.checked, shared.change);
        saying.say(
          "discover-status",
          "change",
          "error" in result ? result.error : result.message,
        );
        // What the runner now says is the truth: redraw both lists from it.
        await refreshDiscovered();
        await refreshApps();
      });
      row.append(box, text);
      return row;
    }),
  );
  $("discover-empty").textContent = described.empty ?? "";
}

let lastDiscovered;
let scanSeq = 0;
let scansInFlight = 0;
async function refreshDiscovered() {
  const mine = ++scanSeq;
  scansInFlight += 1;
  $("discover-refresh").disabled = true;
  try {
    const reply = await shared.read("discover_apps");
    // A newer scan has been started since: its answer is the one to show.
    if (mine === scanSeq) {
      lastDiscovered = reply;
      renderDiscovered(reply);
      saying.say("discover-status", "read", "");
    }
  } catch (error) {
    if (mine === scanSeq) {
      saying.say("discover-status", "read", String(error));
      // Redraw from the last good answer so no switch stays greyed out.
      renderDiscovered(lastDiscovered);
    }
  } finally {
    scansInFlight -= 1;
    if (scansInFlight === 0) $("discover-refresh").disabled = false;
  }
}
$("discover-refresh").addEventListener("click", () => {
  saying.forget("discover-status");
  // The others too: this is the only button that reads anything again.
  readLists();
});
// --- end app discovery ---

function renderAppKind() {
  const stdio = $("app-kind").value === "stdio";
  $("app-stdio-fields").hidden = !stdio;
  $("app-http-fields").hidden = stdio;
}
$("app-kind").addEventListener("change", renderAppKind);

$("app-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  saying.say("app-error", "change", "");
  const stdio = $("app-kind").value === "stdio";
  const result = await addApp(
    stdio
      ? {
          kind: "stdio",
          name: $("app-name").value,
          command: $("app-command").value,
          args: $("app-args").value,
          env: $("app-env").value,
          cwd: $("app-cwd").value,
        }
      : { kind: "http", name: $("app-name").value, url: $("app-url").value },
    shared.change,
  );
  // The keys are write-only: gone from the field whether or not the add worked.
  $("app-env").value = "";
  if ("error" in result) {
    saying.say("app-error", "change", result.error);
    return;
  }
  $("app-status").textContent = "";
  for (const id of [
    "app-name",
    "app-command",
    "app-args",
    "app-env",
    "app-cwd",
    "app-url",
  ]) {
    $(id).value = "";
  }
  renderApps(result);
});

$("forget").addEventListener("click", () => {
  $("forget-warning").textContent = forgetWarning(
    Boolean(lastView.paired),
    Boolean(lastView.comesBack),
  );
  $("forget-error").textContent = "";
  $("forget").hidden = true;
  $("forget-confirm").hidden = false;
});
$("forget-no").addEventListener("click", () => {
  $("forget-confirm").hidden = true;
  $("forget").hidden = false;
});
$("forget-yes").addEventListener("click", async () => {
  $("forget-yes").disabled = true;
  const error = await forgetServer(invoke);
  $("forget-yes").disabled = false;
  $("forget-confirm").hidden = true;
  $("forget").hidden = false;
  $("forget-error").textContent = error ?? "";
  if (error === null) {
    triedBy = "";
    formRefused = "";
    connectRefused = "";
    $("server-input").value = "";
    connectAccount = "";
    askedToConnect = false;
  }
  await refresh();
});

/**
 * Back to the pairing from before the try, or the service started again.
 *
 * @param {(why: string) => void} refused keeps why it could not be, for where the person pressed
 */
async function restart(refused) {
  statusRefused = "";
  try {
    await invoke("restart");
  } catch (error) {
    refused(String(error));
    await refresh();
    return;
  }
  triedBy = "";
  formRefused = "";
  connectRefused = "";
  askedToConnect = false;
  await refresh();
}
$("form-restart").addEventListener("click", () =>
  restart((why) => {
    formRefused = why;
  }),
);
$("connect-restore").addEventListener("click", () =>
  restart((why) => {
    connectRefused = why;
  }),
);
$("restart").addEventListener("click", () =>
  restart((why) => {
    statusRefused = why;
  }),
);
$("status-again").addEventListener("click", async () => {
  askedToConnect = true;
  await refresh();
  $("connect").scrollIntoView();
});

await refresh();
setInterval(refresh, 1000);
