import { describe, expect, it } from "bun:test";
import { Input } from "./input.ts";

describe("Input", () => {
  it("resolves wait() immediately when items are already buffered", async () => {
    const input = new Input<string>();
    input.push("a");
    await expect(input.wait()).resolves.toBeUndefined();
  });

  it("resolves all concurrent waiters when a push arrives", async () => {
    const input = new Input<string>();
    let firstResolved = false;
    let secondResolved = false;
    const first = input.wait().then(() => {
      firstResolved = true;
    });
    const second = input.wait().then(() => {
      secondResolved = true;
    });

    input.push("a");

    await Promise.all([first, second]);
    expect(firstResolved).toBe(true);
    expect(secondResolved).toBe(true);
  });

  it("take() drains only what is currently buffered", () => {
    const input = new Input<string>();
    expect(input.peek()).toEqual([]);
    input.push("a");
    input.push("b");
    expect(input.peek()).toEqual(["a", "b"]);
    expect(input.take()).toEqual(["a", "b"]);
    expect(input.peek()).toEqual([]);
  });

  it("keeps later pushes buffered instead of losing them", () => {
    const input = new Input<string>();
    input.push("first");
    input.push("second");
    expect(input.peek()).toEqual(["first", "second"]);
    expect(input.take()).toEqual(["first", "second"]);
  });
});
