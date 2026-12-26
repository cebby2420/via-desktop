import finalhandler from "finalhandler";
import http from "http";
import serveStatic from "serve-static";
import path from "path";
import fs from "fs";
import { AddressInfo } from "net";
import { net } from "electron";
import {
  isKeyboardDefinition,
  JsonFetcher,
  readCatalog,
  readCatalogPair,
  readLocalJson,
  refreshKeyboardDefinition,
} from "./definitions";
import log from "electron-log/node";

export type ServerConfig = {
  defsFileDir: string;
  viaBaseUrl: string;
  onlyLocalDefinitions: boolean;
  viaPublicPath: string;
  fontsDir: string;
  fetcher?: JsonFetcher;
};

export function createViaRequestHandler(config: ServerConfig) {
  const {
    defsFileDir,
    viaBaseUrl,
    onlyLocalDefinitions,
    viaPublicPath,
    fontsDir,
    fetcher = (input, init) => net.fetch(input, init),
  } = config;

  const serveApplication = serveStatic(viaPublicPath, {
    index: ["index.html"],
    fallthrough: false,
  });
  const serveDesktopFonts = serveStatic(fontsDir, {
    maxAge: "1y",
    immutable: true,
    fallthrough: false,
  });
  const bundledDefinitions = path.join(viaPublicPath, "definitions");
  // Keep the index, hash and device allowlist consistent for this window.
  const catalog = readCatalog(defsFileDir, bundledDefinitions);
  const bundledCatalog = readCatalogPair(bundledDefinitions)?.catalog;
  const bundledHash = bundledCatalog?.hash;
  const bundledGeneratedAt = bundledCatalog?.index.generatedAt;
  const definitionRefreshes = new Map<string, Promise<unknown>>();

  function refreshDefinition(
    relativePath: string,
    id: number,
  ): Promise<unknown> {
    const pending = definitionRefreshes.get(relativePath);
    if (pending) return pending;

    const refresh = refreshKeyboardDefinition(
      path.join(defsFileDir, relativePath),
      new URL(`definitions/${relativePath}`, viaBaseUrl),
      id,
      fetcher,
    )
      .catch((error): undefined => {
        log.warn("Keyboard definition refresh failed", relativePath, error);
        return undefined;
      })
      .finally(() => definitionRefreshes.delete(relativePath));
    definitionRefreshes.set(relativePath, refresh);
    return refresh;
  }

  async function getDefinition(relativePath: string, id: number) {
    const local = readLocalJson(path.join(defsFileDir, relativePath));
    const bundled = readLocalJson(path.join(bundledDefinitions, relativePath));
    const hasValidBundled =
      bundled !== undefined && isKeyboardDefinition(bundled.value, id);
    const isLocalStalerThanBundled =
      hasValidBundled &&
      local !== undefined &&
      bundledGeneratedAt !== undefined &&
      local.modifiedAt < bundledGeneratedAt;

    if (
      local &&
      isKeyboardDefinition(local.value, id) &&
      !isLocalStalerThanBundled
    ) {
      if (
        !onlyLocalDefinitions &&
        local.modifiedAt <= catalog.index.generatedAt
      ) {
        void refreshDefinition(relativePath, id);
      }
      return local.value;
    }

    if (hasValidBundled) {
      if (!onlyLocalDefinitions && catalog.hash !== bundledHash) {
        void refreshDefinition(relativePath, id);
      }
      return bundled.value;
    }

    if (!onlyLocalDefinitions) return refreshDefinition(relativePath, id);
  }

  const handleRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => {
    const requestUrl = req.url ?? "/";
    const requestPath = requestUrl.split("?")[0];
    if (requestPath.startsWith("/desktop-fonts/")) {
      req.url = requestUrl.slice("/desktop-fonts".length);
      serveDesktopFonts(req, res, finalhandler(req, res));
      return;
    }
    if (requestPath.startsWith("/definitions/")) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { Allow: "GET, HEAD" }).end();
        return;
      }
      const keyboard = /^\/definitions\/(v[23]\/(0|[1-9][0-9]*)\.json)$/.exec(
        requestPath,
      );
      let value: unknown;
      if (requestPath === "/definitions/supported_kbs.json") {
        value = catalog.index;
      } else if (requestPath === "/definitions/hash.json") {
        value = catalog.hash;
      } else if (keyboard) {
        const id = Number(keyboard[2]);
        if (Number.isInteger(id) && id <= 0xffffffff) {
          value = await getDefinition(keyboard[1], id);
        }
      }
      if (value !== undefined) {
        const body = JSON.stringify(value);
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Content-Length", Buffer.byteLength(body));
        res.setHeader("Cache-Control", "no-store");
        res.end(req.method === "GET" ? body : undefined);
        return;
      }
      res.writeHead(404).end();
      return;
    }

    serveApplication(req, res, (err) => {
      if (err && err.statusCode !== 404) {
        finalhandler(req, res)(err);
        return;
      }
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        !path.extname(requestPath)
      ) {
        req.url = "/index.html";
        serveApplication(req, res, finalhandler(req, res));
        return;
      }
      finalhandler(req, res)(err);
    });
  };

  const requestHandler = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => {
    void handleRequest(req, res).catch((error) => {
      log.error("Local server request failed", error);
      finalhandler(req, res)(error);
    });
  };

  return { requestHandler, catalog };
}

if (process.env.VIA_SERVER_TEST !== "1") {
  try {
    const defsFileDir = process.argv[2];
    const VIA_BASE_URL = process.argv[3];
    const onlyLocalDefinitions = process.argv[4] === "true";

    let viaPublicPath = process.resourcesPath
      ? path.join(process.resourcesPath, "public")
      : "";
    // In development mode, the resourcesPath does not exist, so we want the public folder from the project directory
    if (!viaPublicPath || !fs.existsSync(viaPublicPath)) {
      log.info("Using development public folder");
      viaPublicPath = path.join(__dirname, "../..", "public");
    }

    const { requestHandler, catalog } = createViaRequestHandler({
      defsFileDir,
      viaBaseUrl: VIA_BASE_URL,
      onlyLocalDefinitions,
      viaPublicPath,
      fontsDir: path.join(__dirname, "fonts"),
    });

    const server = http.createServer(requestHandler);
    server.on("error", (error) => {
      log.error("Local server error", error);
      process.exitCode = 1;
    });

    server.listen(0, "127.0.0.1", function () {
      const serverPort = (server.address() as AddressInfo).port;
      log.info("Server started", serverPort);
      if (process.parentPort) {
        process.parentPort.postMessage({
          port: serverPort,
          supportedIds: [
            ...catalog.index.vendorProductIds.v2,
            ...catalog.index.vendorProductIds.v3,
          ],
        });
      }
    });
  } catch (error) {
    log.error("Failed to initialize local server", error);
    process.exitCode = 1;
  }
}
