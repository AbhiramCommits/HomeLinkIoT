"""A network cable for tests: a TCP relay that can go silent and come back."""

from __future__ import annotations

import socket
import threading
from contextlib import suppress


class Cable:
    """Relays to one server. While unplugged, nothing passes and nobody is told.

    That is what a lost Wi-Fi signal looks like: the connection seems open, but
    messages and their acknowledgements disappear.
    """

    def __init__(self, host: str, port: int) -> None:
        self.target = (host, port)
        self._plugged = threading.Event()
        self._plugged.set()
        self._pairs: list[tuple[socket.socket, socket.socket]] = []
        self._lock = threading.Lock()
        self._listener = socket.create_server(("127.0.0.1", 0))
        self.port = int(self._listener.getsockname()[1])
        threading.Thread(target=self._accept, daemon=True).start()

    def unplug(self) -> None:
        self._plugged.clear()

    def plug_in(self) -> None:
        """New connections work again; the old ones are dead."""
        self._close_pairs()
        self._plugged.set()

    def close(self) -> None:
        self._listener.close()
        self._close_pairs()

    def _close_pairs(self) -> None:
        with self._lock:
            pairs, self._pairs = self._pairs, []
        for pair in pairs:
            for end in pair:
                with suppress(OSError):
                    end.shutdown(socket.SHUT_RDWR)
                end.close()

    def _accept(self) -> None:
        while True:
            try:
                near, _ = self._listener.accept()
            except OSError:
                return
            if not self._plugged.is_set():
                near.close()
                continue
            try:
                far = socket.create_connection(self.target, timeout=10)
            except OSError:
                near.close()
                continue
            far.settimeout(None)
            for end in (near, far):
                end.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            with self._lock:
                self._pairs.append((near, far))
            for source, sink in ((near, far), (far, near)):
                threading.Thread(target=self._relay, args=(source, sink), daemon=True).start()

    def _relay(self, source: socket.socket, sink: socket.socket) -> None:
        with suppress(OSError):
            while data := source.recv(65536):
                if self._plugged.is_set():
                    sink.sendall(data)
        if self._plugged.is_set():
            for end in (source, sink):
                with suppress(OSError):
                    end.shutdown(socket.SHUT_RDWR)
