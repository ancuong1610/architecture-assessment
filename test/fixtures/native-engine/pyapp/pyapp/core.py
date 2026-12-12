from .context import Context


class BaseCommand:
    def invoke(self, ctx):
        return ctx.parse_args()


class Command(BaseCommand):
    def run(self):
        ctx = self.make_context()
        return self.invoke(ctx)

    def make_context(self):
        return Context()


class Verbose(Command):
    def invoke(self, ctx):
        return super().invoke(ctx)


def parse():
    x = Context()
    return x.parse_args()


def probe(obj):
    return obj.thing()
