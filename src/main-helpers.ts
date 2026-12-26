export const APP_SCHEME = "via-desktop";
export const APP_HOST = "index.html";
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

export type WindowBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
  isMaximized?: boolean;
};

export type DisplayWorkArea = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export const isViaOrigin = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === `${APP_SCHEME}:` &&
      parsed.host.toLowerCase() === APP_HOST &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
};

export const isExternalHttpUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

export const toLocalServerUrl = (
  requestUrl: string,
  port: number,
): URL | undefined => {
  if (!isViaOrigin(requestUrl)) {
    return undefined;
  }
  const requested = new URL(requestUrl);
  const url = new URL(`http://127.0.0.1:${port}`);
  url.pathname = requested.pathname || "/";
  url.search = requested.search;
  return url;
};

export const getVendorProductId = (
  vendorId: number,
  productId: number,
): number => vendorId * 65536 + productId;

export const formatUsbId = (vendorId: number, productId: number): string =>
  `${vendorId.toString(16).padStart(4, "0")}:${productId.toString(16).padStart(4, "0")}`;

export const getVisibleWindowBounds = (
  raw: unknown,
  workAreas: DisplayWorkArea[],
): WindowBounds | undefined => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const { x, y, width, height, isMaximized } = raw as Record<string, unknown>;
  if (
    typeof x !== "number" ||
    !Number.isFinite(x) ||
    typeof y !== "number" ||
    !Number.isFinite(y) ||
    typeof width !== "number" ||
    !Number.isFinite(width) ||
    typeof height !== "number" ||
    !Number.isFinite(height) ||
    width < 1024 ||
    height < 768
  ) {
    return undefined;
  }

  const bounds = { x, y, width, height };
  const visibleOnDisplay = workAreas.some((workArea) => {
    const overlapX =
      Math.min(bounds.x + bounds.width, workArea.x + workArea.width) -
      Math.max(bounds.x, workArea.x);
    const overlapY =
      Math.min(bounds.y + bounds.height, workArea.y + workArea.height) -
      Math.max(bounds.y, workArea.y);
    return overlapX >= 100 && overlapY >= 100;
  });

  if (!visibleOnDisplay) {
    return undefined;
  }

  return {
    ...bounds,
    isMaximized: typeof isMaximized === "boolean" ? isMaximized : false,
  };
};
