"""Facade of the sample library."""

import asyncio
import logging

from bleak import BleakScanner

from .demo_motor import DemoMotor
from .demo_transport import ConnectionWorker, ConnectionWriteError, DemoTransport
from .diagnostics import DiagnosticBuffer
from .errors import (
    DemoHubConnectionError,
    DemoHubStateError,
    DemoHubTimeoutError,
    DemoHubTransportError,
    UnsupportedDeviceError,
)
from .hub_info import HubInfo, HubState
from .light import Light
from .port_info import DeviceKind, PortTable
from .transport import FoundDevice

_LOG = logging.getLogger(__name__)


class DemoHub:
    """Find a hub, connect to it and drive its devices."""

    def __init__(self, info: HubInfo, timeout: float = 5.0):
        self._info = info
        self._timeout = _validate_timeout(timeout)
        self._state = HubState.IDLE
        self._worker = None
        self._ports = PortTable()
        self._diagnostics = DiagnosticBuffer()

    @classmethod
    def discover(cls, timeout: float = 5.0):
        """List hubs that are advertising."""
        timeout = _validate_timeout(timeout)
        worker = ConnectionWorker()
        try:
            devices = worker.scan(timeout)
        except asyncio.TimeoutError as error:
            raise DemoHubTimeoutError("scan timed out") from error
        except ConnectionWriteError as error:
            raise DemoHubTransportError("scan failed") from error
        return [cls._to_info(device) for device in devices if cls._matches(device)]

    @staticmethod
    def _matches(device: FoundDevice):
        return device.name.startswith("Demo")

    @staticmethod
    def _to_info(device: FoundDevice):
        return HubInfo(device.address, device.name)

    def connect(self):
        """Open the link and start listening."""
        self._require_state(HubState.IDLE)
        worker = ConnectionWorker()
        try:
            worker.connect(self._info.address, self._on_frame)
        except asyncio.TimeoutError as error:
            self._finish_failed_connect()
            raise DemoHubTimeoutError("connect timed out") from error
        except ConnectionWriteError as error:
            self._finish_failed_connect()
            raise DemoHubConnectionError("connect failed") from error
        self._worker = worker
        self._set_state(HubState.CONNECTED)

    def disconnect(self):
        """Close the link."""
        if self._worker is None:
            return
        try:
            self._worker.close()
        except ConnectionWriteError as error:
            raise DemoHubTransportError("disconnect failed") from error
        finally:
            self._reset()

    def ports(self):
        """Return the occupied ports."""
        self._require_state(HubState.CONNECTED)
        return self._ports.snapshot()

    def diagnostics(self):
        """Return a copy of the frame log."""
        return self._diagnostics.snapshot()

    def motor(self, port_id: int):
        """Return the motor on a port."""
        info = self._require_device(port_id, DeviceKind.MOTOR)
        return DemoMotor(self, info)

    def light(self, port_id: int):
        """Return the light on a port."""
        info = self._require_device(port_id, DeviceKind.LIGHT)
        return Light(self, info)

    def __enter__(self):
        self.connect()
        return self

    def __exit__(self, *_):
        self.disconnect()

    def _set_motor_power(self, info, power: int):
        self._require_state(HubState.CONNECTED)
        raw = self._encode(info.port_id, power)
        self._write_output(raw)

    def _set_light_level(self, info, level: int):
        self._require_state(HubState.CONNECTED)
        raw = self._encode(info.port_id, level)
        self._write_output(raw)

    def _write_output(self, raw: bytes):
        if self._worker is None:
            raise DemoHubStateError("not connected")
        try:
            self._worker.write(raw)
        except asyncio.TimeoutError as error:
            raise DemoHubTimeoutError("write timed out") from error
        except ConnectionWriteError as error:
            raise DemoHubTransportError("write failed") from error
        self._diagnostics.record_sent(raw)

    def _encode(self, port_id: int, value: int):
        return bytes((port_id, value % 256))

    def _on_frame(self, _sender, raw: bytes):
        change = self._diagnostics.record_received(raw)
        if change is not None:
            self._ports.apply(change)

    def _require_device(self, port_id: int, kind: DeviceKind):
        self._require_state(HubState.CONNECTED)
        info = self._ports.get(port_id)
        if info is None:
            raise DemoHubStateError("port is empty")
        if info.kind is not kind:
            raise UnsupportedDeviceError("wrong device")
        return info

    def _require_state(self, state: HubState):
        if self._state is not state:
            raise DemoHubStateError("wrong state")

    def _set_state(self, state: HubState):
        _LOG.debug("state %s", state)
        self._state = state

    def _finish_failed_connect(self):
        self._reset()

    def _reset(self):
        self._worker = None
        self._ports.clear()
        self._set_state(HubState.IDLE)


def _validate_timeout(value: float):
    if value <= 0:
        raise ValueError("timeout must be positive")
    return float(value)
