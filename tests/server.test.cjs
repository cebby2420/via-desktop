const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

process.env.VIA_SERVER_TEST = "1";
require.cache[require.resolve("electron")] = { exports: { net: { fetch } } };
const { createViaRequestHandler } = require("../src/server.ts");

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

async function startTestServer(
  t,
  {
    onlyLocalDefinitions = true,
    fetcher = async () => {
      throw new Error("offline");
    },
    setup,
  } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "via-server-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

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
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}`, defsFileDir };
}

test("serves SPA fallback index.html for client-side routes", async (t) => {
  const { baseUrl } = await startTestServer(t);
  for (const route of ["/", "/design", "/settings", "/test"]) {
    const res = await fetch(`${baseUrl}${route}`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<body>VIA<\/body>/);
  }
});

test("serves bundled desktop fonts under /desktop-fonts/", async (t) => {
  const { baseUrl } = await startTestServer(t);
  const res = await fetch(`${baseUrl}/desktop-fonts/fonts.css`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "/* fira */");
});

test("serves catalog and bundled definitions and rejects traversal or unknown paths", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const hashRes = await fetch(`${baseUrl}/definitions/hash.json`);
  assert.equal(hashRes.status, 200);
  assert.equal(await hashRes.json(), catalog.hash);

  const defRes = await fetch(`${baseUrl}/definitions/v3/123.json`);
  assert.equal(defRes.status, 200);
  assert.deepEqual(await defRes.json(), bundledDef);

  const missingRes = await fetch(`${baseUrl}/definitions/v3/999.json`);
  assert.equal(missingRes.status, 404);

  const traversalRes = await fetch(`${baseUrl}/definitions/..%2Findex.html`);
  assert.equal(traversalRes.status, 404);
});

test("prefers newer bundled definitions over stale cached copies", async (t) => {
  const staleCachedDef = {
    ...bundledDef,
    name: "Old Cached Keyboard",
  };
  const { baseUrl } = await startTestServer(t, {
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
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), bundledDef);
});

test("fetches missing definitions remotely, deduplicates concurrent requests, and caches result", async (t) => {
  const remoteDef = {
    vendorProductId: 999,
    matrix: { rows: 2, cols: 2 },
    layouts: { keymap: [["0,0"]] },
  };
  let fetchCount = 0;
  let markFetchStarted;
  const fetchStarted = new Promise((resolve) => (markFetchStarted = resolve));
  let releaseFetch;
  const pendingFetch = new Promise((resolve) => (releaseFetch = resolve));

  const { baseUrl, defsFileDir } = await startTestServer(t, {
    onlyLocalDefinitions: false,
    fetcher: async (url) => {
      assert.equal(url, "https://example.test/definitions/v3/999.json");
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
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  assert.deepEqual(await res1.json(), remoteDef);
  assert.deepEqual(await res2.json(), remoteDef);
  assert.equal(fetchCount, 1);

  const cached = JSON.parse(
    fs.readFileSync(path.join(defsFileDir, "v3", "999.json"), "utf8"),
  );
  assert.deepEqual(cached, remoteDef);
});

test("serves stale cached definition immediately and refreshes it in the background", async (t) => {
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
  let refreshed;
  const refreshDone = new Promise((resolve) => (refreshed = resolve));

  const { baseUrl, defsFileDir } = await startTestServer(t, {
    onlyLocalDefinitions: false,
    setup: ({ defsFileDir }) => {
      const cachedPath = path.join(defsFileDir, "v3", "456.json");
      fs.mkdirSync(path.dirname(cachedPath), { recursive: true });
      fs.writeFileSync(cachedPath, JSON.stringify(cachedDef));
      const staleTime = new Date(catalog.index.generatedAt);
      fs.utimesSync(cachedPath, staleTime, staleTime);
    },
    fetcher: async (url) => {
      assert.equal(url, "https://example.test/definitions/v3/456.json");
      refreshed();
      return Response.json(updatedDef);
    },
  });

  const firstRes = await fetch(`${baseUrl}/definitions/v3/456.json`);
  assert.equal(firstRes.status, 200);
  assert.deepEqual(await firstRes.json(), cachedDef);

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
  assert.equal(secondRes.status, 200);
  assert.deepEqual(await secondRes.json(), updatedDef);
  assert.deepEqual(
    JSON.parse(
      fs.readFileSync(path.join(defsFileDir, "v3", "456.json"), "utf8"),
    ),
    updatedDef,
  );
});

test("handles HEAD with Content-Length and rejects unsupported methods under /definitions/", async (t) => {
  const { baseUrl } = await startTestServer(t);
  const expectedBody = JSON.stringify(catalog.hash);

  const headRes = await fetch(`${baseUrl}/definitions/hash.json`, {
    method: "HEAD",
  });
  assert.equal(headRes.status, 200);
  assert.equal(
    Number(headRes.headers.get("content-length")),
    Buffer.byteLength(expectedBody),
  );
  assert.equal(await headRes.text(), "");

  const postRes = await fetch(`${baseUrl}/definitions/hash.json`, {
    method: "POST",
  });
  assert.equal(postRes.status, 405);
  assert.equal(postRes.headers.get("allow"), "GET, HEAD");
});

test("rejects unsafe integer definition IDs without fetching remotely", async (t) => {
  let fetched = false;
  const { baseUrl } = await startTestServer(t, {
    onlyLocalDefinitions: false,
    fetcher: async () => {
      fetched = true;
      return Response.json({});
    },
  });

  const res = await fetch(
    `${baseUrl}/definitions/v3/99999999999999999999999.json`,
  );
  assert.equal(res.status, 404);
  assert.equal(fetched, false);
});

test("returns client errors for malformed URIs and path traversal instead of SPA fallback", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const malformedRes = await fetch(`${baseUrl}/%c0%af`);
  assert.equal(malformedRes.status, 400);

  const traversalRes = await fetch(`${baseUrl}/..%2F..%2Fetc/passwd`);
  assert.ok(traversalRes.status === 400 || traversalRes.status === 403);
});

test("returns client errors for bad /desktop-fonts/ requests", async (t) => {
  const { baseUrl } = await startTestServer(t);

  const malformedRes = await fetch(`${baseUrl}/desktop-fonts/%c0%af`);
  assert.equal(malformedRes.status, 400);

  const traversalRes = await fetch(`${baseUrl}/desktop-fonts/..%2Findex.html`);
  assert.ok(traversalRes.status === 400 || traversalRes.status === 403);

  const postRes = await fetch(`${baseUrl}/desktop-fonts/fonts.css`, {
    method: "POST",
  });
  assert.equal(postRes.status, 405);
});

test("rejects leading-zero and out-of-range definition IDs without fetching remotely", async (t) => {
  let fetched = false;
  const { baseUrl } = await startTestServer(t, {
    onlyLocalDefinitions: false,
    fetcher: async () => {
      fetched = true;
      return Response.json({});
    },
  });

  const leadingZeroRes = await fetch(`${baseUrl}/definitions/v3/0123.json`);
  assert.equal(leadingZeroRes.status, 404);

  const outOfRangeRes = await fetch(
    `${baseUrl}/definitions/v3/4294967296.json`,
  );
  assert.equal(outOfRangeRes.status, 404);
  assert.equal(fetched, false);
});
