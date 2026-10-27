import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";

/** App settings changed from the Settings page. Kept in a JSON file outside the code (SETTINGS_FILE). */
export interface AppSettings {
  /** Operation types where the shelf must be confirmed for every product. */
  sourceScanPickingTypeIds: number[];
}

let cached: Promise<AppSettings | null> | null = null;

async function load(): Promise<AppSettings | null> {
  try {
    return JSON.parse(await readFile(config.settingsFile, "utf8")) as AppSettings;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** The saved settings, or null if they've never been changed from the Settings page. */
export function getSettings(): Promise<AppSettings | null> {
  cached ??= load().catch((err) => {
    cached = null;
    throw err;
  });
  return cached;
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  await mkdir(path.dirname(config.settingsFile), { recursive: true });
  // Write then rename, so a crash mid-write can't leave a half-written file.
  const tmpFile = `${config.settingsFile}.tmp`;
  await writeFile(tmpFile, JSON.stringify(settings, null, 2));
  await rename(tmpFile, config.settingsFile);
  cached = Promise.resolve(settings);
}
