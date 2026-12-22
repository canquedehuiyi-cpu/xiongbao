import type {
  DesktopPlatform,
  DesktopPoint,
} from "../../../shared/desktop-control";

/**
 * A place in a window's picture (`desktop.click_at`, `desktop.scroll`, `desktop.drag`): where it is on
 * the screen, and what agent-desktop's tree says is there.
 *
 * Both are only as good as the picture: the caller has checked that the window has not moved or
 * changed size since it was taken, that it is in front, and that no listed window covers the place.
 */

export type Rect = { x: number; y: number; width: number; height: number };

/** A window's picture as the latest read took it. */
export type WindowPicture = {
  /** The picture's size as the model saw it. */
  width: number;
  height: number;
  /** Its size as it was taken, before it was made smaller. */
  taken: { width: number; height: number };
  /** The window's bounds then, as `list-windows` gives them. */
  bounds: Rect;
  /** Its whole title then. A browser that went to another page or tab changes nothing else. */
  title: string;
  /** The picture itself, as it was taken. */
  png: Uint8Array;
};

/** Windows' invisible resize border is 7 pixels at 100 %, and grows with the display's scale. */
const BORDER_MAX = 32;
/** What rounding at a scale such as 125 % may put between the border's sides, in pixels. */
const ROUNDING = 2;

/** Whether pictures are laid out as `screenPoint` reads them. A Mac's has the window's shadow around it. */
export function picturesHavePlaces(platform: DesktopPlatform): boolean {
  return platform === "windows";
}

/**
 * Where a place in the picture is on the screen, in the pixels `--xy` takes; undefined when the
 * picture's size does not fit the window's, so that nowhere in it can be told.
 *
 * On Windows a window's bounds (`GetWindowRect`) are in physical pixels and include an invisible border
 * left, right and below, which the picture leaves out: measured 520 × 360 against 506 × 353 (FACTS
 * (e)). The border is therefore half the difference in width, and what is left of the difference in
 * height is above the picture (a maximised window hangs over the screen's edge on all four sides). A
 * picture as big as the bounds (agent-desktop's older way to take one) has no border.
 */
export function screenPoint(
  picture: Pick<WindowPicture, "width" | "height" | "taken" | "bounds">,
  point: DesktopPoint,
): DesktopPoint | undefined {
  const { taken, bounds } = picture;
  const side = (bounds.width - taken.width) / 2;
  const above = bounds.height - taken.height - side;
  if (
    side < 0 ||
    side > BORDER_MAX ||
    above < -ROUNDING ||
    above > side + ROUNDING
  )
    return undefined;
  const top = Math.min(Math.max(above, 0), side);
  const at = takenPoint(picture, point);
  return {
    x: Math.floor(bounds.x + side + at.x),
    y: Math.floor(bounds.y + top + at.y),
  };
}

/**
 * A place in the picture the model saw, in the picture as it was taken. The middle of the pixel, so a
 * picture made smaller is not read towards its top left.
 */
export function takenPoint(
  { width, height, taken }: Pick<WindowPicture, "width" | "height" | "taken">,
  point: DesktopPoint,
): DesktopPoint {
  return {
    x: ((point.x + 0.5) * taken.width) / width,
    y: ((point.y + 0.5) * taken.height) / height,
  };
}

export function inside(rect: Rect, point: DesktopPoint): boolean {
  return (
    point.x >= rect.x &&
    point.x < rect.x + rect.width &&
    point.y >= rect.y &&
    point.y < rect.y + rect.height
  );
}

export function sameRect(a: Rect | undefined, b: Rect | undefined): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height
  );
}

type Node = Record<string, unknown>;

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rectOf(value: unknown): Rect | undefined {
  if (!isNode(value)) return undefined;
  const { x, y, width, height } = value;
  return [x, y, width, height].every(Number.isFinite)
    ? (value as Rect)
    : undefined;
}

/**
 * Roles that hold other controls: their name says which part of the window it is, not what a click
 * there does, so it never tells a place apart.
 */
const HOLDERS: ReadonlySet<string> = new Set([
  "application",
  "article",
  "banner",
  "browser",
  "complementary",
  "contentinfo",
  "dialog",
  "document",
  "drawer",
  "form",
  "grid",
  "group",
  "list",
  "listbox",
  "main",
  "menu",
  "navigation",
  "outline",
  "page",
  "popover",
  "radiogroup",
  "region",
  "scrollarea",
  "search",
  "sheet",
  "table",
  "tablist",
  "tabpanel",
  "toolbar",
  "unknown",
  "webarea",
  "window",
]);

