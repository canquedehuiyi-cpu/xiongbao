import { describe, expect, test } from "bun:test";
import {
  picturesHavePlaces,
  placeIn,
  screenPoint,
  type WindowPicture,
} from "../src/desktop/point";

/* A place in a window's picture: where it is on the screen, and what the tree says is there. */

const picture = (more: Partial<WindowPicture> = {}): WindowPicture => ({
  width: 506,
  height: 353,
  taken: { width: 506, height: 353 },
  // Measured on CI (FACTS (e)): the bounds have the invisible border, the picture does not.
  bounds: { x: 78, y: 78, width: 520, height: 360 },
  ...more,
});

describe("screenPoint", () => {
  test("the invisible border is left, right and below, not above", () => {
    expect(screenPoint(picture(), { x: 0, y: 0 })).toEqual({ x: 85, y: 78 });
    expect(screenPoint(picture(), { x: 505, y: 352 })).toEqual({
      x: 590,
      y: 430,
    });
  });

  test("a picture made smaller is read in the window's pixels, at the middle of its own", () => {
    const small = picture({
      width: 1280,
      height: 720,
      taken: { width: 2560, height: 1440 },
      bounds: { x: 0, y: 0, width: 2560, height: 1440 },
    });
    expect(screenPoint(small, { x: 0, y: 0 })).toEqual({ x: 1, y: 1 });
    expect(screenPoint(small, { x: 640, y: 360 })).toEqual({ x: 1281, y: 721 });
    expect(screenPoint(small, { x: 1279, y: 719 })).toEqual({
      x: 2559,
      y: 1439,
    });
  });

  test("a maximised window hangs over the screen on all four sides", () => {
    const maximised = picture({
      width: 1024,
      height: 720,
      taken: { width: 1024, height: 720 },
      bounds: { x: -8, y: -8, width: 1040, height: 736 },
    });
    expect(screenPoint(maximised, { x: 0, y: 0 })).toEqual({ x: 0, y: 0 });
  });

  test("a window on a display left of the primary one has negative places", () => {
    const left = picture({
      bounds: { x: -1000, y: 40, width: 520, height: 360 },
    });
    expect(screenPoint(left, { x: 10, y: 10 })).toEqual({ x: -983, y: 50 });
  });

  test("outside the picture, or a picture that does not fit the window: nowhere", () => {
    for (const point of [
      { x: -1, y: 0 },
      { x: 506, y: 0 },
      { x: 0, y: 353 },
    ])
      expect(screenPoint(picture(), point)).toBeUndefined();
    for (const taken of [
      // A Mac's picture has the window's shadow around it: bigger than the bounds.
      { width: 632, height: 472 },
      // Another window's, or the window changed size.
      { width: 300, height: 353 },
      { width: 506, height: 200 },
    ])
      expect(screenPoint(picture({ taken }), { x: 1, y: 1 })).toBeUndefined();
  });

  test("only Windows pictures are laid out so", () => {
    expect(picturesHavePlaces("windows")).toBe(true);
    expect(picturesHavePlaces("macos")).toBe(false);
    expect(picturesHavePlaces("linux")).toBe(false);
  });
});

const rect = (x: number, y: number, width: number, height: number) => ({
  x,
  y,
  width,
  height,
});
const tree = (children: unknown[], more: Record<string, unknown> = {}) => ({
  complete: true,
  tree: {
    role: "window",
    name: "发送记录",
    bounds: rect(0, 0, 500, 500),
    children,
  },
  ...more,
});
const HERE = { x: 50, y: 50 };

