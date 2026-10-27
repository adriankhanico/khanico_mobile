import "dotenv/config";
import path from "node:path";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export const config = {
  port: Number(process.env.PORT ?? 3001),
  odoo: {
    baseUrl: required("ODOO_BASE_URL"),
    db: required("ODOO_DB"),
  },
  sessionSecret: required("SESSION_SECRET"),
  clientOrigin: process.env.CLIENT_ORIGIN ?? "http://localhost:5173",
  cookieSecure: process.env.COOKIE_SECURE === "true",
  /** Where the Settings page saves its settings. */
  settingsFile: path.resolve(process.env.SETTINGS_FILE ?? "data/settings.json"),
  /**
   * Operation type names (as in Odoo, any case) where the shelf must be confirmed for every product —
   * only used until the shelf rule is first changed on the Settings page.
   */
  sourceScanOperationTypes: (process.env.SOURCE_SCAN_OPERATION_TYPES ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean),
};
