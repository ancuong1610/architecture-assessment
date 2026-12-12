from .core import Command
from .decorators import command


@command()
def main():
    Command().run()
