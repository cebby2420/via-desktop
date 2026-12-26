const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createSettingsStore } = require("../src/settings.ts");

function tempSettings(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "via-settings-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const warnings = [];
  const errors = [];
  const logger = {
    warn: (...args) => warnings.push(args),
    error: (...args) => errors.push(args),
  };
  return { root, warnings, errors, logger };
}

test("handles missing settings file without warning and persists nested writes", (t) => {
  const { root, warnings, errors, logger } = tempSettings(t);
  const filePath = path.join(root, "nested", "settings.json");
  const store = createSettingsStore(filePath, logger);

  assert.equal(store.has("onlyLocalDefinitions"), false);
  assert.equal(store.get("onlyLocalDefinitions"), undefined);
  assert.equal(warnings.length, 0);
  assert.equal(errors.length, 0);

  store.set("onlyLocalDefinitions", true);
  store.set("allowedUnknownDevices", [12345]);

  const reloaded = createSettingsStore(filePath, logger);
  assert.equal(reloaded.has("onlyLocalDefinitions"), true);
  assert.equal(reloaded.get("onlyLocalDefinitions"), true);
  assert.deepEqual(reloaded.get("allowedUnknownDevices"), [12345]);
  assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ["settings.json"]);
});

test("recovers from corrupted and non-object settings files with warnings", (t) => {
  for (const content of ["{", "[]", "null"]) {
    const { root, warnings, errors, logger } = tempSettings(t);
    const filePath = path.join(root, "settings.json");
    fs.writeFileSync(filePath, content);

    const store = createSettingsStore(filePath, logger);
    assert.equal(store.has("onlyLocalDefinitions"), false);
    assert.equal(store.get("onlyLocalDefinitions"), undefined);
    assert.equal(warnings.length, 1, content);
    assert.equal(errors.length, 0, content);

    store.set("onlyLocalDefinitions", false);
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")), {
      onlyLocalDefinitions: false,
    });
    assert.deepEqual(fs.readdirSync(root), ["settings.json"]);
  }
});

test("ignores prototype keys", (t) => {
  const { root, logger } = tempSettings(t);
  const store = createSettingsStore(path.join(root, "settings.json"), logger);

  assert.equal(store.has("toString"), false);
  assert.equal(store.has("constructor"), false);
  assert.equal(store.get("toString"), undefined);
  assert.equal(store.get("constructor"), undefined);
});

test("logs save errors instead of throwing when target path cannot be written", (t) => {
  const { root, errors, logger } = tempSettings(t);
  const directoryAsFile = path.join(root, "settings.json");
  fs.mkdirSync(directoryAsFile);

  const store = createSettingsStore(directoryAsFile, logger);
  store.set("onlyLocalDefinitions", true);

  assert.equal(errors.length, 1);
  assert.deepEqual(fs.readdirSync(root), ["settings.json"]);
});

test("logs save errors instead of throwing ENOTDIR when parent path is a file", (t) => {
  const { root, errors, logger } = tempSettings(t);
  const fileAsDir = path.join(root, "not-a-dir");
  fs.writeFileSync(fileAsDir, "x");

  const store = createSettingsStore(
    path.join(fileAsDir, "settings.json"),
    logger,
  );
  store.set("onlyLocalDefinitions", true);

  assert.equal(errors.length, 1);
});

test("deletes key when set to undefined so memory matches disk", (t) => {
  const { root, logger } = tempSettings(t);
  const filePath = path.join(root, "settings.json");
  const store = createSettingsStore(filePath, logger);

  store.set("onlyLocalDefinitions", true);
  assert.equal(store.has("onlyLocalDefinitions"), true);

  store.set("onlyLocalDefinitions", undefined);
  assert.equal(store.has("onlyLocalDefinitions"), false);
  assert.equal(store.get("onlyLocalDefinitions"), undefined);

  const reloaded = createSettingsStore(filePath, logger);
  assert.equal(reloaded.has("onlyLocalDefinitions"), false);
  assert.equal(reloaded.get("onlyLocalDefinitions"), undefined);
});
