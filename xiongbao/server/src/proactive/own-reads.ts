/**
 * XiongBao's own reads a proactive run may call, by the bare name XiongBao gives them. Writing memory
 * goes through the check-in's own tool.
 *
 * BY NAME AND NEVER BY REF. A connector tool's name is always `mcp__<server>__<tool>` and its ref
 * `<server>/<tool>`, so no connector can carry one of these names. The ref `memory/recall_personal_memory`
 * used to be on this list too, and a server added by URL under the id `memory` with a tool of that
 * name would have passed as the person's own memory. That id is reserved now as well
 * (`addCustomServer` in `plugins/store.ts`).
 */
export const PROACTIVE_OWN_READS: ReadonlySet<string> = new Set([
  "recall_personal_memory",
]);

/**
 * XiongBao's own reads a goal on trial may call besides, which a goal's real run reaches for and
 * which change nothing: its skills, the conversation's attachments, the person's knowledge and the
 * project wiki, and a web search. Not a check-in's, which reads only what the person connected. By
 * name, for the reason given above.
 *
 * NOT `web_fetch`: a trial reads untrusted event data beside the person's own apps, and a fetch of a
 * URL the event names, with what it read in the query, would send it out. A search goes only to the
 * deployment's own provider.
 */
export const TRIAL_OWN_READS: ReadonlySet<string> = new Set([
  "read_skill",
  "read_attachment",
  "search_knowledge",
  "search_project_wiki",
  "read_project_wiki",
  "web_search",
]);
