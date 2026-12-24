# HomeLinkIoT

Simulates a connected home appliance from setup to daily use: Bluetooth pairing, MQTT telemetry, a device shadow, firmware updates and a web dashboard.
The MQTT broker, the shadow service and both MQTT packet codecs are written from scratch in Python and TypeScript.
The parts follow the shape of AWS IoT Core, Lambda and DynamoDB.

Environment: everything below ran on one laptop. Nothing has run in AWS. There is no Bluetooth radio: the pairing protocol runs over TCP with Bluetooth's 20-byte packets.

```
appliance simulator -- pairing (TCP) --> setup client
        |
        +-- MQTT --> broker --> shadow service --> SQLite <-- API <-- React dashboard
```

## Results

A 60-second demo with three appliances and a 10-second broker outage:

| Measure | Value |
|---|---:|
| Telemetry messages sent and stored | 369 / 369 |
| Messages kept on the devices during the outage, then delivered | 66 |
| Lost or stored twice | 0 |
| Time until every device had caught up | 1.6 s |
| Pairing, three devices | 17, 59 and 72 ms |
| Good firmware update | Installed |
| Corrupted firmware update | Rejected, old version kept |

Speed on localhost:

| Measure | Value |
|---|---:|
| Broker, 10 clients, QoS 1 | 4,073 messages/s |
| Telemetry sent to stored | p50 0.57 ms, p99 2.74 ms |
| Shadow updates | 2,163/s |
| API, list of devices | p50 0.86 ms, p95 1.70 ms |

The fault detector ran on 1,191 generated appliance runs. It found 49 of the 51 abnormal runs and raised 12 false alarms (precision 0.80, recall 0.96). It was tuned on the same kind of generated data.

Source: [measured results](docs/RESULTS.md).

## What has been checked

| Checked | Not checked |
|---|---|
| Python, API, dashboard and browser tests, in CI on Python 3.11 and 3.12 | AWS IoT Core, Lambda, API Gateway and DynamoDB |
| Broken MQTT packets close only the connection that sent them | Many devices or a real network |
| Outage recovery, version conflicts and firmware rollback | Bluetooth hardware |
| A DynamoDB version of the Python store, against moto | The API with DynamoDB: it only reads SQLite |

`api/infra/template.yaml` describes the AWS resources but would not give a working system yet. [docs/AWS_MAPPING.md](docs/AWS_MAPPING.md) says what is missing.

## How to run

Needs Python 3.11 or newer and Node 20.

```bash
make install
make demo        # pairing, outage, updates
make api         # http://localhost:8080
make dashboard   # http://localhost:5173
make test-py test-ts
```

For the browser tests, run `npx playwright install chromium` in `dashboard/` once, then `make test-e2e`. The [test plan](docs/TEST_PLAN.md) lists what each suite covers.

## Limitations

- Local connections are not encrypted, and the API has one shared key.
- The firmware check finds damaged files, not malicious ones: there is no signature.
- The broker keeps sessions in memory and is not meant for production.

## What I learned

- "No messages lost" takes both sides. The device keeps messages on disk while offline, and the server drops repeats by sequence number.
- A device shadow turns commands into state. A device that was offline does not need every missed command, only the difference between what is wanted and what is.
- Shutting down is harder than starting. The broker's shutdown hung on Python 3.12, because the server there waits for open connections to close.
- Matching names is not compatibility. The local parts look like AWS, but the API still depends on a file and a local broker.
