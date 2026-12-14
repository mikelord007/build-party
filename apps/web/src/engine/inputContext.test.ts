// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { FocusManager, PressedKeys, contextFor, isTextEntry, keyToCommand, movementFromKeys, opensTextField } from "./inputContext";

const key = (code: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({ code, key: code, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });

describe("isTextEntry / contextFor (spec 4.1)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });
  it("treats text inputs, textareas and contenteditable as text entry", () => {
    document.body.innerHTML = `<input id="t" type="text"><input id="s" type="search"><input id="c" type="checkbox"><textarea id="a"></textarea><div id="e" contenteditable="true"></div><button id="b"></button>`;
    const $ = (id: string) => document.getElementById(id);
    expect(isTextEntry($("t"))).toBe(true);
    expect(isTextEntry($("s"))).toBe(true);
    expect(isTextEntry($("a"))).toBe(true);
    expect(isTextEntry($("e"))).toBe(true);
    expect(isTextEntry($("c"))).toBe(false);
    expect(isTextEntry($("b"))).toBe(false);
    expect(isTextEntry(null)).toBe(false);
  });
  it("walk only when the canvas is focused and no dialog is open", () => {
    document.body.innerHTML = `<canvas id="w" tabindex="0"></canvas><textarea id="p"></textarea><button id="b"></button>`;
    const canvas = document.getElementById("w")!;
    expect(contextFor(canvas, canvas, false)).toBe("walk");
    expect(contextFor(canvas, canvas, true)).toBe("ui");
    expect(contextFor(document.getElementById("p"), canvas, false)).toBe("type");
    expect(contextFor(document.getElementById("p"), canvas, true)).toBe("type");
    expect(contextFor(document.getElementById("b"), canvas, false)).toBe("ui");
    expect(contextFor(document.body, canvas, false)).toBe("ui");
  });
});

describe("keyToCommand", () => {
  it("maps the walk-context shortcuts in Build", () => {
    expect(keyToCommand(key("Enter"), "build")).toBe("prompt.open");
    expect(keyToCommand(key("Slash"), "build")).toBe("prompt.slash");
    expect(keyToCommand(key("Slash", { shiftKey: true }), "build")).toBe("help");
    expect(keyToCommand(key("KeyT"), "build")).toBe("chat.open");
    expect(keyToCommand(key("Digit2"), "build")).toBe("tool.mark");
    expect(keyToCommand(key("KeyX"), "build")).toBe("gizmo.scale");
    expect(keyToCommand(key("KeyF"), "build")).toBe("fly.toggle");
    expect(keyToCommand(key("Escape"), "build")).toBe("escape");
    expect(keyToCommand(key("Delete"), "build")).toBe("delete");
  });
  it("leaves movement keys to the pressed-key set", () => {
    for (const c of ["KeyW", "KeyA", "KeyS", "KeyD", "Space", "ShiftLeft", "ArrowUp"]) expect(keyToCommand(key(c), "build")).toBeNull();
  });
  it("uses Ctrl/Meta for undo, redo, duplicate and find", () => {
    expect(keyToCommand(key("KeyZ", { ctrlKey: true }), "build")).toBe("undo");
    expect(keyToCommand(key("KeyZ", { ctrlKey: true, shiftKey: true }), "build")).toBe("redo");
    expect(keyToCommand(key("KeyY", { metaKey: true }), "build")).toBe("redo");
    expect(keyToCommand(key("KeyD", { ctrlKey: true }), "build")).toBe("duplicate");
    expect(keyToCommand(key("KeyF", { ctrlKey: true }), "build")).toBe("find");
  });
  it("Alt+keys nudge the selection in Build only", () => {
    expect(keyToCommand(key("ArrowUp", { altKey: true }), "build")).toBe("nudge.north");
    expect(keyToCommand(key("PageDown", { altKey: true }), "build")).toBe("nudge.down");
    expect(keyToCommand(key("KeyQ", { altKey: true }), "build")).toBe("nudge.rotLeft");
    expect(keyToCommand(key("ArrowUp", { altKey: true }), "play")).toBeNull();
  });
  it("Play mode: Enter opens Team chat, Tab is the scoreboard, Build tools are off", () => {
    expect(keyToCommand(key("Enter"), "play")).toBe("chat.open");
    expect(keyToCommand(key("Tab"), "play")).toBe("scoreboard");
    expect(keyToCommand(key("Tab"), "build")).toBeNull();
    expect(keyToCommand(key("Digit1"), "play")).toBeNull();
    expect(keyToCommand(key("KeyD", { ctrlKey: true }), "play")).toBeNull();
    expect(keyToCommand(key("KeyB"), "play")).toBe("mode.build");
  });
  it("marks the field openers so the opening key is not typed (rule 4)", () => {
    expect(opensTextField("prompt.open")).toBe(true);
    expect(opensTextField("prompt.slash")).toBe(true);
    expect(opensTextField("chat.open")).toBe(true);
    expect(opensTextField("undo")).toBe(false);
  });
});

