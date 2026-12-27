import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";

export type SettingsStore = {
  has: (key: string) => boolean;
  get: (key: string) => unknown;
  set: (key: string, value: unknown) => void;
};

type SettingsLogger = {
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
};

export function createSettingsStore(
  filePath: string,
  logger: SettingsLogger = console,
): SettingsStore {
  let cache: Record<string, unknown> | undefined;

  const load = (): Record<string, unknown> => {
    if (cache) {
      return cache;
    }
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        cache = parsed as Record<string, unknown>;
        return cache;
      }
      logger.warn(
        "Ignoring non-object settings file and resetting defaults",
        filePath,
      );
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? error.code
          : undefined;
      if (code !== "ENOENT") {
        logger.warn(
          "Failed to read settings file; falling back to defaults",
          filePath,
          error,
        );
      }
    }
    cache = {};
    return cache;
  };

  const save = (data: Record<string, unknown>) => {
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify(data));
      fs.renameSync(temporary, filePath);
    } catch (error) {
      logger.error("Failed to save settings file", filePath, error);
    } finally {
      try {
        fs.rmSync(temporary, { force: true });
      } catch {
        // Ignore cleanup errors (e.g. ENOTDIR when parent path is a file).
      }
    }
  };

  return {
    has: (key: string) => Object.hasOwn(load(), key),
    get: (key: string) => {
      const data = load();
      return Object.hasOwn(data, key) ? data[key] : undefined;
    },
    set: (key: string, value: unknown) => {
      const data = load();
      if (value === undefined) {
        delete data[key];
      } else {
        data[key] = value;
      }
      save(data);
    },
  };
}
