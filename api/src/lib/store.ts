import { randomUUID } from "node:crypto";
import { databasePath, tableName } from "./config.js";

export interface ShadowState {
  desired?: Record<string, unknown> | null;
  reported?: Record<string, unknown> | null;
  delta?: Record<string, unknown> | null;
}

export interface ShadowDoc {
  state: ShadowState;
  version: number;
  timestamp: number;
  clientToken?: string | null;
  metadata?: Record<string, unknown>;
}

export interface Telemetry {
  thing_id: string;
  seq: number;
  ts_ms: number;
  fw_version: string;
  state: string;
  motor_current_a: number;
  motor_rpm: number;
  suction_pa: number;
  battery_pct: number;
  bin_pct: number;
  runtime_s: number;
  error_code: string;
}

export interface RunRecord {
  run_id: string;
  thing_id: string;
  started_at: number;
  ended_at?: number;
  duration_s: number;
  power_level?: number;
  firmware?: string;
  error_code?: string;
  battery_start?: number;
  battery_end?: number;
  motor_current_avg?: number;
  suction_avg?: number;
  samples?: number;
  [key: string]: unknown;
}

export interface CommandRecord {
  command_id: string;
  thing_id: string;
  action: string;
  power_level?: number;
  created_at: number;
  status: string;
  [key: string]: unknown;
}

export interface Store {
  getShadow(thingId: string): Promise<ShadowDoc | null>;
  listShadows(): Promise<Array<{ thingId: string; shadow: ShadowDoc }>>;
  getTelemetry(thingId: string): Promise<Telemetry | null>;
  queryRuns(thingId: string, fromMs?: number, toMs?: number, limit?: number): Promise<RunRecord[]>;
  putCommand(thingId: string, command: NewCommand): Promise<CommandRecord>;
  close(): void;
}

export interface NewCommand {
  action: string;
  power_level?: number;
}

const TS_MAX = 9_999_999_999_999;

export function timeKey(prefix: string, ms: number, id?: string): string {
  const key = `${prefix}#${String(ms).padStart(13, "0")}`;
  return id === undefined ? key : `${key}#${id}`;
}

/** First and last sort key of the runs that started in a time range. */
export function runRange(fromMs?: number, toMs?: number): [string, string] {
  return [timeKey("RUN", fromMs ?? 0), timeKey("RUN", toMs ?? TS_MAX, "\uffff")];
}

let lastCommandAt = 0;

export function commandRecord(thingId: string, command: NewCommand): CommandRecord {
  lastCommandAt = Math.max(Date.now(), lastCommandAt + 1);
  return {
    command_id: randomUUID().replaceAll("-", ""),
    thing_id: thingId,
    action: command.action,
    ...(command.power_level !== undefined ? { power_level: command.power_level } : {}),
    created_at: lastCommandAt,
    status: "queued",
  };
}

let cached: { key: string; store: Promise<Store> } | null = null;

/** DynamoDB when HOMELINK_TABLE is set, otherwise the local SQLite file. */
export function getStore(): Promise<Store> {
  const table = tableName();
  const key = table === null ? databasePath() : `dynamodb:${table}`;
  if (cached?.key !== key) {
    resetStoreCache();
    // Loaded on demand: Lambda has no SQLite driver.
    const store: Promise<Store> =
      table === null
        ? import("./sqliteStore.js").then((module) => new module.SqliteStore(key))
        : import("./dynamoStore.js").then((module) => new module.DynamoStore(table));
    cached = { key, store };
  }
  return cached.store;
}

export function resetStoreCache(): void {
  void cached?.store.then((store) => store.close());
  cached = null;
}
