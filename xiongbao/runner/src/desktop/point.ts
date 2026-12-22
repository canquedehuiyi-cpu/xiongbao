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
};

/** Windows' invisible resize border is 7 pixels at 100 %, and grows with the display's scale. */
const BORDER_MAX = 32;

/** Whether pictures are laid out as `screenPoint` reads them. A Mac's has the window's shadow around it. */
export function picturesHavePlaces(platform: DesktopPlatform): boolean {
  return platform === "windows";
}

/**
 * Where a place in the picture is on the screen, in the pixels `--xy` takes; undefined when it is
 * outside the picture, or the picture's size does not fit the window's.
 *
 * On Windows a window's bounds (`GetWindowRect`) are in physical pixels and include an invisible border
 * left, right and below, which the picture leaves out: measured 520 × 360 against 506 × 353 (FACTS
 * (e)). The border is therefore half the difference in width, and what is left of the difference in
 * height is above the picture (a maximised window hangs over the screen's edge on all four sides). A
 * picture as big as the bounds (agent-desktop's older way to take one) has no border.
 */
export function screenPoint(
  picture: WindowPicture,
  point: DesktopPoint,
): DesktopPoint | undefined {
  const { width, height, taken, bounds } = picture;
  if (!inside({ x: 0, y: 0, width, height }, point)) return undefined;
  const side = (bounds.width - taken.width) / 2;
  const top = bounds.height - taken.height - side;
  if (side < 0 || side > BORDER_MAX || top < 0 || top > side) return undefined;
  // The middle of the picture's pixel, so a picture made smaller is not read towards its top left.
  return {
    x: Math.floor(bounds.x + side + ((point.x + 0.5) * taken.width) / width),
    y: Math.floor(bounds.y + top + ((point.y + 0.5) * taken.height) / height),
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
 * can be acted on and has no name, or two that lie over each other and are not both told.
 */
export function placeIn(data: unknown, point: DesktopPoint): PlaceFound {
  const envelope = isNode(data) ? data : {};
  const names: string[] = [];
  const roles: string[] = [];
  const { tree } = envelope;
  if (!isNode(tree)) return { names, roles };
  let told: PlaceFound["control"];
  let doubt = envelope.complete === false;

  /** `path`: the nodes the place is in, without the window. True when it is in this node or below. */
  const walk = (node: Node, path: Node[]): boolean => {
    const states = Array.isArray(node.states) ? node.states : [];
    const rect = rectOf(node.bounds);
    const here =
      rect !== undefined &&
      inside(rect, point) &&
      !states.includes("hidden") &&
      !states.includes("offscreen");
    const inner = here ? [...path, node] : path;
    if (here) {
      if (textOf(node.name).trim() !== "") names.push(textOf(node.name));
      roles.push(textOf(node.role));
    }
    const children = childrenOf(node);
    let below = false;
    for (const child of children) if (walk(child, inner)) below = true;
    if (!here || below) return below;
    // The innermost here. With children it has but that were not read, something may be on it.
    const cut =
      children.length === 0 &&
      typeof node.children_count === "number" &&
      node.children_count > 0;
    const control = cut ? undefined : namedControl(inner);
    if (!control) doubt = true;
    else told ??= control;
    return true;
  };

  for (const child of childrenOf(tree)) walk(child, []);
  return { ...(told && !doubt ? { control: told } : {}), names, roles };
}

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
    // A holder text can be put into is a text box (Notepad's page is a `document`).
    const holder =
      HOLDERS.has(type) &&
      !(
        Array.isArray(node.available_actions) &&
        node.available_actions.includes("SetValue")
      );
    if (!holder && name.trim() !== "") return { type, name };
    // One that can be acted on, with no name: what is around it does not say what it does.
    if (!holder && typeof node.ref_id === "string") return undefined;
  }
  return undefined;
}
