// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { nth } from "@/test";
import { primeSpeechSynthesis, speakOnce, stopSpeaking } from "./useNavigationVoice";

class FakeUtterance {
  text: string;
  lang = "";
  volume = 1;
  voice: unknown = null;
  constructor(text: string) {
    this.text = text;
  }
}

afterEach(() => vi.unstubAllGlobals());

describe("speakOnce", () => {
  it.each([
    [{}, ["cancel", "speak"]],
    [{ wait: true }, ["speak"]],
  ])("speaks in the language of the trip, with %o in the order %o", (options, expected) => {
    const order: string[] = [];
    const speak = vi.fn((_utterance: FakeUtterance) => {
      order.push("speak");
    });
    vi.stubGlobal("window", {
      speechSynthesis: { speak, cancel: () => order.push("cancel") },
      SpeechSynthesisUtterance: FakeUtterance,
    });
    vi.stubGlobal("navigator", {});
    speakOnce("Turn right", "de", null, options);
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak.mock.calls[0]?.[0]).toMatchObject({ text: "Turn right", lang: "de" });
    expect(order).toEqual(expected);
  });

  it("is a no-op without speechSynthesis", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", {});
    expect(() => speakOnce("hi", "en")).not.toThrow();
    expect(stopSpeaking).not.toThrow();
  });
});

describe("primeSpeechSynthesis", () => {
  it("speaks a silent utterance to unlock TTS", () => {
    const speak = vi.fn();
    vi.stubGlobal("window", {
      speechSynthesis: { speak, cancel: vi.fn() },
      SpeechSynthesisUtterance: FakeUtterance,
    });
    vi.stubGlobal("navigator", {});
    primeSpeechSynthesis();
    expect(speak).toHaveBeenCalledTimes(1);
    expect((nth(speak.mock.calls, 0)[0] as FakeUtterance).volume).toBe(0);
  });

  it("is a no-op without speechSynthesis", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", {});
    expect(() => primeSpeechSynthesis()).not.toThrow();
  });
});
