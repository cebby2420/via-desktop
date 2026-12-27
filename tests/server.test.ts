import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import type { JsonFetcher } from "../src/definitions";
import { createViaRequestHandler } from "../src/server";

vi.mock("electron", () => ({ net: { fetch } }));

const catalog = {
  index: {
    generatedAt: 10,
    version: "1",
    vendorProductIds: { v2: [], v3: [123] },
  },
  hash: "a".repeat(64),
};

const bundledDef = {
  vendorProductId: 123,
  matrix: { rows: 1, cols: 1 },
  layouts: { keymap: [["0,0"]] },
};

type TestServerOptions = {
  onlyLocalDefinitions?: boolean;
  fetcher?: JsonFetcher;
  setup?: (dirs: { defsFileDir: string; viaPublicPath: string }) => void;
};

async function startTestServer({
  onlyLocalDefinitions = true,
  fetcher = async () => {
    throw new Error("offline");
  },
  setup,
}: TestServerOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "via-server-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));

  const defsFileDir = path.join(root, "cache");
  const viaPublicPath = path.join(root, "public");
  const fontsDir = path.join(root, "fonts");
  fs.mkdirSync(defsFileDir, { recursive: true });
  fs.mkdirSync(path.join(viaPublicPath, "definitions", "v3"), {
    recursive: true,
  });
  fs.mkdirSync(fontsDir, { recursive: true });

  fs.writeFileSync(
    path.join(viaPublicPath, "index.html"),
    "<!doctype html><html><body>VIA</body></html>",
  );
  fs.writeFileSync(
    path.join(viaPublicPath, "definitions", "supported_kbs.json"),
    JSON.stringify(catalog.index),
  );
  fs.writeFileSync(
    path.join(viaPublicPath, "definitions", "hash.json"),
    JSON.stringify(catalog.hash),
  );
  fs.writeFileSync(
    path.join(viaPublicPath, "definitions", "v3", "123.json"),
    JSON.stringify(bundledDef),
  );
  fs.writeFileSync(path.join(fontsDir, "fonts.css"), "/* fira */");

  if (setup) {
    setup({ defsFileDir, viaPublicPath });
  }

  const { requestHandler } = createViaRequestHandler({
    defsFileDir,
    viaBaseUrl: "https://example.test/",
    onlyLocalDefinitions,
    viaPublicPath,
    fontsDir,
    fetcher,
  });

  const server = http.createServer(requestHandler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );

  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, defsFileDir };
}

