"""The fake Redis of the queue tests. An XACK for a group that was never given the message does
nothing in Redis, and fakeredis copies that, so a worker acking on the wrong group went unseen."""

from __future__ import annotations

from fakeredis.aioredis import FakeRedis


class GroupCheckedRedis(FakeRedis):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._given: dict[tuple[str, str], set[str]] = {}

    def _note(self, stream, group, entries):
        for msg_id, _fields in entries:
            self._given.setdefault((str(stream), str(msg_id)), set()).add(group)

    async def xreadgroup(self, groupname, consumername, streams, *args, **kwargs):
        found = await super().xreadgroup(groupname, consumername, streams, *args, **kwargs)
        for stream, entries in found or []:
            self._note(stream, groupname, entries)
        return found

    async def xautoclaim(self, name, groupname, *args, **kwargs):
        claimed = await super().xautoclaim(name, groupname, *args, **kwargs)
        self._note(name, groupname, claimed[1])
        return claimed

    async def xack(self, name, groupname, *ids):
        for msg_id in ids:
            given = self._given.get((str(name), str(msg_id)))
            assert given is None or groupname in given, (
                f"ack on {name} for group {groupname}, the message was read by {sorted(given)}")
        return await super().xack(name, groupname, *ids)
