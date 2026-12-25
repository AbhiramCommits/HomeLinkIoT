import { z } from "zod";
import { tableName } from "../lib/config.js";
import { DynamoStore } from "../lib/dynamoStore.js";
import { computeDelta } from "../lib/shadow.js";

const telemetrySchema = z.object({
  thing_id: z.string().min(1),
  seq: z.number().int().nonnegative(),
  ts_ms: z.number().int().nonnegative(),
  fw_version: z.string(),
  state: z.enum(["IDLE", "RUNNING", "DOCKED", "ERROR", "OTA"]),
  motor_current_a: z.number(),
  motor_rpm: z.number(),
  suction_pa: z.number(),
  battery_pct: z.number(),
  bin_pct: z.number(),
  runtime_s: z.number(),
  error_code: z.string(),
});

const stateSchema = z.record(z.unknown());

const eventSchema = z.union([
  telemetrySchema.extend({ thing: z.string() }),
  z.object({
    thing: z.string(),
    timestamp: z.number(), // seconds; everything else here uses milliseconds
    current: z.object({
      state: z.object({ desired: stateSchema.optional(), reported: stateSchema.optional() }),
      metadata: stateSchema.optional(),
      version: z.number().int(),
    }),
  }),
]);

let store: DynamoStore | null = null;

/** Called by the two IoT rules in infra/template.yaml. */
export async function handler(event: unknown): Promise<void> {
  const parsed = eventSchema.safeParse(event);
  if (!parsed.success) {
    // Trying again would not help, so the message is dropped and logged.
    console.error("invalid message", JSON.stringify(parsed.error.issues).slice(0, 2000));
    return;
  }
  const table = tableName();
  if (table === null) throw new Error("HOMELINK_TABLE is not set");
  store ??= new DynamoStore(table);
  const { thing, ...message } = parsed.data;
  if ("thing_id" in message) {
    if (message.thing_id !== thing) {
      console.error("telemetry names another device than its topic", thing);
      return;
    }
    await store.putTelemetry(message);
    return;
  }
  const { state, metadata, version } = message.current;
  const desired = state.desired ?? {};
  const reported = state.reported ?? {};
  await store.putShadow(thing, {
    state: { desired, reported, delta: computeDelta(desired, reported) },
    version,
    timestamp: message.timestamp * 1000,
    metadata: metadata ?? {},
  });
}
