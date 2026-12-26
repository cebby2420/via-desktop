import { Menu, shell } from "electron";
import log from "electron-log/main";
import settings from "electron-settings";

const runMenuAction = (label: string, action: () => Promise<void>) => () => {
  void action().catch((error) => {
    log.error(`Menu action failed (${label})`, error);
  });
};

export const initMenu = (
  downloadKeyboardDefinitions: () => Promise<void>,
  localDefinitionsChanged: () => Promise<void>,
  clearAllowedUnknownDevices: () => Promise<void>,
  openLogsFolder: () => Promise<void>,
) => {
  const menu = Menu.buildFromTemplate([
    { role: "appMenu" },
    { role: "fileMenu" },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
    {
      label: "Settings",
      submenu: [
        {
          id: "force-download",
          label: "Force download definitions",
          enabled: !settings.getSync("onlyLocalDefinitions"),
          click: runMenuAction(
            "Force download definitions",
            downloadKeyboardDefinitions,
          ),
        },
        {
          label: "Only use local definitions",
          type: "checkbox",
          checked: !!settings.getSync("onlyLocalDefinitions"),
          click: (menuItem) => {
            const nextValue = menuItem.checked;
            settings.setSync("onlyLocalDefinitions", nextValue);

            const forceDownloadItem = menu.getMenuItemById("force-download");
            if (forceDownloadItem) {
              forceDownloadItem.enabled = !nextValue;
            }

            void localDefinitionsChanged().catch((error) => {
              log.error(
                "Menu action failed (Only use local definitions)",
                error,
              );
            });
          },
        },
        {
          label: "Clear allowed unknown devices",
          click: runMenuAction(
            "Clear allowed unknown devices",
            clearAllowedUnknownDevices,
          ),
        },
      ],
    },
    {
      role: "help",
      submenu: [
        {
          label: "Open Logs Folder",
          click: runMenuAction("Open Logs Folder", openLogsFolder),
        },
        {
          label: "Learn More",
          click: runMenuAction("Learn More", async () => {
            await shell.openExternal(
              "https://github.com/cebby2420/via-desktop",
            );
          }),
        },
      ],
    },
  ]);
  Menu.setApplicationMenu(menu);
};
