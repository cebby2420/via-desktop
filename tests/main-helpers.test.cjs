const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  formatUsbId,
  getVendorProductId,
  getVisibleWindowBounds,
  isExternalHttpUrl,
  isViaOrigin,
  toLocalServerUrl,
} = require("../src/main-helpers.ts");

test("isViaOrigin accepts only the via-desktop app origin", () => {
  for (const url of [
    "via-desktop://index.html",
    "via-desktop://index.html/",
    "via-desktop://index.html/design",
    "via-desktop://index.html?foo=1",
    "via-desktop://index.html#section",
    "VIA-DESKTOP://INDEX.HTML/test",
  ]) {
    assert.equal(isViaOrigin(url), true, url);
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
    assert.equal(isViaOrigin(url), false, url);
  }
});

test("toLocalServerUrl pins requests to 127.0.0.1 and rejects non-app origins", () => {
  const valid = toLocalServerUrl(
    "via-desktop://index.html/design?tab=1",
    43210,
  );
  assert.equal(valid?.href, "http://127.0.0.1:43210/design?tab=1");

  const root = toLocalServerUrl("via-desktop://index.html", 43210);
  assert.equal(root?.href, "http://127.0.0.1:43210/");

  for (const url of [
    "via-desktop://index.html//evil.com/steal?x=1",
    "via-desktop://index.html/\\evil.com/steal",
  ]) {
    const resolved = toLocalServerUrl(url, 43210);
    assert.equal(resolved?.origin, "http://127.0.0.1:43210", url);
  }

  assert.equal(toLocalServerUrl("via-desktop://evil.com/x", 43210), undefined);
  assert.equal(toLocalServerUrl("https://usevia.app/", 43210), undefined);
});

test("isExternalHttpUrl accepts only http and https URLs", () => {
  for (const url of [
    "http://example.com",
    "https://example.com/path",
    "HTTPS://EXAMPLE.COM/path",
  ]) {
    assert.equal(isExternalHttpUrl(url), true, url);
  }

  for (const url of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "via-desktop://index.html",
    "not a url",
  ]) {
    assert.equal(isExternalHttpUrl(url), false, url);
  }
});

test("getVendorProductId and formatUsbId handle unsigned high IDs and zero padding", () => {
  assert.equal(getVendorProductId(0xfeed, 0x0001), 0xfeed0001);
  assert.ok(getVendorProductId(0xfeed, 0x0001) > 0);
  assert.equal(formatUsbId(0x046d, 0x000a), "046d:000a");
  assert.equal(formatUsbId(0xfeed, 0x0001), "feed:0001");
});

test("getVisibleWindowBounds validates types, finiteness, size, and display overlap", () => {
  const displays = [{ x: 0, y: 0, width: 1920, height: 1080 }];

  assert.deepEqual(
    getVisibleWindowBounds(
      { x: 10, y: 20, width: 1200, height: 800 },
      displays,
    ),
    { x: 10, y: 20, width: 1200, height: 800, isMaximized: false },
  );
  assert.deepEqual(
    getVisibleWindowBounds(
      { x: 10, y: 20, width: 1200, height: 800, isMaximized: true },
      displays,
    ),
    { x: 10, y: 20, width: 1200, height: 800, isMaximized: true },
  );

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
    assert.equal(getVisibleWindowBounds(invalid, displays), undefined);
  }
});
