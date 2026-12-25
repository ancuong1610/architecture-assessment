"""Errors raised by the sample library."""


class DemoHubError(Exception):
    """Base error of the sample library."""


class DemoHubTimeoutError(DemoHubError):
    """An operation took too long."""


class DemoHubConnectionError(DemoHubError):
    """The link could not be opened."""


class DemoHubStateError(DemoHubError):
    """The hub is not in a state that allows the call."""


class UnsupportedDeviceError(DemoHubError):
    """The port holds another kind of device."""


class DemoHubTransportError(DemoHubError):
    """The transport failed."""
