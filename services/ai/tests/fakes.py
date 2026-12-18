from __future__ import annotations

from langchain_core.messages import AIMessage


class ScriptedChat:
    def __init__(self, replies: list[dict]):
        self.replies = list(replies)
        self.seen: list = []
        # One flag per model call: True when the call came from a bind_tools copy.
        self.bound_calls: list[bool] = []

    def bind_tools(self, tools, **kwargs):
        return _BoundScriptedChat(self)

    async def ainvoke(self, messages, **kwargs):
        return await self._reply(messages, bound=False)

    async def _reply(self, messages, *, bound: bool):
        self.seen.append(messages)
        self.bound_calls.append(bound)
        reply = self.replies.pop(0) if self.replies else {"content": "done"}
        return AIMessage(
            content=reply.get("content") or "",
            tool_calls=reply.get("tool_calls") or [],
        )


class _BoundScriptedChat:
    def __init__(self, chat: ScriptedChat):
        self._chat = chat

    async def ainvoke(self, messages, **kwargs):
        return await self._chat._reply(messages, bound=True)


def data_json(content: str):
    """The JSON inside an as_data block, as a model reads it."""
    import json
    import re

    match = re.fullmatch(r'<data source="[^"]*">\n(.*)\n</data>', content, re.DOTALL)
    return json.loads(match.group(1) if match else content)
