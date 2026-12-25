# HomeLinkIoT

Simulates a connected home appliance from setup to daily use: Bluetooth pairing, MQTT telemetry, a device shadow, firmware updates and a web dashboard.
The MQTT broker, the shadow service and both MQTT packet codecs are written from scratch in Python and TypeScript.
The same simulated appliance and API also run on AWS IoT Core, Lambda and DynamoDB.

Environment: one laptop, plus one short run in AWS us-east-1. The appliance is simulated. There is no Bluetooth radio: the pairing protocol runs over TCP with Bluetooth's 20-byte packets.

```
appliance simulator -- pairing (TCP) --> setup client
        |
        +-- MQTT --> broker --> shadow service --> SQLite <-- API <-- React dashboard
```

## Results on AWS

One simulated appliance on a home connection, 24 December 2026:

| Measure | Value |
|---|---:|
| API command until the appliance applied it, 50 commands | p50 456 ms, p95 575 ms |
| API command until the API showed it as applied | p50 633 ms, p95 773 ms |
| API, list of devices, 50 requests | p50 296 ms, p95 340 ms |
| Telemetry messages made and stored | 173 / 173 |
| Command sent during a 15-second outage, applied after reconnecting | 1.2 s |
| Good firmware update | Installed in 2.5 s |
| Corrupted firmware update | Rejected, old version kept |

The API times include the trip from the laptop to Virginia. Everything was deleted after the run. Source: [aws_run.json](results/aws_run.json).

## Results on one laptop

| Measure | Value |
|---|---:|
| 60-second demo, 3 appliances: messages sent and stored | 369 / 369 |
| Kept on the devices during a 10-second outage, then delivered | 66, none lost or repeated |
| Pairing, three devices | 17, 59 and 72 ms |
| Broker, 10 clients, QoS 1 | 4,073 messages/s |
| Telemetry sent to stored | p50 0.57 ms, p99 2.74 ms |
| API, list of devices | p50 0.86 ms, p95 1.70 ms |

The fault detector found 49 of 51 abnormal runs among 1,191 generated ones, with 12 false alarms. It was tuned on the same kind of data. Source: [local results](docs/RESULTS.md).

## What has been checked

| Checked | Not checked |
|---|---|
| Python, API, dashboard and browser tests, in CI on Python 3.11 and 3.12 | Many devices at once on AWS |
| One appliance on AWS with its own certificate | Bluetooth hardware and a physical appliance |
| Outage recovery, version conflicts and firmware rollback, locally and on AWS | The dashboard against the AWS API |
| Broken MQTT packets close only the connection that sent them | Weeks of running, or cost at scale |

[docs/AWS_MAPPING.md](docs/AWS_MAPPING.md) shows which AWS service replaces each local part.

## How to run

Needs Python 3.11 or newer and Node 20.

```bash
make install
make demo        # pairing, outage, updates
make api         # http://localhost:8080
make dashboard   # http://localhost:5173
make test-py test-ts
```

On AWS, with the AWS CLI signed in and a budget alert in the account:

```bash
export AWS_REGION=us-east-1
scripts/aws_up.sh
python scripts/aws_check.py   # needs boto3; writes results/aws_run.json
scripts/aws_down.sh           # deletes everything
```

For the browser tests, run `npx playwright install chromium` in `dashboard/` once, then `make test-e2e`. The [test plan](docs/TEST_PLAN.md) lists what each suite covers.

## Limitations

- Local connections are not encrypted; AWS uses TLS and a certificate per device. The API has one shared key in both.
- The firmware check finds damaged files, not malicious ones: there is no signature.
- The broker keeps sessions in memory and is not meant for production.

## What I learned

- "No messages lost" takes both sides. The device keeps messages on disk while offline, and the server drops repeats by sequence number.
- A device shadow turns commands into state. A device that was offline does not need every missed command, only the difference between what is wanted and what is.
- Shutting down is harder than starting. The broker's shutdown hung on Python 3.12, because the server there waits for open connections to close.
- Matching names is not compatibility. The local parts looked like AWS, but the API needed a DynamoDB store and an IoT Core client before it could run there.
- Distance dominates. Storing a message took under 1 ms locally; a command through AWS took about half a second.
