import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import {
  type Catalog,
  readCatalog,
  readCatalogPair,
  refreshCatalog,
  refreshKeyboardDefinition,
} from "../src/definitions";

const baseUrl = "https://example.test/";
const oldCatalog: Catalog = {
  index: {
    generatedAt: 1,
    version: "1",
    vendorProductIds: { v2: [], v3: [123] },
  },
  hash: "a".repeat(64),
};
const newCatalog: Catalog = {
  index: {
    generatedAt: 2,
    version: "1",
    vendorProductIds: { v2: [], v3: [123, 456] },
  },
  hash: "b".repeat(64),
};

function profile() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "via-definitions-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const cache = path.join(root, "cache");
  const bundled = path.join(root, "bundled");
  fs.mkdirSync(cache);
  fs.mkdirSync(bundled);
  writePair(bundled, oldCatalog);
  return { cache, bundled };
}

function writePair(dir: string, catalog: Catalog, timestamp = new Date()) {
  for (const [file, value] of [
    ["supported_kbs.json", catalog.index],
    ["hash.json", catalog.hash],
  ] as const) {
    const target = path.join(dir, file);
    fs.writeFileSync(target, JSON.stringify(value));
    fs.utimesSync(target, timestamp, timestamp);
  }
}

test("starts with bundled definitions when the cache is empty or damaged", () => {
  const { cache, bundled } = profile();
  expect(readCatalog(cache, bundled)).toEqual(oldCatalog);
  fs.writeFileSync(path.join(cache, "catalog-cache.json"), "{");
  fs.writeFileSync(
    path.join(cache, "hash.json"),
    JSON.stringify(newCatalog.hash),
  );
  expect(readCatalog(cache, bundled)).toEqual(oldCatalog);
});

test("prefers a newer bundled catalog over an older cached catalog", () => {
  const { cache, bundled } = profile();
  writePair(cache, oldCatalog);
  writePair(bundled, newCatalog);
  expect(readCatalog(cache, bundled)).toEqual(newCatalog);
});

test("keeps the stale catalog and keyboard definition when offline", async () => {
  const { cache, bundled } = profile();
  writePair(cache, newCatalog, new Date("2001-01-01"));
  const file = path.join(cache, "v3", "456.json");
  const url = new URL("definitions/v3/456.json", baseUrl);
  const saved = JSON.stringify({
    vendorProductId: 456,
    matrix: { rows: 1, cols: 1 },
    layouts: { keymap: [["0,0"]] },
  });
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, saved);
  const offline = async (): Promise<Response> => {
    throw new Error("offline");
  };

  expect(readCatalog(cache, bundled)).toEqual(newCatalog);
  await expect(refreshCatalog(cache, baseUrl, false, offline)).rejects.toThrow(
    /offline/,
  );
  await expect(
    refreshKeyboardDefinition(file, url, 456, offline),
  ).rejects.toThrow(/offline/);
  expect(readCatalog(cache, bundled)).toEqual(newCatalog);
  expect(fs.readFileSync(file, "utf8")).toBe(saved);
  expect(fs.readdirSync(cache).sort()).toEqual([
    "hash.json",
    "supported_kbs.json",
    "v3",
  ]);
});

test("publishes a complete refresh and skips another download while fresh", async () => {
  const { cache, bundled } = profile();
  const { promise: pendingIndex, resolve: releaseIndex } =
    Promise.withResolvers<Response>();
  const fetcher = async (url: string) =>
    url.endsWith("/hash.json") ? Response.json(newCatalog.hash) : pendingIndex;
  const refreshing = refreshCatalog(cache, baseUrl, false, fetcher);
  expect(readCatalog(cache, bundled)).toEqual(oldCatalog);
  releaseIndex(Response.json(newCatalog.index));
  expect(await refreshing).toBe(true);
  expect(readCatalog(cache, bundled)).toEqual(newCatalog);
  expect(
    await refreshCatalog(cache, baseUrl, false, () => {
      throw new Error("Unexpected request");
    }),
  ).toBe(false);
});

test("rejects a changed hash, failed status and invalid keyboard body", async () => {
  const { cache, bundled } = profile();
  let hash = oldCatalog.hash;
  const changing = async (url: string) => {
    if (!url.endsWith("/hash.json")) return Response.json(newCatalog.index);
    const response = Response.json(hash);
    hash = newCatalog.hash;
    return response;
  };
  await expect(refreshCatalog(cache, baseUrl, true, changing)).rejects.toThrow(
    /changed/,
  );
  await expect(
    refreshCatalog(
      cache,
      baseUrl,
      true,
      async () => new Response(null, { status: 503 }),
    ),
  ).rejects.toThrow(/503/);
  expect(readCatalog(cache, bundled)).toEqual(oldCatalog);
  await expect(
    refreshKeyboardDefinition(
      path.join(cache, "v3", "123.json"),
      new URL("definitions/v3/123.json", baseUrl),
      123,
      async () => Response.json({ vendorProductId: 456 }),
    ),
  ).rejects.toThrow(/Invalid keyboard definition/);
  expect(fs.readdirSync(cache)).toEqual([]);
});

test("readCatalogPair returns undefined for missing or invalid pairs", () => {
  const { cache } = profile();
  expect(readCatalogPair(cache)).toBeUndefined();

  fs.writeFileSync(
    path.join(cache, "supported_kbs.json"),
    JSON.stringify(oldCatalog.index),
  );
  expect(readCatalogPair(cache)).toBeUndefined();

  fs.writeFileSync(path.join(cache, "hash.json"), JSON.stringify("not-a-hash"));
  expect(readCatalogPair(cache)).toBeUndefined();

  for (const invalidId of [-1, 0x100000000]) {
    writePair(cache, {
      ...oldCatalog,
      index: {
        ...oldCatalog.index,
        vendorProductIds: { v2: [], v3: [invalidId] },
      },
    });
    expect(readCatalogPair(cache)).toBeUndefined();
  }
});

test("refreshCatalog rejects invalid hash before fetching supported_kbs.json", async () => {
  const { cache } = profile();
  let indexFetched = false;

  await expect(
    refreshCatalog(cache, baseUrl, true, async (url) => {
      if (url.endsWith("/supported_kbs.json")) {
        indexFetched = true;
        return Response.json(newCatalog.index);
      }
      return Response.json("invalid-hash");
    }),
  ).rejects.toThrow(/hash/);
  expect(indexFetched).toBe(false);
});
