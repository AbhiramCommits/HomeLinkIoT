import { brokerConfig, iotEndpoint } from "./config.js";
import { ApiError } from "./http.js";
import { MqttError, publishMessages, type OutgoingMessage } from "./mqtt.js";

const SHADOW_UPDATE = /^\$iot\/things\/([^/]+)\/shadow\/update$/;

/** Sends messages in order: to AWS IoT Core when it is configured, else to the local broker. */
export async function sendToDevice(messages: OutgoingMessage[], timeoutMs = 3000): Promise<void> {
  const endpoint = iotEndpoint();
  if (endpoint !== null) {
    await sendToIotCore(messages, endpoint);
    return;
  }
  const { host, port } = brokerConfig();
  try {
    await publishMessages(messages, host, port, timeoutMs);
  } catch (error) {
    if (error instanceof MqttError) {
      throw new ApiError(503, "MQTT broker unavailable", { reason: error.message });
    }
    throw error;
  }
}

async function sendToIotCore(messages: OutgoingMessage[], endpoint: string): Promise<void> {
  const { IoTDataPlaneClient, PublishCommand, UpdateThingShadowCommand } = await import(
    "@aws-sdk/client-iot-data-plane"
  );
  const url = endpoint.includes("://") ? endpoint : `https://${endpoint}`;
  const client = new IoTDataPlaneClient({ endpoint: url });
  try {
    for (const { topic, payload } of messages) {
      const thingName = SHADOW_UPDATE.exec(topic)?.[1];
      const bytes = Buffer.from(payload);
      if (thingName !== undefined) {
        await client.send(new UpdateThingShadowCommand({ thingName, payload: bytes }));
      } else {
        await client.send(new PublishCommand({ topic, qos: 1, payload: bytes }));
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    if (error instanceof Error && error.name === "ConflictException") {
      throw new ApiError(409, "Version conflict", { reason });
    }
    throw new ApiError(503, "AWS IoT Core unavailable", { reason });
  } finally {
    client.destroy();
  }
}
