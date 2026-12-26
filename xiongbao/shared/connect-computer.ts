/**
 * Offering to connect the person's own computer, at the moment a task needs it.
 *
 * Nobody is asked to connect a computer to start chatting (2026-12-26). The desktop and local-app tools
 * are offered only once a machine is paired, so without this a Bot asked for something on the person's
 * computer has no tool to be refused and could only say it cannot: this call is what draws the card.
 */
export const OFFER_CONNECT_COMPUTER_TOOL = "offer_connect_computer";

/**
 * What the web page opens to ask the desktop client for its own 「连接这台电脑」 window. The client
 * answers it itself (`desktop-device/src-tauri/src/workspace.rs`, `CONNECT_PATH`); no server serves it,
 * and it carries nothing.
 */
export const DEVICE_CLIENT_CONNECT_PATH = "/__xiongbao-device/connect";
