#!/usr/bin/env python3
"""Run one simulated appliance against the stack from scripts/aws_up.sh and measure it.

Makes a device certificate, uses it, and always deletes it and the device again.
Writes results/aws_run.json, without account numbers, addresses or keys.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import socket
import statistics
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import boto3
from boto3.dynamodb.conditions import Key

from homelink.cloud.shadow import AWS_SHADOW_ROOT, accepted_topic
from homelink.device.appliance import Appliance, DeviceCertificate
from homelink.device.network import Cable

ROOT_CA = "https://www.amazontrust.com/repository/AmazonRootCA1.pem"
RESULTS = Path(__file__).resolve().parents[1] / "results" / "aws_run.json"
OUTAGE_S = 15


def wait_for(what: str, check: Callable[[], Any], timeout: float = 30, every: float = 0.05) -> Any:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        found = check()
        if found:
            return found
        time.sleep(every)
    raise TimeoutError(f"timed out waiting for {what}")


def summary(values_ms: list[float]) -> dict[str, float]:
    ordered = sorted(values_ms)
    return {
        "count": len(ordered),
        "p50_ms": round(statistics.median(ordered), 1),
        "p95_ms": round(ordered[max(0, int(len(ordered) * 0.95 + 0.5) - 1)], 1),
        "max_ms": round(ordered[-1], 1),
    }


class Api:
    def __init__(self, url: str, key: str) -> None:
        self.url, self.key = url, key

    def __call__(self, method: str, path: str, body: Any = None, key: str | None = None) -> tuple[int, Any]:
        request = urllib.request.Request(
            self.url + path,
            method=method,
            data=None if body is None else json.dumps(body).encode(),
            headers={"x-api-key": key or self.key, "content-type": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=20) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read() or b"null")


@contextlib.contextmanager
def certified_device(iot: Any, data: Any, thing: str, policy: str) -> Iterator[DeviceCertificate]:
    """A registered device; its keys live only in a private temporary folder."""
    iot.create_thing(thingName=thing)
    made = iot.create_keys_and_certificate(setAsActive=True)
    arn, certificate_id = made["certificateArn"], made["certificateId"]
    try:
        iot.attach_policy(policyName=policy, target=arn)
        iot.attach_thing_principal(thingName=thing, principal=arn)
        with tempfile.TemporaryDirectory() as folder:
            files = DeviceCertificate(*(Path(folder) / name for name in ("ca.pem", "cert.pem", "device.key")))
            with urllib.request.urlopen(ROOT_CA, timeout=20) as response:
                Path(files.ca_file).write_bytes(response.read())
            Path(files.cert_file).write_text(made["certificatePem"])
            Path(files.key_file).touch(mode=0o600)
            Path(files.key_file).write_text(made["keyPair"]["PrivateKey"])
            yield files
    finally:
        with contextlib.suppress(data.exceptions.ResourceNotFoundException):
            data.delete_thing_shadow(thingName=thing)
        iot.detach_policy(policyName=policy, target=arn)
        iot.detach_thing_principal(thingName=thing, principal=arn)
        iot.update_certificate(certificateId=certificate_id, newStatus="INACTIVE")
        iot.delete_certificate(certificateId=certificate_id, forceDelete=True)
        # The detachment takes a moment to reach the registry.
        for _ in range(10):
            try:
                iot.delete_thing(thingName=thing)
                break
            except iot.exceptions.InvalidRequestException:
                time.sleep(1)


def stored_samples(table: Any, thing: str) -> dict[int, dict[str, Any]]:
    found: dict[int, dict[str, Any]] = {}
    start: dict[str, Any] = {}
    while True:
        page = table.query(
            KeyConditionExpression=Key("pk").eq(f"SAMPLE#{thing}"), ConsistentRead=True, **start
        )
        for item in page["Items"]:
            sample = json.loads(item["attrs"])
            found[sample["seq"]] = sample
        if "LastEvaluatedKey" not in page:
            return found
        start = {"ExclusiveStartKey": page["LastEvaluatedKey"]}


def shadow_latency(api: Api, device: Appliance, thing: str, repeats: int) -> dict[str, Any]:
    """Time from asking the API for a new power level until the device has it, and has said so."""
    confirmed: dict[int, float] = {}
    receive = device.client.on_message

    def listen(client: Any, userdata: Any, message: Any) -> None:
        if message.topic == accepted_topic(thing, AWS_SHADOW_ROOT):
            reported = (json.loads(message.payload).get("state") or {}).get("reported") or {}
            if "power_level" in reported:
                confirmed.setdefault(reported["power_level"], time.perf_counter())
        receive(client, userdata, message)

    device.client.on_message = listen
    applied_ms, confirmed_ms = [], []
    for turn in range(repeats + 1):
        level = 1 + (device.power_level % 5)
        confirmed.clear()
        begin = time.perf_counter()
        status, body = api("POST", f"/devices/{thing}/commands", {"action": "set_power", "power_level": level})
        assert status == 202, (status, body)
        wait_for("the new power level", lambda level=level: device.power_level == level, every=0.001)
        applied = time.perf_counter()
        wait_for("the report", lambda level=level: level in confirmed, every=0.001)
        if turn:  # the first request also starts the function
            applied_ms.append((applied - begin) * 1000)
            confirmed_ms.append((confirmed[level] - begin) * 1000)
        time.sleep(0.3)
    device.client.on_message = receive
    return {"until_applied": summary(applied_ms), "until_confirmed": summary(confirmed_ms)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stack", default=os.environ.get("STACK", "homelink"))
    parser.add_argument("--repeats", type=int, default=50)
    args = parser.parse_args()

    formation, iot = boto3.client("cloudformation"), boto3.client("iot")
    outputs = {
        item["OutputKey"]: item["OutputValue"]
        for item in formation.describe_stacks(StackName=args.stack)["Stacks"][0]["Outputs"]
    }
    function = formation.describe_stack_resource(
        StackName=args.stack, LogicalResourceId="ListDevicesFunction"
    )["StackResourceDetail"]["PhysicalResourceId"]
    settings = boto3.client("lambda").get_function_configuration(FunctionName=function)
    api = Api(outputs["ApiUrl"], settings["Environment"]["Variables"]["HOMELINK_API_KEY"])
    endpoint = settings["Environment"]["Variables"]["HOMELINK_IOT_ENDPOINT"]
    data = boto3.client("iot-data", endpoint_url=f"https://{endpoint}")
    table = boto3.resource("dynamodb").Table(outputs["TableName"])
    thing = f"homelink-check-{uuid.uuid4().hex[:8]}"
    result: dict[str, Any] = {
        "date": time.strftime("%Y-%m-%d"),
        "region": formation.meta.region_name,
    }

    cable = Cable(endpoint, 8883)
    with certified_device(iot, data, thing, outputs["DevicePolicy"]) as files, tempfile.TemporaryDirectory() as spool:
        device = Appliance(
            thing, endpoint, 8883, spool_dir=spool, shadow_root=AWS_SHADOW_ROOT, tls=files, ota_timeout=20
        )
        # Through the cable, but still checking the certificate of the real endpoint.
        device.client._create_socket_connection = lambda: socket.create_connection(("127.0.0.1", cable.port), 5)
        device.set_credentials("check", "check")
        begin = time.perf_counter()
        for attempt in range(5):  # a new certificate can take some seconds to be accepted
            try:
                device.start(timeout=10)
                break
            except (TimeoutError, OSError):
                if attempt == 4:
                    raise
                time.sleep(3)
        try:
            result["first_connection_s"] = round(time.perf_counter() - begin, 2)
            wait_for("the device in the API", lambda: api("GET", f"/devices/{thing}")[0] == 200, every=0.5)
            print("connected", flush=True)

            result["wrong_api_key_status"] = api("GET", "/devices", key="wrong")[0]
            result["old_version_status"] = api(
                "PATCH", f"/devices/{thing}/shadow", {"state": {"desired": {"power_level": 1}}, "version": 0}
            )[0]
            times = []
            for _ in range(args.repeats + 1):
                begin = time.perf_counter()
                assert api("GET", "/devices")[0] == 200
                times.append((time.perf_counter() - begin) * 1000)
            result["api_list_devices"] = summary(times[1:])

            result["command_latency"] = shadow_latency(api, device, thing, args.repeats)
            print("latency", json.dumps(result["command_latency"]), flush=True)

            delays = []
            for _ in range(20):
                seen = device.published_count
                wait_for("a sample", lambda seen=seen: device.published_count > seen, every=0.001)
                acknowledged, seq = time.perf_counter(), device.seq
                wait_for("the stored sample", lambda seq=seq: seq in stored_samples(table, thing), every=0)
                delays.append((time.perf_counter() - acknowledged) * 1000)
            result["acknowledged_until_stored"] = summary(delays)

            assert api("POST", f"/devices/{thing}/commands", {"action": "start"})[0] == 202
            wait_for("the run", lambda: device.state.value == "RUNNING")
            time.sleep(3)
            spooled = device.spooled_count
            cable.unplug()
            time.sleep(OUTAGE_S / 2)
            status, _ = api("POST", f"/devices/{thing}/commands", {"action": "set_power", "power_level": 5})
            assert status == 202 and device.power_level != 5, (status, device.power_level)
            time.sleep(OUTAGE_S / 2)
            cable.plug_in()
            begin = time.perf_counter()
            wait_for("the missed command", lambda: device.power_level == 5, timeout=60)
            command_s = time.perf_counter() - begin
            wait_for("an empty spool", lambda: device.is_connected and not device.spooled_samples(), timeout=60)
            result["outage"] = {
                "seconds": OUTAGE_S,
                "samples_kept_on_device": device.spooled_count - spooled,
                "until_missed_command_applied_s": round(command_s, 2),
                "until_all_samples_sent_s": round(time.perf_counter() - begin, 2),
            }
            print("outage", json.dumps(result["outage"]), flush=True)

            updates = {}
            for version, corrupt in (("1.3.0", False), ("1.4.0", True)):
                before = device.fw_version
                begin = time.perf_counter()
                status, body = api("POST", f"/devices/{thing}/ota", {"version": version, "corrupt": corrupt})
                assert status == 202, (status, body)
                wanted = "rolled_back" if corrupt else "success"
                wait_for(f"update {version}", lambda wanted=wanted: device.ota_status == wanted, timeout=40)
                updates["corrupted" if corrupt else "good"] = {
                    "outcome": device.ota_status,
                    "version_before": before,
                    "version_after": device.fw_version,
                    "seconds": round(time.perf_counter() - begin, 2),
                }
            result["firmware"] = updates

            assert api("POST", f"/devices/{thing}/commands", {"action": "start"})[0] == 202
            wait_for("the second run", lambda: device.state.value == "RUNNING")
            time.sleep(3)
            assert api("POST", f"/devices/{thing}/commands", {"action": "dock"})[0] == 202
            wait_for("docking", lambda: device.state.value == "DOCKED")
            time.sleep(2)
        finally:
            device.stop()
            cable.close()
        made = device.samples_generated
        with contextlib.suppress(TimeoutError):
            wait_for("every sample", lambda: len(stored_samples(table, thing)) >= made, timeout=20, every=0.5)
        stored = stored_samples(table, thing)
        runs = api("GET", f"/devices/{thing}/runs")[1]["runs"]
        result["telemetry"] = {
            "made": made,
            "stored": len(stored),
            "missing": sorted(set(range(1, made + 1)) - set(stored)),
        }
        result["runs"] = [{k: run[k] for k in ("duration_s", "samples", "error_code")} for run in runs]
    with table.batch_writer() as batch:
        for pk in (f"SAMPLE#{thing}", f"THING#{thing}", f"COMMAND#{thing}"):
            for item in table.query(KeyConditionExpression=Key("pk").eq(pk))["Items"]:
                batch.delete_item(Key={"pk": item["pk"], "sk": item["sk"]})
    RESULTS.parent.mkdir(exist_ok=True)
    RESULTS.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
