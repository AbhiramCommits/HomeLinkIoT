import { createHash } from "node:crypto";
import { ConditionalCheckFailedException, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  type QueryCommandInput,
} from "@aws-sdk/lib-dynamodb";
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

const SAMPLE_DAYS = 7;

type Item = Record<string, unknown>;

/** Same keys as python/homelink/cloud/store.py, plus one item per telemetry sample. */
export class DynamoStore implements Store {
  private readonly client: DynamoDBDocumentClient;

  constructor(private readonly table: string) {
    const endpoint = process.env.HOMELINK_DYNAMODB_ENDPOINT;
    this.client = DynamoDBDocumentClient.from(new DynamoDBClient(endpoint ? { endpoint } : {}));
  }

  private async get<T>(pk: string, sk: string): Promise<T | null> {
    const { Item: item } = await this.client.send(
      new GetCommand({ TableName: this.table, Key: { pk, sk }, ConsistentRead: true }),
    );
    return item ? (JSON.parse(String(item.attrs)) as T) : null;
  }

  private async query<T>(
    pk: string,
    lower: string,
    upper: string,
    options: Partial<QueryCommandInput> = {},
  ): Promise<T[]> {
    const found: T[] = [];
    let start: Item | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk AND sk BETWEEN :lower AND :upper",
          ExpressionAttributeValues: { ":pk": pk, ":lower": lower, ":upper": upper },
          ConsistentRead: true,
          ExclusiveStartKey: start,
          ...options,
        }),
      );
      found.push(...(page.Items ?? []).map((item) => JSON.parse(String(item.attrs)) as T));
      start = page.LastEvaluatedKey;
    } while (start && (options.Limit === undefined || found.length < options.Limit));
    return found;
  }

  /** Writes an item, unless a newer one is stored already: IoT rules can run out of order. */
  private async putNewer(item: Item, order: string): Promise<void> {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.table,
          Item: item,
          ConditionExpression: "attribute_not_exists(pk) OR #order < :value",
          ExpressionAttributeNames: { "#order": order },
          ExpressionAttributeValues: { ":value": item[order] },
        }),
      );
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }
  }

  async getShadow(thingId: string): Promise<ShadowDoc | null> {
    return this.get<ShadowDoc>(`THING#${thingId}`, "SHADOW");
  }

  async listShadows(): Promise<Array<{ thingId: string; shadow: ShadowDoc }>> {
    const found: Array<{ thingId: string; shadow: ShadowDoc }> = [];
    let start: Item | undefined;
    do {
      const page = await this.client.send(
        new ScanCommand({
          TableName: this.table,
          FilterExpression: "sk = :shadow",
          ExpressionAttributeValues: { ":shadow": "SHADOW" },
          ExclusiveStartKey: start,
        }),
      );
      for (const item of page.Items ?? []) {
        found.push({
          thingId: String(item.thing_id),
          shadow: JSON.parse(String(item.attrs)) as ShadowDoc,
        });
      }
      start = page.LastEvaluatedKey;
    } while (start);
    return found.sort((a, b) => (a.thingId < b.thingId ? -1 : 1));
  }

  async getTelemetry(thingId: string): Promise<Telemetry | null> {
    return this.get<Telemetry>(`THING#${thingId}`, "TELEMETRY#LATEST");
  }

  async queryRuns(
    thingId: string,
    fromMs?: number,
    toMs?: number,
    limit = 200,
  ): Promise<RunRecord[]> {
    const [lower, upper] = runRange(fromMs, toMs);
    const newestFirst = { ScanIndexForward: false, Limit: limit };
    const runs = await this.query<RunRecord>(`THING#${thingId}`, lower, upper, newestFirst);
    return runs.slice(0, limit);
  }

  async putCommand(thingId: string, command: NewCommand): Promise<CommandRecord> {
    const record = commandRecord(thingId, command);
    await this.client.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          pk: `COMMAND#${thingId}`,
          sk: timeKey("CMD", record.created_at, record.command_id),
          attrs: JSON.stringify(record),
          thing_id: thingId,
          ts: record.created_at,
        },
      }),
    );
    return record;
  }

  async putShadow(thingId: string, shadow: ShadowDoc): Promise<void> {
    await this.putNewer(
      {
        pk: `THING#${thingId}`,
        sk: "SHADOW",
        attrs: JSON.stringify(shadow),
        thing_id: thingId,
        ts: shadow.timestamp,
        version: shadow.version,
      },
      "version",
    );
  }

  /** Stores one sample. Storing it again changes nothing. */
  async putTelemetry(sample: Telemetry): Promise<void> {
    const thingId = sample.thing_id;
    const attrs = JSON.stringify(sample);
    await this.client.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          pk: `SAMPLE#${thingId}`,
          sk: timeKey("SAMPLE", sample.ts_ms, String(sample.seq).padStart(10, "0")),
          attrs,
          expires_at: Math.floor(Date.now() / 1000) + SAMPLE_DAYS * 86_400,
        },
      }),
    );
    await this.putNewer(
      { pk: `THING#${thingId}`, sk: "TELEMETRY#LATEST", attrs, thing_id: thingId, ts: sample.ts_ms },
      "ts",
    );
    await this.updateRun(sample);
  }

  /**
   * Samples can arrive late and in any order, so a run is worked out from the stored
   * samples whenever one arrives that ends a run or belongs to a run that has ended.
   */
  private async updateRun(sample: Telemetry): Promise<void> {
    if (sample.state === "RUNNING") {
      const end = await this.firstAfterRun(sample);
      if (end) await this.writeRun(end);
      return;
    }
    const [previous] = await this.query<Telemetry>(
      `SAMPLE#${sample.thing_id}`,
      timeKey("SAMPLE", 0),
      timeKey("SAMPLE", sample.ts_ms - 1, "\uffff"),
      { ScanIndexForward: false, Limit: 1 },
    );
    if (previous?.state === "RUNNING") await this.writeRun(sample);
  }

  private async firstAfterRun(sample: Telemetry): Promise<Telemetry | null> {
    const later = await this.query<Telemetry>(
      `SAMPLE#${sample.thing_id}`,
      timeKey("SAMPLE", sample.ts_ms),
      "SAMPLE#\uffff",
    );
    return later.find((other) => other.state !== "RUNNING") ?? null;
  }

  /** Builds the run that ended with this first sample after it. */
  private async writeRun(end: Telemetry): Promise<void> {
    const thingId = end.thing_id;
    const samples: Telemetry[] = [];
    const earlier = await this.query<Telemetry>(
      `SAMPLE#${thingId}`,
      timeKey("SAMPLE", 0),
      timeKey("SAMPLE", end.ts_ms - 1, "\uffff"),
      { ScanIndexForward: false },
    );
    for (const sample of earlier) {
      if (sample.state !== "RUNNING") break;
      samples.unshift(sample);
    }
    const first = samples[0];
    const last = samples.at(-1);
    if (!first || !last) return;
    const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
    const reported = (await this.getShadow(thingId))?.state.reported ?? {};
    const startedAt = Math.max(0, first.ts_ms - Math.round(first.runtime_s * 1000));
    const run: RunRecord = {
      run_id: createHash("sha256").update(`${thingId}:${end.ts_ms}`).digest("hex").slice(0, 32),
      thing_id: thingId,
      started_at: startedAt,
      ended_at: end.ts_ms,
      duration_s: (end.ts_ms - startedAt) / 1000,
      power_level: Number(reported.power_level ?? 3),
      firmware: last.fw_version,
      error_code: last.error_code,
      battery_start: first.battery_pct,
      battery_end: last.battery_pct,
      motor_current_avg: Number(mean(samples.map((s) => s.motor_current_a)).toFixed(4)),
      suction_avg: Number(mean(samples.map((s) => s.suction_pa)).toFixed(2)),
      samples: samples.length,
    };
    const sk = timeKey("RUN", startedAt, run.run_id);
    // Replace what was worked out before the late samples arrived.
    for (const old of await this.queryRuns(thingId, undefined, end.ts_ms, 5)) {
      const oldKey = timeKey("RUN", old.started_at, old.run_id);
      if (oldKey === sk || (old.ended_at ?? 0) <= startedAt) continue;
      await this.client.send(
        new DeleteCommand({ TableName: this.table, Key: { pk: `THING#${thingId}`, sk: oldKey } }),
      );
    }
    await this.client.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          pk: `THING#${thingId}`,
          sk,
          attrs: JSON.stringify(run),
          thing_id: thingId,
          ts: startedAt,
        },
      }),
    );
  }

  close(): void {
    this.client.destroy();
  }
}
