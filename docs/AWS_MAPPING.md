# AWS mapping

Every local part is shaped to match a part of AWS IoT. The rows marked "yes" ran
on AWS on 24 December 2026 (`results/aws_run.json`). The others are a plan.

## Component map

| Local part | AWS part | Ran on AWS | What changes |
| --- | --- | --- | --- |
| MQTT broker (`broker/server.py`) | IoT Core | yes | TLS with a certificate per device. The policy allows a device only its own topics. |
| Shadow service (`cloud/shadow.py`) | IoT Device Shadow | yes | Topics start with `$aws` instead of `$iot`. |
| Shadow service storing telemetry | IoT topic rules and the `ingest` Lambda | yes | Runs are worked out from the stored samples, because messages can arrive out of order. |
| SQLite (`api/src/lib/sqliteStore.ts`) | DynamoDB (`dynamoStore.ts`) | yes | Same `pk`/`sk` items. Telemetry samples expire after 7 days. |
| Handlers behind Express (`api/src/handlers`) | Lambda behind an API Gateway HTTP API | yes | Same handlers, bundled with esbuild. |
| Firmware sender (`api/src/lib/ota.ts`) | IoT Core messages | yes | Same chunks and checksum. S3, IoT Jobs and signing would be the production way. |
| Shared API key | Cognito or IAM | no | The AWS run also used the shared key. |
| Pairing over TCP (`device/ble.py`) | Bluetooth and Fleet Provisioning | no | The AWS check creates the certificate itself. |
| Fleet analytics | Glue, Athena or a scheduled Lambda | no | The API serves a file made on the laptop. |
| Dashboard | S3 and CloudFront | no | |

## Shadow topic/state machine

Local topics (AWS equivalent replaces `$iot` with `$aws`):

```
$iot/things/{thing}/shadow/update           device/app -> shadow
$iot/things/{thing}/shadow/update/accepted  shadow -> publisher
$iot/things/{thing}/shadow/update/rejected  shadow -> publisher (400/409)
$iot/things/{thing}/shadow/update/delta     shadow -> device
$iot/things/{thing}/shadow/get              device/app -> shadow
$iot/things/{thing}/shadow/get/accepted     shadow -> requester
$iot/things/{thing}/shadow/get/rejected     shadow -> requester
```

State rules implemented in `cloud/shadow.py`:

1. Every accepted update increments `version` by one and stamps `timestamp`.
2. An update carrying a `version` different from the current version is
   rejected with `{code: 409, message: "Version conflict"}`.
3. `state.desired` and `state.reported` merge recursively; a JSON `null` leaf
   deletes that key.
4. `delta = desired - reported` (recursive, values compared) and is published
   only when non-empty.
5. `clientToken` is echoed on accepted/rejected/get responses.
6. Each leaf in `metadata.desired`/`metadata.reported` carries a `timestamp`.
7. A `get` for an unknown thing returns a 404 on `/shadow/get/rejected`.

Device lifecycle: `UNPROVISIONED -> PAIRING -> PROVISIONED -> CONNECTING ->
ONLINE -> RUNNING -> DOCKED|ERROR` plus `OTA`. The appliance reports these in
`state.reported`, subscribes to `/update/delta`, and applies `power_level`,
`schedule`, `command`, and `ota`.

## DynamoDB single-table layout

```
pk                     sk                              item
THING#<id>             SHADOW                          shadow document (JSON attr)
THING#<id>             TELEMETRY#LATEST                latest telemetry (JSON attr)
THING#<id>             RUN#<started_at:013d>#<run_id>   run history
SAMPLE#<id>            (sent time and number)          one telemetry message (AWS only, 7 days)
COMMAND#<id>           CMD#<created_at:013d>#<cmd_id>  command queue/audit
```

GSI: `thing_id` (HASH) + `ts` (RANGE), projection ALL, matching
`api/infra/template.yaml` and `python/homelink/cloud/store.py`.

## Deployment

`scripts/aws_up.sh` bundles the API and deploys `api/infra/template.yaml` with CloudFormation. It stops if the
account has no budget. `scripts/aws_check.py` measures one simulated appliance and deletes its certificate.
`scripts/aws_down.sh` deletes the stack and the bucket.
