import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
  commandRecord,
  runRange,
  timeKey,
  type CommandRecord,
  type NewCommand,
  type RunRecord,
  type ShadowDoc,
  type Store,
  type Telemetry,
} from "./store.js";

export class SqliteStore implements Store {
  readonly file: string;
  private readonly db: Database.Database;

  constructor(file: string) {
    this.file = file;
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS homelink (
        pk TEXT NOT NULL,
        sk TEXT NOT NULL,
        attrs TEXT NOT NULL,
        thing_id TEXT,
        ts INTEGER,
        PRIMARY KEY (pk, sk)
      );
      CREATE INDEX IF NOT EXISTS thing_id_ts ON homelink (thing_id, ts);
    `);
  }

  private getRow(pk: string, sk: string): { attrs: string } | undefined {
    return this.db
      .prepare("SELECT attrs FROM homelink WHERE pk = ? AND sk = ?")
      .get(pk, sk) as { attrs: string } | undefined;
  }

  async getShadow(thingId: string): Promise<ShadowDoc | null> {
    const row = this.getRow(`THING#${thingId}`, "SHADOW");
    return row ? (JSON.parse(row.attrs) as ShadowDoc) : null;
  }

  async listShadows(): Promise<Array<{ thingId: string; shadow: ShadowDoc }>> {
    const rows = this.db
      .prepare("SELECT thing_id, attrs FROM homelink WHERE sk = 'SHADOW' ORDER BY thing_id")
      .all() as Array<{ thing_id: string; attrs: string }>;
    return rows
      .filter((row) => Boolean(row.thing_id))
      .map((row) => ({ thingId: row.thing_id, shadow: JSON.parse(row.attrs) as ShadowDoc }));
  }

  async getTelemetry(thingId: string): Promise<Telemetry | null> {
    const row = this.getRow(`THING#${thingId}`, "TELEMETRY#LATEST");
    return row ? (JSON.parse(row.attrs) as Telemetry) : null;
  }

  async queryRuns(
    thingId: string,
    fromMs?: number,
    toMs?: number,
    limit = 200,
  ): Promise<RunRecord[]> {
    const [lower, upper] = runRange(fromMs, toMs);
    const rows = this.db
      .prepare(
        `SELECT attrs FROM homelink
         WHERE pk = ? AND sk >= ? AND sk <= ?
         ORDER BY sk DESC LIMIT ?`,
      )
      .all(`THING#${thingId}`, lower, upper, limit) as Array<{ attrs: string }>;
    return rows.map((row) => JSON.parse(row.attrs) as RunRecord);
  }

  async putCommand(thingId: string, command: NewCommand): Promise<CommandRecord> {
    const record = commandRecord(thingId, command);
    const key = timeKey("CMD", record.created_at, record.command_id);
    this.db
      .prepare("INSERT INTO homelink (pk, sk, attrs, thing_id, ts) VALUES (?, ?, ?, ?, ?)")
      .run(`COMMAND#${thingId}`, key, JSON.stringify(record), thingId, record.created_at);
    return record;
  }

  close(): void {
    this.db.close();
  }
}
