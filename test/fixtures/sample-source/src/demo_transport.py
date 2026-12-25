"""Transport backed by the bleak package."""

import asyncio

from bleak import BleakClient, BleakScanner

from .transport import FoundDevice


class ConnectionWriteError(Exception):
    """A write did not complete."""


class DemoTransport:
    """Small asynchronous client."""

    def __init__(self):
        self._client = None

    async def scan(self, timeout: float):
        """List nearby devices."""
        found = await BleakScanner.discover(timeout=timeout)
        return [FoundDevice(item.address, item.name or "") for item in found]

    async def connect(self, address: str):
        """Open a link to one device."""
        self._client = BleakClient(address)
        await self._client.connect()

    async def get_services(self):
        """Return the services of the linked device."""
        return list(self._require_client().services)

    async def start_notifications(self, handler):
        """Deliver incoming frames to a handler."""
        await self._require_client().start_notify("demo", handler)

    async def stop_notifications(self):
        """Stop delivering incoming frames."""
        await self._require_client().stop_notify("demo")

    async def write(self, data: bytes):
        """Send one frame."""
        await self._require_client().write_gatt_char("demo", data)

    async def disconnect(self):
        """Close the link."""
        await self._require_client().disconnect()

    def _require_client(self):
        if self._client is None:
            raise ConnectionWriteError("not connected")
        return self._client


class ConnectionWorker:
    """Run transport calls on one event loop."""

    def __init__(self):
        self._transport = DemoTransport()
        self._loop = asyncio.new_event_loop()

    def scan(self, timeout: float):
        """Scan and wait."""
        return self._run(self._transport.scan(timeout))

    def connect(self, address: str, handler):
        """Connect and subscribe."""
        self._run(self._transport.connect(address))
        self._run(self._transport.start_notifications(handler))

    def write(self, data: bytes):
        """Write and wait."""
        self._run(self._transport.write(data))

    def close(self):
        """Unsubscribe and disconnect."""
        self._run(self._transport.stop_notifications())
        self._run(self._transport.disconnect())

    def _run(self, operation):
        return self._loop.run_until_complete(operation)
