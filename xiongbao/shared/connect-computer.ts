/**
 * Offering to connect the person's own computer, at the moment a task needs it.
 *
 * Nobody is asked to connect a computer to start chatting (2026-12-26). The desktop and local-app tools
 * are offered only once a machine is paired, so without this a Bot asked for something on the person's
 * computer has no tool to be refused and could only say it cannot: this call is what draws the card.
 */
export const OFFER_CONNECT_COMPUTER_TOOL = "offer_connect_computer";

/**
 * What the call answers when the computer came on by itself since the turn began: there is nothing to
 * offer, and the Bot does the task in this same turn. The page knows it by these words and draws no
 * card: one drawn here would ask the Bot, in the person's name, for what it has just done.
 */
export const COMPUTER_ALREADY_CONNECTED =
  "对方已经连接了电脑，不用再展示卡片。请直接用电脑上的工具继续。";

/**
 * What the web page opens to ask the desktop client for its own 「连接这台电脑」 window. The client
 * answers it itself (`desktop-device/src-tauri/src/workspace.rs`, `CONNECT_PATH`); no server serves it,
 * and it carries nothing.
 */
export const DEVICE_CLIENT_CONNECT_PATH = "/__xiongbao-device/connect";
