"""Stand-ins for Redis, the HTTP client, the database pool and the worker of a process start."""


from typing import ClassVar


class Env:
    made: ClassVar[dict] = {}


class FakeRedis:
    def __init__(self, url):
        self.url = url
        self.closed = False

    @classmethod
    def from_url(cls, url, decode_responses=False, **kwargs):
        assert decode_responses is True
        made = cls(url)
        made.kwargs = kwargs
        Env.made["redis"] = made
        return made

    async def aclose(self):
        self.closed = True


class FakeClient:
    def __init__(self, timeout=None):
        self.timeout = timeout
        self.closed = False
        Env.made.setdefault("clients", []).append(self)

    async def aclose(self):
        self.closed = True


class FakePool:
    def __init__(self):
        self.closed = False

    async def close(self):
        self.closed = True


class FakeWorker:
    fail = None

    def __init__(self, queue, db, group, consumer, queues, handlers, concurrency, **kwargs):
        self.__dict__.update(
            queue=queue, db=db, group=group, consumer=consumer, queues=queues,
            handlers=handlers, concurrency=concurrency, kwargs=kwargs, stopped=False)
        Env.made["worker"] = self

    async def run_forever(self):
        if FakeWorker.fail:
            raise FakeWorker.fail

    def stop(self):
        self.stopped = True
