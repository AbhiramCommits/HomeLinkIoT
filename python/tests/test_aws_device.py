"""The parts of the device that are only used with AWS IoT Core."""

from __future__ import annotations

import datetime
import ipaddress
import socket
import ssl
import threading
import time

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from homelink.cloud.shadow import AWS_SHADOW_ROOT
from homelink.device.appliance import Appliance, DeviceCertificate, main
from homelink.device.network import Cable


def _wait(predicate, timeout: float = 15.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return bool(predicate())


def _issue(name: str, folder, issuer=None):
    """A certificate signed by ``issuer``, or by itself if there is none."""
    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    now = datetime.datetime.now(datetime.UTC)
    builder = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer[0].subject if issuer else subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=issuer is None, path_length=None), critical=True)
        .add_extension(
            x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]),
            critical=False,
        )
    )
    certificate = builder.sign(issuer[1] if issuer else key, hashes.SHA256())
    cert_file, key_file = folder / f"{name}.pem", folder / f"{name}.key"
    cert_file.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    key_file.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    return (certificate, key), cert_file, key_file


def test_device_signs_in_with_its_certificate_and_uses_aws_topics(tmp_path) -> None:
    ca, ca_file, _ = _issue("ca", tmp_path)
    _, server_cert, server_key = _issue("server", tmp_path, ca)
    _, cert_file, key_file = _issue("vac-009", tmp_path, ca)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(server_cert, server_key)
    context.load_verify_locations(ca_file)
    context.verify_mode = ssl.CERT_REQUIRED
    seen: dict[str, object] = {}
    listener = socket.create_server(("127.0.0.1", 0))

    def serve() -> None:
        raw, _ = listener.accept()
        with context.wrap_socket(raw, server_side=True) as connection:
            seen["name"] = dict(item[0] for item in connection.getpeercert()["subject"])["commonName"]
            connection.settimeout(2)
            connection.recv(4096)
            connection.sendall(b"\x20\x02\x00\x00")  # CONNACK: accepted
            data = b""
            while data.count(b"$aws/things/vac-009/shadow/") < 4:
                data += connection.recv(4096)
            seen["data"] = data

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    device = Appliance(
        "vac-009",
        "127.0.0.1",
        listener.getsockname()[1],
        spool_dir=tmp_path / "spool",
        shadow_root=AWS_SHADOW_ROOT,
        tls=DeviceCertificate(ca_file, cert_file, key_file),
    )
    try:
        device.start()
        thread.join(timeout=5)
    finally:
        device.stop()
        listener.close()
    assert seen["name"] == "vac-009"
    data = seen["data"]
    for topic in (b"update/delta", b"update/accepted", b"get", b"update"):
        assert b"$aws/things/vac-009/shadow/" + topic in data
    assert b"$iot" not in data


def test_no_sample_is_lost_when_the_network_goes_silent(broker, shadow, tmp_path) -> None:
    _, port = broker
    service, _, _ = shadow
    received: list[int] = []
    persist = service.store.put_telemetry

    def record(thing_id, telemetry):
        received.append(telemetry["seq"])
        persist(thing_id, telemetry)

    service.store.put_telemetry = record  # type: ignore[method-assign]
    cable = Cable("127.0.0.1", port)
    device = Appliance(
        "vac-010", "127.0.0.1", cable.port, spool_dir=tmp_path / "spool", sample_interval=0.1
    )
    try:
        device.start()
        assert _wait(lambda: device.published_count >= 5)
        cable.unplug()
        assert _wait(lambda: device.spooled_count >= 2)
        cable.plug_in()
        assert _wait(lambda: device.replayed_count >= 2 and not device.spooled_samples())
        made = device.samples_generated
        assert _wait(lambda: received and received[-1] >= made)
    finally:
        device.stop()
        cable.close()
    assert received == list(range(1, received[-1] + 1))


def test_command_line_wants_all_three_files() -> None:
    with pytest.raises(SystemExit):
        main(["--ca", "ca.pem", "--cert", "device.pem"])
