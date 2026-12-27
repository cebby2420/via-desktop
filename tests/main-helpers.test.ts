import { expect, test } from "vitest";
import {
  formatUsbId,
  getVendorProductId,
  getVisibleWindowBounds,
  isExternalHttpUrl,
  isViaOrigin,
  toLocalServerUrl,
} from "../src/main-helpers";

test("isViaOrigin accepts only the via-desktop app origin", () => {
  for (const url of [
    "via-desktop://index.html",
    "via-desktop://index.html/",
    "via-desktop://index.html/design",
    "via-desktop://index.html?foo=1",
    "via-desktop://index.html#section",
    "VIA-DESKTOP://INDEX.HTML/test",
  ]) {
    expect(isViaOrigin(url), url).toBe(true);
  }

  for (const url of [
    "https://usevia.app",
    "via-desktop://evil.com/",
    "via-desktop://index.html.evil.com/",
    "via-desktop://index.html:8080/",
    "via-desktop://user@index.html/",
    "via-desktop:index.html/test",
    "not a url",
  ]) {
    expect(isViaOrigin(url), url).toBe(false);
  }
});

test("toLocalServerUrl pins requests to 127.0.0.1 and rejects non-app origins", () => {
  const valid = toLocalServerUrl(
    "via-desktop://index.html/design?tab=1",
    43210,
  );
  expect(valid?.href).toBe("http://127.0.0.1:43210/design?tab=1");

  const root = toLocalServerUrl("via-desktop://index.html", 43210);
  expect(root?.href).toBe("http://127.0.0.1:43210/");

  for (const url of [
    "via-desktop://index.html//evil.com/steal?x=1",
    "via-desktop://index.html/\\evil.com/steal",
  ]) {
    const resolved = toLocalServerUrl(url, 43210);
    expect(resolved?.origin, url).toBe("http://127.0.0.1:43210");
  }

  expect(toLocalServerUrl("via-desktop://evil.com/x", 43210)).toBeUndefined();
  expect(toLocalServerUrl("https://usevia.app/", 43210)).toBeUndefined();
});

test("isExternalHttpUrl accepts only http and https URLs", () => {
  for (const url of [
    "http://example.com",
    "https://example.com/path",
    "HTTPS://EXAMPLE.COM/path",
  ]) {
    expect(isExternalHttpUrl(url), url).toBe(true);
  }

  for (const url of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "via-desktop://index.html",
    "not a url",
  ]) {
    expect(isExternalHttpUrl(url), url).toBe(false);
  }
});

test("getVendorProductId and formatUsbId handle unsigned high IDs and zero padding", () => {
  expect(getVendorProductId(0xfeed, 0x0001)).toBe(0xfeed0001);
  expect(getVendorProductId(0xfeed, 0x0001)).toBeGreaterThan(0);
  expect(formatUsbId(0x046d, 0x000a)).toBe("046d:000a");
  expect(formatUsbId(0xfeed, 0x0001)).toBe("feed:0001");
});

test("getVisibleWindowBounds validates types, finiteness, size, and display overlap", () => {
  const displays = [{ x: 0, y: 0, width: 1920, height: 1080 }];

  expect(
    getVisibleWindowBounds(
      { x: 10, y: 20, width: 1200, height: 800 },
      displays,
    ),
  ).toEqual({ x: 10, y: 20, width: 1200, height: 800, isMaximized: false });
  expect(
    getVisibleWindowBounds(
      { x: 10, y: 20, width: 1200, height: 800, isMaximized: true },
      displays,
    ),
  ).toEqual({ x: 10, y: 20, width: 1200, height: 800, isMaximized: true });

  for (const invalid of [
    null,
    [],
    { x: 10, y: 20, width: 1200 },
    { x: NaN, y: 20, width: 1200, height: 800 },
    { x: 10, y: Infinity, width: 1200, height: 800 },
    { x: 10, y: 20, width: 1023, height: 800 },
    { x: 10, y: 20, width: 1200, height: 767 },
    { x: 1821, y: 20, width: 1200, height: 800 },
    { x: -32000, y: -32000, width: 160, height: 28 },
  ]) {
    expect(getVisibleWindowBounds(invalid, displays)).toBeUndefined();
  }
});
