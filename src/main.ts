import {
  app,
  BrowserWindow,
  DevicePermissionHandlerHandlerDetails,
  dialog,
  Event,
  net,
  protocol,
  screen,
  SelectHidDeviceDetails,
  session,
  shell,
  utilityProcess,
} from "electron";
import { spawn } from "child_process";
import path from "path";
import fs from "fs";
import process from "process";
import { refreshCatalog } from "./definitions";
import {
  APP_ORIGIN,
  APP_SCHEME,
  formatUsbId,
  getVendorProductId,
  getVisibleWindowBounds,
  isExternalHttpUrl,
  isViaOrigin,
  toLocalServerUrl,
} from "./main-helpers";
import log from "electron-log/main";
import { initMenu } from "./menu";
import { createSettingsStore } from "./settings";
import { updateElectronApp } from "update-electron-app";

const VIA_BASE_URL = "https://usevia.app/";
const MAX_SERVER_RESTARTS = 3;
const SERVER_STABILITY_MS = 10_000;

let serverPort: number | undefined;
let serverProcess: ReturnType<typeof utilityProcess.fork> | undefined;
let serverRestartCount = 0;
let serverRestartResetTimer: ReturnType<typeof setTimeout> | undefined;
let supersedePendingStart: ((next: Promise<number>) => void) | undefined;
let isQuitting = false;
let supportedVendorProductIds = new Set<number>();
let allowedUnknownDevices = new Set<number>();
let catalogRefresh: Promise<boolean> | undefined;
const defsFileDir = path.join(app.getPath("sessionData"), "definitions");
const appSettings = createSettingsStore(
  path.join(app.getPath("userData"), "settings.json"),
  log,
);

const clearServerRestartResetTimer = () => {
  if (serverRestartResetTimer) {
    clearTimeout(serverRestartResetTimer);
    serverRestartResetTimer = undefined;
  }
};

const loadAllowedUnknownDevices = (): Set<number> => {
  const stored = appSettings.get("allowedUnknownDevices");
  return new Set(
    Array.isArray(stored)
      ? stored.filter(
          (id): id is number =>
            typeof id === "number" &&
            Number.isInteger(id) &&
            id >= 0 &&
            id <= 0xffffffff,
        )
      : [],
  );
};

const allowUnknownDevice = (vendorProductId: number) => {
  allowedUnknownDevices.add(vendorProductId);
  appSettings.set("allowedUnknownDevices", [...allowedUnknownDevices]);
};

const openExternalUrl = (url: string) => {
  if (!isExternalHttpUrl(url)) {
    return;
  }
  void shell.openExternal(url).catch((error) => {
    log.error("Failed to open external URL", url, error);
  });
};

const getSavedWindowBounds = () =>
  getVisibleWindowBounds(
    appSettings.get("windowBounds"),
    screen.getAllDisplays().map(({ workArea }) => workArea),
  );

const run = (args: string[], done: () => void): void => {
  const updateExe = path.resolve(
    path.dirname(process.execPath),
    "..",
    "Update.exe",
  );
  log.info("Spawning `%s` with args `%s`", updateExe, args);

  let finished = false;
  const finish = () => {
    if (finished) {
      return;
    }
    finished = true;
    done();
  };

  const child = spawn(updateExe, args, {
    detached: true,
  });
  child.once("error", (error) => {
    log.error("Failed to spawn Update.exe", error);
    finish();
  });
  child.once("close", finish);
};

// Handle Squirrel startup events (Windows only)
const handleStartupEvent = (): boolean => {
  if (process.platform !== "win32") {
    return false;
  }

  const squirrelCommand = process.argv[1];
  const target = path.basename(process.execPath);
  const quit = () => app.quit();
  switch (squirrelCommand) {
    case "--squirrel-install":
      run(["--createShortcut=" + target + ""], quit);
      return true;
    case "--squirrel-uninstall":
      run(["--removeShortcut=" + target + ""], quit);
      return true;
    case "--squirrel-obsolete":
      app.quit();
      return true;
    case "--squirrel-updated":
      app.quit();
      return true;
    default:
      return false;
  }
};

const isSquirrelStartup = handleStartupEvent();
const hasSingleInstanceLock =
  !isSquirrelStartup && app.requestSingleInstanceLock();
