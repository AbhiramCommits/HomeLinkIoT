import http from "node:http";
import type { AddressInfo } from "node:net";
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { handler as ingest } from "../src/handlers/ingest.js";
import { createApp } from "../src/local.js";
import { computeDelta } from "../src/lib/shadow.js";
import { resetStoreCache } from "../src/lib/store.js";
import { AUTH } from "./testEnv.js";

const endpoint = process.env.HOMELINK_TEST_DYNAMODB;
const TABLE = "homelink-test";
const START = 1_760_000_000_000;

describe("computeDelta", () => {
  it("returns only what the device has not reported", () => {
    const desired = { power_level: 4, schedule: { days: [1, 3], hour: 9 }, ota: { size: 1 } };
    const reported = { power_level: 4, schedule: { days: [1, 3], hour: 8 }, extra: true };
    expect(computeDelta(desired, reported)).toEqual({ schedule: { hour: 9 }, ota: { size: 1 } });
    expect(computeDelta(desired, desired)).toEqual({});
  });
});

/** Stands in for IoT Core's HTTPS interface, which has no local version. */
interface FakeIot {
  url: string;
  calls: Array<{ path: string; body: unknown }>;
  fail: { status: number; type: string } | null;
  close: () => Promise<void>;
}

async function startFakeIot(): Promise<FakeIot> {
  const fake: FakeIot = { url: "", calls: [], fail: null, close: async () => undefined };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const path = decodeURIComponent(req.url ?? "");
      fake.calls.push({ path, body: JSON.parse(Buffer.concat(chunks).toString("utf-8")) });
      if (fake.fail) {
        res.writeHead(fake.fail.status, { "x-amzn-errortype": fake.fail.type });
        res.end(JSON.stringify({ message: "refused" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = () => new Promise((resolve) => server.close(() => resolve()));
  return fake;
}

function sample(index: number, state: string, overrides: Record<string, unknown> = {}) {
  return {
    thing: "vac-001",
    thing_id: "vac-001",
    seq: index + 1,
    ts_ms: START + index * 500,
    fw_version: "1.2.0",
    state,
    motor_current_a: 1 + index,
    motor_rpm: 2000,
    suction_pa: 1500,
    battery_pct: 90 - index,
    bin_pct: 5,
    runtime_s: state === "RUNNING" ? 0.5 : 0,
    error_code: "NONE",
    ...overrides,
  };
}

function shadow(version: number, desired: object, reported: object) {
  return {
    thing: "vac-001",
    timestamp: START / 1000 + version,
    previous: {},
    current: { state: { desired, reported }, metadata: {}, version },
  };
}

// CI always sets the variable; without it there is no DynamoDB to test against.
describe.skipIf(!endpoint)("with DynamoDB and IoT Core", () => {
  let dynamo: DynamoDBClient;
  let iot: FakeIot;
  const app = createApp();
  const get = (path: string) => request(app).get(path).set(AUTH);

  beforeAll(async () => {
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "local");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "local");
    vi.stubEnv("HOMELINK_DYNAMODB_ENDPOINT", endpoint);
    vi.stubEnv("HOMELINK_TABLE", TABLE);
    vi.stubEnv("HOMELINK_API_KEY", "test-key");
    iot = await startFakeIot();
    vi.stubEnv("HOMELINK_IOT_ENDPOINT", iot.url);
    dynamo = new DynamoDBClient({ endpoint });
    resetStoreCache();
  });

  afterAll(async () => {
    resetStoreCache();
    await iot.close();
    dynamo.destroy();
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    iot.calls.length = 0;
    iot.fail = null;
    await dynamo.send(new DeleteTableCommand({ TableName: TABLE })).catch(() => undefined);
    await dynamo.send(
      new CreateTableCommand({
        TableName: TABLE,
        BillingMode: "PAY_PER_REQUEST",
        AttributeDefinitions: [
          { AttributeName: "pk", AttributeType: "S" },
          { AttributeName: "sk", AttributeType: "S" },
        ],
        KeySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
      }),
    );
  });

  it("serves a device from what the IoT rules delivered", async () => {
    await ingest(shadow(3, { power_level: 4 }, { power_level: 2, state: "RUNNING" }));
    await ingest(sample(0, "RUNNING"));
    const list = await get("/devices");
    expect(list.body.count).toBe(1);
    const { body } = await get("/devices/vac-001");
    expect(body.shadow.version).toBe(3);
    expect(body.shadow.timestamp).toBe(START + 3000);
    expect(body.shadow.state.delta).toEqual({ power_level: 4 });
    expect(body.telemetry.seq).toBe(1);
    expect(body.telemetry).not.toHaveProperty("thing");
    expect((await get("/devices/vac-404")).status).toBe(404);
  });

  it("keeps the newest shadow and sample when messages arrive late", async () => {
    await ingest(shadow(5, { power_level: 5 }, {}));
    await ingest(shadow(4, { power_level: 1 }, {}));
    await ingest(sample(6, "IDLE"));
    await ingest(sample(2, "IDLE"));
    const { body } = await get("/devices/vac-001");
    expect(body.shadow.version).toBe(5);
    expect(body.telemetry.seq).toBe(7);
  });

  it("works out the same single run in any order and with repeats", async () => {
    const samples = [
      sample(0, "IDLE"),
      ...[1, 2, 3, 4].map((index) => sample(index, "RUNNING", { runtime_s: index * 0.5 })),
      sample(5, "DOCKED"),
      sample(6, "DOCKED"),
    ];
    const orders = [
      [0, 1, 2, 3, 4, 5, 6],
      [6, 5, 4, 3, 2, 1, 0],
      [0, 6, 2, 4, 5, 1, 3, 3, 5],
    ];
    for (const order of orders) {
      for (const index of order) await ingest(samples[index]);
      await ingest(shadow(1, {}, { power_level: 2 }));
      const { body } = await get("/devices/vac-001/runs");
      expect(body.count).toBe(1);
      expect(body.runs[0]).toMatchObject({
        started_at: START,
        ended_at: START + 2500,
        duration_s: 2.5,
        samples: 4,
        battery_start: 89,
        battery_end: 86,
        motor_current_avg: 3.5,
      });
    }
  });

  it("keeps separate runs apart", async () => {
    for (const [index, state] of ["RUNNING", "IDLE", "RUNNING", "IDLE"].entries()) {
      await ingest(sample(index * 4, state));
    }
    await ingest(shadow(1, {}, {}));
    expect((await get("/devices/vac-001/runs")).body.count).toBe(2);
    expect((await get(`/devices/vac-001/runs?from=${START + 1000}`)).body.count).toBe(1);
    expect((await get("/devices/vac-001/runs?limit=1")).body.count).toBe(1);
  });

  it("drops messages that are invalid or name another device", async () => {
    await ingest({ thing: "vac-001", seq: "one" });
    await ingest(sample(0, "RUNNING", { thing: "vac-002" }));
    expect((await get("/devices")).body.count).toBe(0);
  });

  it("sends commands through the shadow and the command topic", async () => {
    await ingest(shadow(1, {}, {}));
    const response = await request(app)
      .post("/devices/vac-001/commands")
      .set(AUTH)
      .send({ action: "set_power", power_level: 5 });
    expect(response.status).toBe(202);
    expect(iot.calls.map((call) => call.path)).toEqual([
      "/things/vac-001/shadow",
      "/topics/homelink/vac-001/commands?qos=1",
    ]);
    expect(iot.calls[0]?.body).toMatchObject({ state: { desired: { power_level: 5 } } });
    expect(iot.calls[1]?.body).toMatchObject({ action: "set_power", status: "queued" });
  });

  it("sends a firmware update in order", async () => {
    await ingest(shadow(1, {}, {}));
    const response = await request(app).post("/devices/vac-001/ota").set(AUTH).send({});
    expect(response.status).toBe(202);
    expect(iot.calls).toHaveLength(9);
    expect(iot.calls.slice(1).map((call) => (call.body as { index: number }).index)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7,
    ]);
  });

  it("reports a version conflict and an outage of IoT Core", async () => {
    await ingest(shadow(1, {}, {}));
    const patch = () =>
      request(app)
        .patch("/devices/vac-001/shadow")
        .set(AUTH)
        .send({ state: { desired: { power_level: 2 } }, version: 1 });
    iot.fail = { status: 409, type: "ConflictException" };
    expect((await patch()).status).toBe(409);
    iot.fail = { status: 401, type: "UnauthorizedException" };
    expect((await patch()).status).toBe(503);
  });
});
