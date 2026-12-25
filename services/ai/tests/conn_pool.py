"""One connection that answers like a pool, so a test can roll everything back."""


class ConnPool:
    def __init__(self, conn):
        self.conn = conn

    def acquire(self):
        conn = self.conn

        class _Ctx:
            async def __aenter__(self):
                return conn

            async def __aexit__(self, *exc):
                return False

        return _Ctx()

    async def fetch(self, *args):
        return await self.conn.fetch(*args)

    async def fetchrow(self, *args):
        return await self.conn.fetchrow(*args)

    async def fetchval(self, *args):
        return await self.conn.fetchval(*args)

    async def execute(self, *args):
        return await self.conn.execute(*args)