if (!isSquirrelStartup && !hasSingleInstanceLock) {
  app.quit();
} else if (hasSingleInstanceLock) {
  app.on("second-instance", () => {
    const existingWindow = BrowserWindow.getAllWindows()[0];
    if (existingWindow) {
      if (existingWindow.isMinimized()) existingWindow.restore();
      existingWindow.focus();
    }
  });
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

const startServer = (): Promise<number> => {
  const previousSupersede = supersedePendingStart;
  supersedePendingStart = undefined;
  clearServerRestartResetTimer();
  if (serverProcess) {
    serverProcess.kill();
    serverPort = undefined;
  }

  const startPromise = new Promise<number>((resolve, reject) => {
    const child = utilityProcess.fork(path.join(__dirname, "server.js"), [
      defsFileDir,
      VIA_BASE_URL,
      String(Boolean(appSettings.get("onlyLocalDefinitions"))),
    ]);
    serverProcess = child;

    let settled = false;
    const supersede = (next: Promise<number>) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(next);
    };
    supersedePendingStart = supersede;
    const clearSupersede = () => {
      if (supersedePendingStart === supersede) {
        supersedePendingStart = undefined;
      }
    };

    child.once(
      "message",
      ({ port, supportedIds }: { port: number; supportedIds: number[] }) => {
        if (serverProcess !== child || settled) {
          return;
        }
        settled = true;
        clearSupersede();
        clearServerRestartResetTimer();
        serverRestartResetTimer = setTimeout(() => {
          if (serverProcess === child) {
            serverRestartCount = 0;
          }
          serverRestartResetTimer = undefined;
        }, SERVER_STABILITY_MS);
        serverRestartResetTimer.unref();
        supportedVendorProductIds = new Set(supportedIds);
        serverPort = port;
        resolve(port);
      },
    );
    child.once("exit", (code) => {
      const isCurrentServer = serverProcess === child;
      if (isCurrentServer) {
        clearServerRestartResetTimer();
        serverProcess = undefined;
        serverPort = undefined;
      }
      if (!settled) {
        settled = true;
        clearSupersede();
        reject(new Error(`Server process exited before ready (code ${code})`));
        return;
      }
      if (isCurrentServer && !isQuitting) {
        log.error("Local server exited unexpectedly with code", code);
        if (serverRestartCount < MAX_SERVER_RESTARTS) {
          serverRestartCount += 1;
          log.info(
            `Restarting local server (attempt ${serverRestartCount}/${MAX_SERVER_RESTARTS})`,
          );
          void startServer().catch((error) => {
            log.error("Failed to restart local server", error);
          });
        }
      }
    });
  });

  previousSupersede?.(startPromise);
  return startPromise;
};

const downloadKeyboardDefinitions = (force = false) => {
  if (appSettings.get("onlyLocalDefinitions")) {
    return Promise.resolve(false);
  }
  return (catalogRefresh ??= refreshCatalog(
    defsFileDir,
    VIA_BASE_URL,
    force,
    (input, init) => net.fetch(input, init),
  )
    .catch((error) => {
      log.warn(
        "Definition catalog refresh failed; keeping local definitions",
        error,
      );
      return false;
    })
    .finally(() => {
      catalogRefresh = undefined;
    }));
};