describe("movementFromKeys / PressedKeys", () => {
  it("W forward, D right, diagonals normalised", () => {
    expect(movementFromKeys(new Set(["KeyW"]), false).move).toEqual([0, 1]);
    expect(movementFromKeys(new Set(["ArrowRight"]), false).move).toEqual([1, 0]);
    const d = movementFromKeys(new Set(["KeyW", "KeyD"]), false).move;
    expect(Math.hypot(d[0], d[1])).toBeCloseTo(1, 5);
  });
  it("Space jumps on foot and climbs while flying; C descends", () => {
    expect(movementFromKeys(new Set(["Space"]), false)).toMatchObject({ jump: true, flyUp: false });
    expect(movementFromKeys(new Set(["Space"]), true)).toMatchObject({ jump: false, flyUp: true });
    expect(movementFromKeys(new Set(["KeyC"]), true).flyDown).toBe(true);
    expect(movementFromKeys(new Set(["ShiftLeft", "KeyE"]), false)).toMatchObject({ sprint: true, interact: true });
  });
  it("only tracks movement codes and clears completely", () => {
    const p = new PressedKeys();
    p.down("KeyW");
    p.down("KeyQ");
    expect(p.set.has("KeyW")).toBe(true);
    expect(p.set.has("KeyQ")).toBe(false);
    p.clear();
    expect(p.size).toBe(0);
  });
});

describe("FocusManager (single owner of the input context)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });
  it("follows focus: canvas = walk, prompt = type (typing never moves), button = ui", () => {
    document.body.innerHTML = `<canvas id="w" tabindex="0"></canvas><textarea id="p"></textarea><button id="b">x</button>`;
    const fm = new FocusManager(document);
    const canvas = document.getElementById("w") as HTMLCanvasElement;
    fm.setCanvas(canvas);
    const seen: string[] = [];
    fm.subscribe((c) => seen.push(c));
    canvas.focus();
    expect(fm.context).toBe("walk");
    (document.getElementById("p") as HTMLTextAreaElement).focus();
    expect(fm.context).toBe("type");
    (document.getElementById("b") as HTMLButtonElement).focus();
    expect(fm.context).toBe("ui");
    canvas.focus();
    expect(fm.context).toBe("walk");
    expect(seen).toEqual(["walk", "type", "ui", "walk"]);
    fm.dispose();
  });
  it("an open dialog turns walk into ui and restores it on close", () => {
    document.body.innerHTML = `<canvas id="w" tabindex="0"></canvas>`;
    const fm = new FocusManager(document);
    const canvas = document.getElementById("w") as HTMLCanvasElement;
    fm.setCanvas(canvas);
    canvas.focus();
    fm.dialog(1);
    expect(fm.context).toBe("ui");
    fm.dialog(1);
    fm.dialog(-1);
    expect(fm.context).toBe("ui");
    fm.dialog(-1);
    expect(fm.context).toBe("walk");
    fm.dialog(-1);
    expect(fm.dialogOpen).toBe(false);
    fm.dispose();
  });
  it("stops listening after dispose", () => {
    document.body.innerHTML = `<canvas id="w" tabindex="0"></canvas><textarea id="p"></textarea>`;
    const fm = new FocusManager(document);
    fm.setCanvas(document.getElementById("w"));
    let calls = 0;
    fm.subscribe(() => calls++);
    fm.dispose();
    (document.getElementById("p") as HTMLTextAreaElement).focus();
    expect(calls).toBe(0);
  });
});

describe("InputController interact latch", () => {
  it("a quick E tap between two movement samples still reads as one interact", async () => {
    const { InputController } = await import("./input");
    const canvas = document.createElement("canvas");
    document.body.appendChild(canvas);
    const noop = () => {};
    const ic = new InputController(canvas, { command: noop, look: noop, zoom: noop, click: noop, dragStart: noop, dragMove: noop, dragEnd: noop, hover: noop, pointerLockChange: noop, keysCleared: noop, altWheel: noop });
    ic.mode = "play";
    expect(ic.movement().interact).toBe(false);
    canvas.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyE", key: "e" }));
    canvas.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyE", key: "e" }));
    expect(ic.movement().interact).toBe(true);
    expect(ic.movement().interact).toBe(false);
    ic.touchButton("interact", true);
    ic.touchButton("interact", false);
    expect(ic.movement().interact).toBe(true);
    expect(ic.movement().interact).toBe(false);
    ic.dispose();
    canvas.remove();
  });
  it("a right-press while the pointer is locked does not try pointer capture (it throws InvalidStateError)", async () => {
    const { InputController } = await import("./input");
    const canvas = document.createElement("canvas");
    document.body.appendChild(canvas);
    let captures = 0;
    canvas.setPointerCapture = () => {
      captures++;
      throw new DOMException("locked", "InvalidStateError");
    };
    const noop = () => {};
    const ic = new InputController(canvas, { command: noop, look: noop, zoom: noop, click: noop, dragStart: noop, dragMove: noop, dragEnd: noop, hover: noop, pointerLockChange: noop, keysCleared: noop, altWheel: noop });
    ic.setMode("play");
    Object.defineProperty(document, "pointerLockElement", { configurable: true, get: () => canvas });
    document.dispatchEvent(new Event("pointerlockchange"));
    const down = new MouseEvent("pointerdown", { button: 2, clientX: 10, clientY: 10 });
    Object.defineProperty(down, "pointerId", { value: 1 });
    Object.defineProperty(down, "pointerType", { value: "mouse" });
    expect(() => canvas.dispatchEvent(down)).not.toThrow();
    expect(captures).toBe(0);
    Object.defineProperty(document, "pointerLockElement", { configurable: true, get: () => null });
    document.exitPointerLock = () => {};
    ic.dispose();
    canvas.remove();
  });
});