test("serves SPA fallback index.html for client-side routes", async () => {
  const { baseUrl } = await startTestServer();
  for (const route of ["/", "/design", "/settings", "/test"]) {
    const res = await fetch(`${baseUrl}${route}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/<body>VIA<\/body>/);
  }
});

test("serves bundled desktop fonts under /desktop-fonts/", async () => {
  const { baseUrl } = await startTestServer();
  const res = await fetch(`${baseUrl}/desktop-fonts/fonts.css`);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("/* fira */");
});

test("serves catalog and bundled definitions and rejects traversal or unknown paths", async () => {
  const { baseUrl } = await startTestServer();

  const hashRes = await fetch(`${baseUrl}/definitions/hash.json`);
  expect(hashRes.status).toBe(200);
  expect(await hashRes.json()).toBe(catalog.hash);

  const defRes = await fetch(`${baseUrl}/definitions/v3/123.json`);
  expect(defRes.status).toBe(200);
  expect(await defRes.json()).toEqual(bundledDef);

  const missingRes = await fetch(`${baseUrl}/definitions/v3/999.json`);
  expect(missingRes.status).toBe(404);

  const traversalRes = await fetch(`${baseUrl}/definitions/..%2Findex.html`);
  expect(traversalRes.status).toBe(404);
});

test("prefers newer bundled definitions over stale cached copies", async () => {
  const staleCachedDef = {
    ...bundledDef,
    name: "Old Cached Keyboard",
  };
  const { baseUrl } = await startTestServer({
    onlyLocalDefinitions: true,
    setup: ({ defsFileDir }) => {
      const cachedPath = path.join(defsFileDir, "v3", "123.json");
      fs.mkdirSync(path.dirname(cachedPath), { recursive: true });
      fs.writeFileSync(cachedPath, JSON.stringify(staleCachedDef));
      const olderThanBundled = new Date(catalog.index.generatedAt - 1000);
      fs.utimesSync(cachedPath, olderThanBundled, olderThanBundled);
    },
  });

  const res = await fetch(`${baseUrl}/definitions/v3/123.json`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(bundledDef);
});

test("fetches missing definitions remotely, deduplicates concurrent requests, and caches result", async () => {
  const remoteDef = {
    vendorProductId: 999,
    matrix: { rows: 2, cols: 2 },
    layouts: { keymap: [["0,0"]] },
  };
  let fetchCount = 0;
  const { promise: fetchStarted, resolve: markFetchStarted } =
    Promise.withResolvers<void>();
  const { promise: pendingFetch, resolve: releaseFetch } =
    Promise.withResolvers<void>();

  const { baseUrl, defsFileDir } = await startTestServer({
    onlyLocalDefinitions: false,
    fetcher: async (url) => {
      expect(url).toBe("https://example.test/definitions/v3/999.json");
      fetchCount += 1;
      markFetchStarted();
      await pendingFetch;
      return Response.json(remoteDef);
    },
  });

  const first = fetch(`${baseUrl}/definitions/v3/999.json`);
  await fetchStarted;
  const second = fetch(`${baseUrl}/definitions/v3/999.json`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  releaseFetch();

  const [res1, res2] = await Promise.all([first, second]);
  expect(res1.status).toBe(200);
  expect(res2.status).toBe(200);
  expect(await res1.json()).toEqual(remoteDef);
  expect(await res2.json()).toEqual(remoteDef);
  expect(fetchCount).toBe(1);

  const cached = JSON.parse(
    fs.readFileSync(path.join(defsFileDir, "v3", "999.json"), "utf8"),
  );
  expect(cached).toEqual(remoteDef);
});

test("serves stale cached definition immediately and refreshes it in the background", async () => {
  const cachedDef = {
    vendorProductId: 456,
    name: "Stale Cached",
    matrix: { rows: 1, cols: 1 },
    layouts: { keymap: [["0,0"]] },
  };
  const updatedDef = {
    ...cachedDef,
    name: "Fresh Remote",
  };
  const { promise: refreshDone, resolve: refreshed } =
    Promise.withResolvers<void>();

  const { baseUrl, defsFileDir } = await startTestServer({
    onlyLocalDefinitions: false,
    setup: ({ defsFileDir }) => {
      const cachedPath = path.join(defsFileDir, "v3", "456.json");
      fs.mkdirSync(path.dirname(cachedPath), { recursive: true });
      fs.writeFileSync(cachedPath, JSON.stringify(cachedDef));
      const staleTime = new Date(catalog.index.generatedAt);
      fs.utimesSync(cachedPath, staleTime, staleTime);
    },
    fetcher: async (url) => {
      expect(url).toBe("https://example.test/definitions/v3/456.json");
      refreshed();
      return Response.json(updatedDef);
    },
  });

  const firstRes = await fetch(`${baseUrl}/definitions/v3/456.json`);
  expect(firstRes.status).toBe(200);
  expect(await firstRes.json()).toEqual(cachedDef);

  await refreshDone;
  // Wait for atomic rename to finish writing the refreshed file to disk.
  const cachedPath = path.join(defsFileDir, "v3", "456.json");
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const current = JSON.parse(fs.readFileSync(cachedPath, "utf8"));
    if (current.name === updatedDef.name) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const secondRes = await fetch(`${baseUrl}/definitions/v3/456.json`);
  expect(secondRes.status).toBe(200);
  expect(await secondRes.json()).toEqual(updatedDef);
  expect(
    JSON.parse(
      fs.readFileSync(path.join(defsFileDir, "v3", "456.json"), "utf8"),
    ),
  ).toEqual(updatedDef);
});

test("handles HEAD with Content-Length and rejects unsupported methods under /definitions/", async () => {
  const { baseUrl } = await startTestServer();
  const expectedBody = JSON.stringify(catalog.hash);

  const headRes = await fetch(`${baseUrl}/definitions/hash.json`, {
    method: "HEAD",
  });
  expect(headRes.status).toBe(200);
  expect(Number(headRes.headers.get("content-length"))).toBe(
    Buffer.byteLength(expectedBody),
  );
  expect(await headRes.text()).toBe("");

  const postRes = await fetch(`${baseUrl}/definitions/hash.json`, {
    method: "POST",
  });
  expect(postRes.status).toBe(405);
  expect(postRes.headers.get("allow")).toBe("GET, HEAD");
});

test("rejects unsafe integer definition IDs without fetching remotely", async () => {
  let fetched = false;
  const { baseUrl } = await startTestServer({
    onlyLocalDefinitions: false,
    fetcher: async () => {
      fetched = true;
      return Response.json({});
    },
  });

  const res = await fetch(
    `${baseUrl}/definitions/v3/99999999999999999999999.json`,
  );
  expect(res.status).toBe(404);
  expect(fetched).toBe(false);
});

test("returns client errors for malformed URIs and path traversal instead of SPA fallback", async () => {
  const { baseUrl } = await startTestServer();

  const malformedRes = await fetch(`${baseUrl}/%c0%af`);
  expect(malformedRes.status).toBe(400);

  const traversalRes = await fetch(`${baseUrl}/..%2F..%2Fetc/passwd`);
  expect([400, 403]).toContain(traversalRes.status);
});

test("returns client errors for bad /desktop-fonts/ requests", async () => {
  const { baseUrl } = await startTestServer();

  const malformedRes = await fetch(`${baseUrl}/desktop-fonts/%c0%af`);
  expect(malformedRes.status).toBe(400);

  const traversalRes = await fetch(`${baseUrl}/desktop-fonts/..%2Findex.html`);
  expect([400, 403]).toContain(traversalRes.status);

  const postRes = await fetch(`${baseUrl}/desktop-fonts/fonts.css`, {
    method: "POST",
  });
  expect(postRes.status).toBe(405);
});

test("rejects leading-zero and out-of-range definition IDs without fetching remotely", async () => {
  let fetched = false;
  const { baseUrl } = await startTestServer({
    onlyLocalDefinitions: false,
    fetcher: async () => {
      fetched = true;
      return Response.json({});
    },
  });

  const leadingZeroRes = await fetch(`${baseUrl}/definitions/v3/0123.json`);
  expect(leadingZeroRes.status).toBe(404);

  const outOfRangeRes = await fetch(
    `${baseUrl}/definitions/v3/4294967296.json`,
  );
  expect(outOfRangeRes.status).toBe(404);
  expect(fetched).toBe(false);
});