const createWindow = async () => {
  const savedBounds = getSavedWindowBounds();

  // Create the browser window.
  const mainWindow = new BrowserWindow({
    title: "VIA",
    show: false,
    backgroundColor: "#1d1b1b",
    x: savedBounds?.x,
    y: savedBounds?.y,
    height: savedBounds?.height ?? 800,
    width: savedBounds?.width ?? 1200,
    minHeight: 768,
    minWidth: 1024,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.once("ready-to-show", () => {
    if (savedBounds?.isMaximized) {
      mainWindow.maximize();
    }
    mainWindow.show();
  });

  mainWindow.on("close", () => {
    const isMaximized = mainWindow.isMaximized();
    const bounds =
      isMaximized || mainWindow.isMinimized()
        ? mainWindow.getNormalBounds()
        : mainWindow.getBounds();
    appSettings.set("windowBounds", { ...bounds, isMaximized });
  });

  // Replace Electron in the User-Agent with via-desktop so VIA shows its built-in
  // Authorize buttons, giving users a real user gesture for unknown HID devices.
  mainWindow.webContents.setUserAgent(
    mainWindow.webContents
      .getUserAgent()
      .replace(/\bElectron\//, "via-desktop/"),
  );

  // Open external links in the system browser and block navigation off the VIA origin.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isViaOrigin(url)) {
      event.preventDefault();
      openExternalUrl(url);
    }
  });

  const loggedAllowedDevices = new Set<number>();
  let pickerOpen = false;

  const isAllowedDevice = (vendorProductId: number) =>
    supportedVendorProductIds.has(vendorProductId) ||
    allowedUnknownDevices.has(vendorProductId);

  // Register a device permission handler that allows access to the devices registered in the VIA definitions files
  // or previously approved by the user through the unknown-device picker.
  mainWindow.webContents.session.setDevicePermissionHandler(
    (details: DevicePermissionHandlerHandlerDetails) => {
      if (details.deviceType !== "hid" || !isViaOrigin(details.origin)) {
        return false;
      }
      const vendorProductId = getVendorProductId(
        Number(details.device.vendorId),
        Number(details.device.productId),
      );
      if (!isAllowedDevice(vendorProductId)) {
        return false;
      }

      if (!loggedAllowedDevices.has(vendorProductId)) {
        log.info(
          "Allowing device",
          vendorProductId,
          "name" in details.device ? details.device.name : "",
        );
        loggedAllowedDevices.add(vendorProductId);
      }

      return true;
    },
  );

  const selectHidDevice = async (
    event: Event,
    { deviceList, frame }: SelectHidDeviceDetails,
    callback: (deviceId?: string) => void,
  ) => {
    event.preventDefault();
    if (!frame || !isViaOrigin(frame.url)) {
      callback();
      return;
    }
    const candidates = deviceList.filter(
      (device) =>
        !isAllowedDevice(getVendorProductId(device.vendorId, device.productId)),
    );
    if (candidates.length === 0) {
      const allowedDevice = deviceList.find((device) =>
        isAllowedDevice(getVendorProductId(device.vendorId, device.productId)),
      );
      callback(allowedDevice?.deviceId);
      return;
    }
    if (pickerOpen || mainWindow.isDestroyed()) {
      callback();
      return;
    }

    pickerOpen = true;
    try {
      const cancelId = candidates.length;
      const choice = await dialog.showMessageBox(mainWindow, {
        type: "question",
        title: "Unknown USB Keyboard",
        message: "Allow VIA Desktop to access an unknown keyboard?",
        detail:
          "This keyboard is not in VIA's built-in device list. Select a device to allow it, or Cancel to ignore it.\n\nIf your keyboard doesn't appear after approval, load the manufacturer's VIA JSON in the Design tab.",
        buttons: [
          ...candidates.map(
            ({ name, vendorId, productId }) =>
              `${name || "USB keyboard"} (${formatUsbId(vendorId, productId)})`,
          ),
          "Cancel",
        ],
        cancelId,
        defaultId: cancelId,
      });

      const chosen = candidates[choice.response];
      if (chosen) {
        const vendorProductId = getVendorProductId(
          chosen.vendorId,
          chosen.productId,
        );
        log.info("User approved unknown device", vendorProductId, chosen.name);
        allowUnknownDevice(vendorProductId);
        callback(chosen.deviceId);
      } else {
        callback();
      }
    } catch (error) {
      log.error("Unknown HID device picker failed", error);
      callback();
    } finally {
      pickerOpen = false;
    }
  };

  const windowSession = mainWindow.webContents.session;
  windowSession.on("select-hid-device", selectHidDevice);
  mainWindow.on("closed", () => {
    windowSession.off("select-hid-device", selectHidDevice);
  });

  let reloadGeneration = 0;
  const reloadDefinitions = async () => {
    const generation = ++reloadGeneration;
    serverRestartCount = 0;
    await startServer();
    if (generation === reloadGeneration && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(APP_ORIGIN);
    }
  };

  initMenu(
    Boolean(appSettings.get("onlyLocalDefinitions")),
    async () => {
      if (await downloadKeyboardDefinitions(true)) {
        await reloadDefinitions();
      }
    },
    async (onlyLocal: boolean) => {
      appSettings.set("onlyLocalDefinitions", onlyLocal);
      await reloadDefinitions();
      if (
        !onlyLocal &&
        (await downloadKeyboardDefinitions()) &&
        !appSettings.get("onlyLocalDefinitions")
      ) {
        await reloadDefinitions();
      }
    },
    async () => {
      allowedUnknownDevices.clear();
      appSettings.set("allowedUnknownDevices", []);
      loggedAllowedDevices.clear();
      if (!mainWindow.isDestroyed()) {
        await mainWindow.loadURL(APP_ORIGIN);
      }
    },
    async () => {
      const logDir = path.dirname(log.transports.file.getFile().path);
      const errorMessage = await shell.openPath(logDir);
      if (errorMessage) {
        log.error("Failed to open logs folder", logDir, errorMessage);
      }
    },
  );

  await mainWindow.loadURL(APP_ORIGIN);
};

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
void app
  .whenReady()
  .then(async () => {
    if (!hasSingleInstanceLock) {
      return;
    }

    protocol.handle(APP_SCHEME, (request) => {
      if (serverPort === undefined) {
        return new Response("Local server is not running", { status: 503 });
      }
      const url = toLocalServerUrl(request.url, serverPort);
      if (!url) {
        return new Response("Forbidden", { status: 403 });
      }
      return fetch(url, { method: request.method }).catch(
        () => new Response("Local server is unavailable", { status: 503 }),
      );
    });

    // Redirect Google Fonts requests to the bundled Fira Sans stylesheet so key legends work offline.
    session.defaultSession.webRequest.onBeforeRequest(
      {
        urls: ["https://fonts.googleapis.com/*", "https://fonts.gstatic.com/*"],
      },
      (details, callback) => {
        if (details.url.startsWith("https://fonts.googleapis.com/")) {
          callback({ redirectURL: `${APP_ORIGIN}/desktop-fonts/fonts.css` });
          return;
        }
        callback({ cancel: true });
      },
    );

    if (!appSettings.has("onlyLocalDefinitions")) {
      const choice = await dialog.showMessageBox({
        type: "question",
        title: "Keyboard definition downloads",
        message: "Allow VIA Desktop to download keyboard definitions?",
        detail:
          "If enabled, VIA Desktop will connect to usevia.app to check for definition updates and download definitions for keyboards. Bundled and cached definitions remain available offline. You can change this later in the Settings menu.",
        buttons: ["Use local definitions only", "Enable network downloads"],
        defaultId: 0,
        cancelId: 0,
      });
      appSettings.set("onlyLocalDefinitions", choice.response !== 1);
    }

    if (!appSettings.has("allowedUnknownDevices")) {
      appSettings.set("allowedUnknownDevices", []);
    }
    allowedUnknownDevices = loadAllowedUnknownDevices();

    try {
      await startServer();
    } catch (error) {
      log.error("Failed to start local server", error);
      dialog.showErrorBox(
        "VIA Desktop failed to start",
        error instanceof Error
          ? error.message
          : "Could not start the local VIA server.",
      );
      app.quit();
      return;
    }

    await createWindow();
    void downloadKeyboardDefinitions();

    // Portable Windows packages have no Squirrel installer to run updates.
    if (
      process.platform !== "win32" ||
      fs.existsSync(
        path.resolve(path.dirname(process.execPath), "..", "Update.exe"),
      )
    ) {
      updateElectronApp({
        updateInterval: "1 week",
        logger: log,
      });
    }
  })
  .catch((error) => {
    log.error("Failed during app startup", error);
    app.quit();
  });

app.on("before-quit", () => {
  isQuitting = true;
  supersedePendingStart = undefined;
  clearServerRestartResetTimer();
  serverProcess?.kill();
});

// Quit when all windows are closed, except on macOS. There, it's common
// for applications to stay active until the user quits explicitly with Cmd + Q.
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  if (serverPort !== undefined && BrowserWindow.getAllWindows().length === 0) {
    void createWindow().catch((error) => {
      log.error("Failed to re-create window", error);
    });
  }
});
