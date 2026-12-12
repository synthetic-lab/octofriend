import { describe, expect, it } from "bun:test";
import { getEventListeners } from "node:events";
import { combineSignals } from "./signals.ts";

describe("combineSignals", () => {
  it("aborts when any input signal aborts", () => {
    const first = new AbortController();
    const second = new AbortController();
    const combined = combineSignals([first.signal, second.signal]);

    expect(combined.aborted).toBe(false);
    second.abort();
    expect(combined.aborted).toBe(true);
  });

  it("is already aborted when an input is already aborted", () => {
    const controller = new AbortController();
    controller.abort();

    const combined = combineSignals([controller.signal]);

    expect(combined.aborted).toBe(true);
  });

  it("does not retain abort listeners on long-lived input signals", () => {
    const first = new AbortController();
    const second = new AbortController();
    const combinedSignals: AbortSignal[] = [];

    for (let i = 0; i < 20; i++) {
      combinedSignals.push(combineSignals([first.signal, second.signal]));
    }

    expect(getEventListeners(first.signal, "abort")).toHaveLength(0);
    expect(getEventListeners(second.signal, "abort")).toHaveLength(0);

    first.abort();
    for (const signal of combinedSignals) {
      expect(signal.aborted).toBe(true);
    }
  });
});