describe("placeIn", () => {
  test("the innermost named control, and every name around it but the window's", () => {
    expect(
      placeIn(
        tree([
          {
            role: "toolbar",
            name: "工具",
            bounds: rect(0, 0, 200, 100),
            children: [
              {
                role: "button",
                name: "保存",
                ref_id: "@s1:e1",
                bounds: rect(40, 40, 40, 20),
                children: [{ role: "image", bounds: rect(45, 45, 10, 10) }],
              },
              {
                role: "button",
                name: "删除",
                ref_id: "@s1:e2",
                bounds: rect(100, 40, 40, 20),
              },
            ],
          },
        ]),
        HERE,
      ),
    ).toEqual({
      control: { type: "button", name: "保存" },
      names: ["工具", "保存"],
      roles: ["toolbar", "button", "image"],
    });
  });

  test("nothing but holders there: not told (a drawn canvas, a window that lists no controls)", () => {
    for (const children of [
      [],
      [{ role: "group", name: "画布", bounds: rect(0, 0, 500, 500) }],
      [{ role: "document", name: "网页", bounds: rect(0, 0, 500, 500) }],
      [{ role: "button", name: "没有位置" }],
    ])
      expect(placeIn(tree(children), HERE).control).toBeUndefined();
  });

  test("a page text can be put into is a text box", () => {
    expect(
      placeIn(
        tree([
          {
            role: "document",
            name: "文本编辑器",
            ref_id: "@s1:e1",
            available_actions: ["SetValue", "SetFocus"],
            bounds: rect(0, 0, 500, 500),
          },
        ]),
        HERE,
      ).control,
    ).toEqual({ type: "document", name: "文本编辑器" });
  });

  test("a control to act on with no name is not told by the row it is in", () => {
    const found = placeIn(
      tree([
        {
          role: "row",
          name: "张三",
          ref_id: "@s1:e1",
          bounds: rect(0, 40, 300, 30),
          children: [
            { role: "button", ref_id: "@s1:e2", bounds: rect(45, 45, 20, 20) },
          ],
        },
      ]),
      HERE,
    );
    expect(found.control).toBeUndefined();
    expect(found.names).toEqual(["张三"]);
  });

  test("two over each other: every name counts, and both must be told", () => {
    const under = {
      role: "button",
      name: "发送",
      ref_id: "@s1:e1",
      bounds: rect(0, 0, 100, 100),
    };
    const both = placeIn(
      tree([
        under,
        {
          role: "link",
          name: "帮助",
          ref_id: "@s1:e2",
          bounds: rect(40, 40, 20, 20),
        },
      ]),
      HERE,
    );
    expect(both.names).toEqual(["发送", "帮助"]);
    expect(both.control).toBeDefined();
    expect(
      placeIn(
        tree([under, { role: "group", bounds: rect(0, 0, 99, 99) }]),
        HERE,
      ).control,
    ).toBeUndefined();
  });

  test("a child drawn outside its parent is found; a hidden or offscreen one is not there", () => {
    const child = {
      role: "menuitem",
      name: "删除",
      ref_id: "@s1:e2",
      bounds: rect(40, 40, 60, 20),
    };
    const parent = (more: Record<string, unknown>) => [
      {
        role: "button",
        name: "更多",
        ref_id: "@s1:e1",
        bounds: rect(300, 300, 20, 20),
        children: [{ ...child, ...more }],
      },
    ];
    expect(placeIn(tree(parent({})), HERE).names).toEqual(["删除"]);
    expect(
      placeIn(tree(parent({ states: ["offscreen"] })), HERE).names,
    ).toEqual([]);
  });

  test("a tree cut short is in doubt: the whole of it, or below the innermost control", () => {
    const button = {
      role: "button",
      name: "保存",
      ref_id: "@s1:e1",
      bounds: rect(0, 0, 100, 100),
    };
    expect(placeIn(tree([button]), HERE).control).toBeDefined();
    expect(
      placeIn(tree([button], { complete: false }), HERE).control,
    ).toBeUndefined();
    expect(
      placeIn(tree([{ ...button, children_count: 3 }]), HERE).control,
    ).toBeUndefined();
    for (const data of [undefined, null, {}, { tree: "x" }])
      expect(placeIn(data, HERE)).toEqual({ names: [], roles: [] });
  });
});