/** What is at a place: the control, when the tree tells one, and every name and role around it. */
export type PlaceFound = {
  /** The one named control there. Absent when there is none, or it cannot be told. */
  control?: { type: string; name: string };
  /** The whole name of everything the place is in, the window itself aside. */
  names: string[];
  roles: string[];
};

/**
 * What agent-desktop's tree (`snapshot --include-bounds`, its `data`) says is at a place on the screen.
 *
 * From the innermost control there outwards, the first named one that is not a mere holder. Not told
 * (no `control`), so that the owner is asked, whenever there is any doubt: a tree that was cut short,
 * nothing there but holders (a drawn canvas, a window whose controls cannot be read), a control that
 * can be pressed and has no name, one around the place that does not say where it is, or two that lie
 * over each other and are not both told.
 */
export function placeIn(data: unknown, point: DesktopPoint): PlaceFound {
  const envelope = isNode(data) ? data : {};
  const names: string[] = [];
  const roles: string[] = [];
  const { tree } = envelope;
  if (!isNode(tree)) return { names, roles };
  let told: PlaceFound["control"];
  let doubt = envelope.complete === false;
  /** Whatever in this node does not say where it is may be at the place, over what does. */
  const suspect = (node: Node) => {
    for (const lost of unplaced(node)) {
      doubt = true;
      if (textOf(lost.name).trim() !== "") names.push(textOf(lost.name));
    }
  };

  /** `path`: the nodes the place is in, without the window. True when it is in this node or below. */
  const walk = (node: Node, path: Node[]): boolean => {
    const rect = rectOf(node.bounds);
    const here = rect !== undefined && inside(rect, point) && !unseen(node);
    const inner = here ? [...path, node] : path;
    if (here) {
      if (textOf(node.name).trim() !== "") names.push(textOf(node.name));
      roles.push(textOf(node.role));
      suspect(node);
    }
    const children = childrenOf(node);
    let below = false;
    for (const child of children) if (walk(child, inner)) below = true;
    if (!here || below) return below;
    // The innermost here. With children it has but that were not read, something may be on it.
    const control = unread(node) ? undefined : namedControl(inner);
    if (!control) doubt = true;
    else told ??= control;
    return true;
  };

  suspect(tree);
  for (const child of childrenOf(tree)) walk(child, []);
  return { ...(told && !doubt ? { control: told } : {}), names, roles };
}

/**
 * The controls in this node, down to the first that say where they are, that do not. A bare holder
 * (no name, no ref, nothing to press, nothing in it left unread) is nothing to click; what is in it
 * counts.
 */
function unplaced(node: Node): Node[] {
  return childrenOf(node).flatMap((child) => {
    if (rectOf(child.bounds) || unseen(child)) return [];
    const counts =
      textOf(child.name).trim() !== "" ||
      typeof child.ref_id === "string" ||
      pressable(child) ||
      unread(child);
    return [...(counts ? [child] : []), ...unplaced(child)];
  });
}

/** It has children, and none of them was read. */
function unread(node: Node): boolean {
  return (
    childrenOf(node).length === 0 &&
    typeof node.children_count === "number" &&
    node.children_count > 0
  );
}

function pressable(node: Node): boolean {
  const actions = node.available_actions;
  return (
    Array.isArray(actions) && actions.some((action) => PRESSED.has(action))
  );
}

function unseen(node: Node): boolean {
  const states = Array.isArray(node.states) ? node.states : [];
  return states.includes("hidden") || states.includes("offscreen");
}

/** What a click does to a control that has it: pressing, choosing, opening, ticking. */
const PRESSED: ReadonlySet<unknown> = new Set([
  "Click",
  "Select",
  "Toggle",
  "Check",
  "Uncheck",
  "Expand",
  "Collapse",
]);

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function childrenOf(node: Node): Node[] {
  return Array.isArray(node.children) ? node.children.filter(isNode) : [];
}

/** The first named control from the innermost outwards. */
function namedControl(path: Node[]): PlaceFound["control"] {
  for (const node of [...path].reverse()) {
    const type = textOf(node.role);
    const name = textOf(node.name);
    const actions = Array.isArray(node.available_actions)
      ? node.available_actions
      : [];
    // A holder text can be put into is a text box (Notepad's page is a `document`).
    const holder = HOLDERS.has(type) && !actions.includes("SetValue");
    if (!holder && name.trim() !== "") return { type, name };
    // One that can be pressed, with no name: what is around it does not say what it does. A page draws
    // its icon buttons as a `group` often enough that the role does not tell.
    if (
      name.trim() === "" &&
      (holder ? pressable(node) : typeof node.ref_id === "string")
    )
      return undefined;
  }
  return undefined;
}
