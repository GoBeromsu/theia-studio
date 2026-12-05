// C4 settings rows (migrations 0001 through 0003) as one Settings object (api/engine.schema.json#/$defs/Settings).
// WS1 owns the API write path (PUT /settings).
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Settings, SettingsPatch } from "@studio/contracts";
import { all, nowIso, run, tx, type Db } from "./db.ts";
import { HttpError } from "./errors.ts";

export function readSettings(db: Db): Settings {
  const rows = all<{ key: string; value_json: string }>(db, "SELECT key, value_json FROM settings");
  const out: Record<string, unknown> = {};
  for (const r of rows) out[r.key] = JSON.parse(r.value_json);
  return out as unknown as Settings;
}

export function patchSettings(db: Db, patch: SettingsPatch, now: number): Settings {
  const current = readSettings(db);
  tx(db, () => {
    for (const [key, value] of Object.entries(patch)) {
      const next = key === "budget" ? { ...current.budget, ...(value as object) } : value;
      run(
        db,
        "INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        key,
        JSON.stringify(next),
        nowIso(now),
      );
    }
  });
  return readSettings(db);
}

/**
 * Rules of PUT /settings the JSON schema cannot state, checked on the settings the patch would produce (400
 * invalid_settings): the verify adapter differs from the work adapter (4.5 rule 2) and the insight age-bucket
 * bounds are strictly ascending (packages/insight scores by them).
 */
export function checkSettingsPatch(current: Settings, patch: SettingsPatch): void {
  const next = { ...current, ...patch } as Settings;
  if (next.verify_adapter === next.work_adapter) {
    throw new HttpError(400, "invalid_settings", `verify_adapter ${next.verify_adapter} equals work_adapter; the verify adapter must differ from the work adapter (4.5 rule 2)`);
  }
  // Existing assignments are historical data. Retire CLI executors and keep Theia phases distinct,
  // without disallowing other trusted registries or changing the settings schema's api-* extension point.
  for (const key of ['work_adapter','verify_adapter'] as const) {
    const id=patch[key]; if (id===undefined || id===current[key])continue;
    const opposite=key==='work_adapter' ? 'api-theia-verify' : 'api-theia-work';
    if (['claude-cli','codex-cli',opposite].includes(id))
      throw new HttpError(400,'invalid_settings',`${key}: cannot select a retired CLI or another native phase. Use ${key==='work_adapter'?'api-theia-work':'api-theia-verify'} for Theia.`);
  }
  const bounds = next.insight.outlier.bucket_bounds_days;
  if (bounds.some((b, i) => i > 0 && b <= bounds[i - 1]!)) {
    throw new HttpError(400, "invalid_settings", `insight.outlier.bucket_bounds_days must be strictly ascending, got [${bounds.join(", ")}]`);
  }
}

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

/** Absolute data root (settings.data_root with ~ expanded). */
export const dataRoot = (s: Settings): string => resolve(expandHome(s.data_root));
