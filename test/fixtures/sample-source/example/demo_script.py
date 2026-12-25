from src import DemoHub


def main():
    hub = DemoHub(DemoHub.discover()[0])
    hub.connect()
    motor = hub.motor(0)
    motor.set_power(20)
    motor.stop()
    light = hub.light(1)
    light.set_brightness(50)
    light.off()
    print(hub.ports())
    hub.disconnect()
