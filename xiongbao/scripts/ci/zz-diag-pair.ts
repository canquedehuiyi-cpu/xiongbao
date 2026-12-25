const server = process.argv[2] as string;
type Page = { type: string; url: string; title: string; webSocketDebuggerUrl: string };
let page: Page | undefined;
for (let i = 0; i < 60 && !page; i++) {
  const pages = (await fetch("http://127.0.0.1:9223/json").then((r) => r.json()).catch(() => [])) as Page[];
  console.log(JSON.stringify(pages.map((p) => [p.type, p.url, p.title])));
  page = pages.find((p) => p.type === "page" && !p.url.includes("banner"));
  if (!page) await Bun.sleep(1000);
}
if (!page) throw new Error("no page");
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => socket.addEventListener("open", r));
const run = (expression: string) =>
  new Promise<string>((resolve) => {
    socket.addEventListener("message", (e) => resolve(String(e.data)), { once: true });
    socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
  });
await Bun.sleep(2000);
console.log(await run(`JSON.stringify({hidden: document.getElementById("form").hidden, text: document.body.innerText.slice(0,400)})`));
console.log(await run(`(() => { document.getElementById("server-input").value = ${JSON.stringify(server)}; document.getElementById("code-input").value = "test"; document.querySelector("#form button[type=submit]").click(); return "clicked"; })()`));
await Bun.sleep(8000);
console.log(await run(`document.body.innerText.slice(0,600)`));
process.exit(0);
