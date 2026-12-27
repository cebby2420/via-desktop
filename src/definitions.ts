import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";

const maxCatalogAge = 24 * 60 * 60 * 1000;
const downloadTimeout = 5000;

type CatalogIndex = {
  generatedAt: number;
  version: string;
  vendorProductIds: { v2: number[]; v3: number[] };
};

export type Catalog = { index: CatalogIndex; hash: string };

export type JsonFetcher = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

type LocalJson = { value: unknown; modifiedAt: number };

export function readLocalJson(file: string): LocalJson | undefined {
  try {
    const fd = fs.openSync(file, "r");
    try {
      return {
        value: JSON.parse(fs.readFileSync(fd, "utf8")),
        modifiedAt: fs.fstatSync(fd).mtimeMs,
      };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}

function isValidVendorProductId(id: unknown): id is number {
  return (
    typeof id === "number" &&
    Number.isInteger(id) &&
    id >= 0 &&
    id <= 0xffffffff
  );
}

function isCatalog(value: unknown): value is Catalog {
  if (!isObject(value) || !isValidHash(value.hash) || !isObject(value.index)) {
    return false;
  }
  const { generatedAt, version, vendorProductIds } = value.index;
  return (
    Number.isFinite(generatedAt) &&
    typeof version === "string" &&
    isObject(vendorProductIds) &&
    [vendorProductIds.v2, vendorProductIds.v3].every(
      (ids) => Array.isArray(ids) && ids.every(isValidVendorProductId),
    )
  );
}

export function readCatalogPair(dir: string) {
  const index = readLocalJson(path.join(dir, "supported_kbs.json"));
  const hash = readLocalJson(path.join(dir, "hash.json"));
  const catalog = { index: index?.value, hash: hash?.value };
  if (index && hash && isCatalog(catalog)) {
    return { catalog, modifiedAt: Math.min(index.modifiedAt, hash.modifiedAt) };
  }
}

function readCachedCatalog(dir: string) {
  const snapshot = readLocalJson(path.join(dir, "catalog-cache.json"));
  if (snapshot && isCatalog(snapshot.value)) {
    return { catalog: snapshot.value, modifiedAt: snapshot.modifiedAt };
  }
  return readCatalogPair(dir);
}

export function readCatalog(cacheDir: string, bundledDir: string): Catalog {
  const cached = readCachedCatalog(cacheDir);
  const bundled = readCatalogPair(bundledDir);
  if (cached && bundled) {
    return bundled.catalog.index.generatedAt > cached.catalog.index.generatedAt
      ? bundled.catalog
      : cached.catalog;
  }
  const local = cached ?? bundled;
  if (!local) {
    throw new Error("VIA Desktop has no usable local definition catalog.");
  }
  return local.catalog;
}

async function fetchJson(
  fetcher: JsonFetcher,
  url: URL,
  signal = AbortSignal.timeout(downloadTimeout),
): Promise<unknown> {
  const response = await fetcher(url.href, { cache: "no-store", signal });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${url.pathname}`);
  }
  return response.json();
}

async function saveJson(file: string, value: unknown) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  try {
    await fs.promises.writeFile(temporary, JSON.stringify(value));
    await fs.promises.rename(temporary, file);
  } finally {
    await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function refreshCatalog(
  cacheDir: string,
  baseUrl: string,
  force = false,
  fetcher: JsonFetcher = fetch,
): Promise<boolean> {
  const cached = readCachedCatalog(cacheDir);
  if (!force && cached && Date.now() - cached.modifiedAt < maxCatalogAge) {
    return false;
  }

  const signal = AbortSignal.timeout(downloadTimeout);
  const hashUrl = new URL("definitions/hash.json", baseUrl);
  const hash = await fetchJson(fetcher, hashUrl, signal);
  if (!isValidHash(hash)) {
    throw new Error("The downloaded definition catalog hash was invalid.");
  }
  const index = await fetchJson(
    fetcher,
    new URL("definitions/supported_kbs.json", baseUrl),
    signal,
  );
  const catalog = { index, hash };
  // The website publishes these separately. Keep the old pair if it changes mid-refresh.
  if (
    !isCatalog(catalog) ||
    hash !== (await fetchJson(fetcher, hashUrl, signal))
  ) {
    throw new Error(
      "The downloaded definition catalog was invalid or changed during refresh.",
    );
  }

  await saveJson(path.join(cacheDir, "catalog-cache.json"), catalog);
  return true;
}

export function isKeyboardDefinition(value: unknown, id: number): boolean {
  return (
    isObject(value) &&
    value.vendorProductId === id &&
    isObject(value.matrix) &&
    isObject(value.layouts)
  );
}

export async function refreshKeyboardDefinition(
  file: string,
  url: URL,
  id: number,
  fetcher: JsonFetcher = fetch,
): Promise<unknown> {
  const value = await fetchJson(fetcher, url);
  if (!isKeyboardDefinition(value, id)) {
    throw new Error(`Invalid keyboard definition for ${id}`);
  }
  await saveJson(file, value);
  return value;
}
