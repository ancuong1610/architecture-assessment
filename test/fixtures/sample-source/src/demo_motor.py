"""A motor bound to one port."""

from typing import TYPE_CHECKING

from .port_info import PortInfo

if TYPE_CHECKING:
    from .demohub import DemoHub


class DemoMotor:
    """Drive the motor on one port."""

    def __init__(self, hub: "DemoHub", info: PortInfo):
        self._hub = hub
        self._info = info

    def set_power(self, power: int):
        """Set the motor power."""
        self._check_range(power)
        self._hub._set_motor_power(self._info, power)

    def stop(self):
        """Stop the motor."""
        self.set_power(0)

    def _check_range(self, power: int):
        if not -100 <= power <= 100:
            raise ValueError("power out of range")
