import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createSettingsStore } from "../src/settings";

function tempSettings() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "via-settings-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const warnings: unknown[][] = [];
  const errors: unknown[][] = [];
  const logger = {
    warn: (...args: unknown[]) => warnings.push(args),
    error: (...args: unknown[]) => errors.push(args),
  };
  return { root, warnings, errors, logger };
}

test("handles missing settings file without warning and persists nested writes", () => {
  const { root, warnings, errors, logger } = tempSettings();
  const filePath = path.join(root, "nested", "settings.json");
  const store = createSettingsStore(filePath, logger);

  expect(store.has("onlyLocalDefinitions")).toBe(false);
  expect(store.get("onlyLocalDefinitions")).toBeUndefined();
  expect(warnings).toHaveLength(0);
  expect(errors).toHaveLength(0);

  store.set("onlyLocalDefinitions", true);
  store.set("allowedUnknownDevices", [12345]);

  const reloaded = createSettingsStore(filePath, logger);
  expect(reloaded.has("onlyLocalDefinitions")).toBe(true);
  expect(reloaded.get("onlyLocalDefinitions")).toBe(true);
  expect(reloaded.get("allowedUnknownDevices")).toEqual([12345]);
  expect(fs.readdirSync(path.dirname(filePath))).toEqual(["settings.json"]);
});

test("recovers from corrupted and non-object settings files with warnings", () => {
  for (const content of ["{", "[]", "null"]) {
    const { root, warnings, errors, logger } = tempSettings();
    const filePath = path.join(root, "settings.json");
    fs.writeFileSync(filePath, content);

    const store = createSettingsStore(filePath, logger);
    expect(store.has("onlyLocalDefinitions")).toBe(false);
    expect(store.get("onlyLocalDefinitions")).toBeUndefined();
    expect(warnings, content).toHaveLength(1);
    expect(errors, content).toHaveLength(0);

    store.set("onlyLocalDefinitions", false);
    expect(JSON.parse(fs.readFileSync(filePath, "utf8"))).toEqual({
      onlyLocalDefinitions: false,
    });
    expect(fs.readdirSync(root)).toEqual(["settings.json"]);
  }
});

test("ignores prototype keys", () => {
  const { root, logger } = tempSettings();
  const store = createSettingsStore(path.join(root, "settings.json"), logger);

  expect(store.has("toString")).toBe(false);
  expect(store.has("constructor")).toBe(false);
  expect(store.get("toString")).toBeUndefined();
  expect(store.get("constructor")).toBeUndefined();
});

test("logs save errors instead of throwing when target path cannot be written", () => {
  const { root, errors, logger } = tempSettings();
  const directoryAsFile = path.join(root, "settings.json");
  fs.mkdirSync(directoryAsFile);

  const store = createSettingsStore(directoryAsFile, logger);
  store.set("onlyLocalDefinitions", true);

  expect(errors).toHaveLength(1);
  expect(fs.readdirSync(root)).toEqual(["settings.json"]);
});

test("logs save errors instead of throwing ENOTDIR when parent path is a file", () => {
  const { root, errors, logger } = tempSettings();
  const fileAsDir = path.join(root, "not-a-dir");
  fs.writeFileSync(fileAsDir, "x");

  const store = createSettingsStore(
    path.join(fileAsDir, "settings.json"),
    logger,
  );
  store.set("onlyLocalDefinitions", true);

  expect(errors).toHaveLength(1);
});

test("deletes key when set to undefined so memory matches disk", () => {
  const { root, logger } = tempSettings();
  const filePath = path.join(root, "settings.json");
  const store = createSettingsStore(filePath, logger);

  store.set("onlyLocalDefinitions", true);
  expect(store.has("onlyLocalDefinitions")).toBe(true);

  store.set("onlyLocalDefinitions", undefined);
  expect(store.has("onlyLocalDefinitions")).toBe(false);
  expect(store.get("onlyLocalDefinitions")).toBeUndefined();

  const reloaded = createSettingsStore(filePath, logger);
  expect(reloaded.has("onlyLocalDefinitions")).toBe(false);
  expect(reloaded.get("onlyLocalDefinitions")).toBeUndefined();
});
