from src.demohub import DemoHub
from src.demo_transport import DemoTransport


def test_diagnostics(info):
    assert DemoHub(info).diagnostics().frames == ()


async def test_transport():
    transport = DemoTransport()
    await transport.scan(1)
    await transport.connect("a")
    await transport.get_services()
    await transport.start_notifications(None)
    await transport.write(b"x")
    await transport.stop_notifications()
    await transport.disconnect()
