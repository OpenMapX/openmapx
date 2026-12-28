import { describe, expect, it } from "vitest";
import { sessionDevice } from "./session-device";

const WEBKIT = "AppleWebKit/605.1.15 (KHTML, like Gecko)";
const BLINK = "AppleWebKit/537.36 (KHTML, like Gecko)";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)";
const IPAD = "Mozilla/5.0 (iPad; CPU OS 17_7 like Mac OS X)";
const ANDROID = "Mozilla/5.0 (Linux; Android 10; K)";

describe("sessionDevice", () => {
  it.each([
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0",
      "Firefox",
      "Windows",
    ],
    [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0",
      "Firefox",
      "macOS",
    ],
    [
      "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0",
      "Firefox",
      "Linux",
    ],
    ["Mozilla/5.0 (Android 16; Mobile; rv:146.0) Gecko/146.0 Firefox/146.0", "Firefox", "Android"],
    [`${IPHONE} ${WEBKIT} FxiOS/146.0 Mobile/15E148 Safari/605.1.15`, "Firefox", "iOS"],
    [`${WINDOWS} ${BLINK} Chrome/143.0.0.0 Safari/537.36`, "Chrome", "Windows"],
    [`${MAC} ${BLINK} Chrome/143.0.0.0 Safari/537.36`, "Chrome", "macOS"],
    [`Mozilla/5.0 (X11; Linux x86_64) ${BLINK} Chrome/143.0.0.0 Safari/537.36`, "Chrome", "Linux"],
    [
      `Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) ${BLINK} Chrome/143.0.0.0 Safari/537.36`,
      "Chrome",
      "ChromeOS",
    ],
    [`${ANDROID} ${BLINK} Chrome/143.0.0.0 Mobile Safari/537.36`, "Chrome", "Android"],
    [`${IPHONE} ${WEBKIT} CriOS/143.0.7499.92 Mobile/15E148 Safari/604.1`, "Chrome", "iOS"],
    [`${WINDOWS} ${BLINK} Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0`, "Edge", "Windows"],
    [`${ANDROID} ${BLINK} Chrome/143.0.0.0 Mobile Safari/537.36 EdgA/143.0.0.0`, "Edge", "Android"],
    [
      `${IPHONE} ${WEBKIT} Version/18.0 EdgiOS/143.0.3650.75 Mobile/15E148 Safari/604.1`,
      "Edge",
      "iOS",
    ],
    [`${IPHONE} ${WEBKIT} Version/26.1 Mobile/15E148 Safari/604.1`, "Safari", "iOS"],
    [`${IPAD} ${WEBKIT} Version/17.7 Mobile/15E148 Safari/604.1`, "Safari", "iPadOS"],
    [
      `${ANDROID} ${BLINK} SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36`,
      "Samsung Internet",
      "Android",
    ],
    [`${WINDOWS} ${BLINK} Chrome/142.0.0.0 Safari/537.36 OPR/126.0.0.0`, "Opera", "Windows"],
    [`${ANDROID} ${BLINK} Chrome/142.0.0.0 Mobile Safari/537.36 OPR/93.0.0.0`, "Opera", "Android"],
    [`${IPHONE} ${WEBKIT} Version/18.5 Mobile/15E148 Safari/604.1 OPT/6.1.0`, "Opera", "iOS"],
  ])("recognises %s", (userAgent, browser, system) => {
    expect(sessionDevice(userAgent)).toEqual({ browser, system });
  });

  it("does not claim a Mac for WebKit, which reports one on an iPad too", () => {
    expect(sessionDevice(`${MAC} ${WEBKIT} Version/26.1 Safari/605.1.15`)).toEqual({
      browser: "Safari",
      system: "macOS/iPadOS",
    });
    expect(sessionDevice(`${MAC} ${WEBKIT} CriOS/143.0.7499.92 Safari/605.1.15`)).toEqual({
      browser: "Chrome",
      system: "macOS/iPadOS",
    });
  });

  it.each([
    // The phone app's own web view.
    [
      `Mozilla/5.0 (Linux; Android 16; Pixel 9 Build/BP2A.250805.005; wv) ${BLINK} Version/4.0 Chrome/143.0.7499.52 Mobile Safari/537.36`,
      "Android",
    ],
    [`${IPHONE} ${WEBKIT} Mobile/15E148`, "iOS"],
    // Browsers that carry another one's name beside their own.
    [`${WINDOWS} ${BLINK} Chrome/142.0.0.0 Safari/537.36 Vivaldi/7.7.3851.56`, "Windows"],
    [`${IPHONE} ${WEBKIT} Version/18.5 Mobile/15E148 DuckDuckGo/7 Safari/605.1.15`, "iOS"],
    [`Mozilla/5.0 (X11; Linux x86_64) ${WEBKIT} Version/18.5 Safari/605.1.15`, "Linux"],
    [
      "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0 SeaMonkey/2.53",
      "Linux",
    ],
  ])("names only the system of %s", (userAgent, system) => {
    expect(sessionDevice(userAgent)).toEqual({ browser: null, system });
  });

  it.each([null, "", "node", "curl/8.14.1", "openmapx-cli (Windows edition)", "Chrome/143.0.0.0"])(
    "names nothing for %s",
    (userAgent) => {
      expect(sessionDevice(userAgent)).toEqual({ browser: null, system: null });
    },
  );
});
