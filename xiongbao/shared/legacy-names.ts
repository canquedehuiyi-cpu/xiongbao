import { rot13 } from "./rot13";

/*
 * Values kept for old data: what stored rows and systems out of reach still carry, and this release
 * keeps reading. An append-only audit trail, an approval record whose summary covers the tool it names,
 * an app already installed on somebody's phone, a third party's registry, an operator's own env file:
 * none can be rewritten from here. Each value is read, never written, and each use says why it stays.
 *
 * They are stored encoded (shared/rot13.ts) and decoded once, when this module loads, so the values
 * compared at run time are exactly the ones stored.
 */

/** The prefix a built-in tool's ref carries in older approval and audit rows (`<prefix>share_private_information`). */
export const LEGACY_TOOL_REF_PREFIX = rot13("bcraobg/");

/** The private-information tool's ref as older approval and audit rows carry it. */
export const LEGACY_PRIVATE_SHARE_TOOL_REF = `${LEGACY_TOOL_REF_PREFIX}share_private_information`;

/** The reserved actor prefix older audit rows carry for changes the product made by itself. */
export const LEGACY_SYSTEM_MARKER_PREFIX = rot13("bcraobg:");

/** The custom URL scheme older native-app builds registered with the phone. */
export const LEGACY_NATIVE_APP_SCHEME = rot13("bcraobgzbovyr://");

/** The suffix on older Composio auth configs this deployment created. */
export const LEGACY_COMPOSIO_CONFIG_SUFFIX = rot13("(BcraObg)");

/** The legacy tenant package directory, which an operator's TENANT_PACKAGE_DIR may still name. */
export const LEGACY_TENANT_PACKAGE_DIRECTORY = rot13("dbqrejnxr");
