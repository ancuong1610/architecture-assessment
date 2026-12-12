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
