"""One shared native-record scan for all connected board views."""
from __future__ import annotations

import asyncio
import json


class BoardUpdates:
    def __init__(self, read, *, interval=2, event="board", projections=None, read_fast=None):
        self.read = read
        self.read_fast = read_fast
        self.interval = interval
        self.event = event
        self.listeners = {}
        self.worker = None
        self.latest = None
        self.projections = projections or {}
        self.encoded = {}
        self.sent = {}
        self.changed = asyncio.Event()

    def notify(self):
        # Called by the run observer on the same event loop after persistence.
        if self.listeners and self.read_fast:
            self.changed.set()

    def encode(self, projection):
        if projection not in self.encoded:
            snapshot = projection(self.latest) if callable(projection) else self.projections[projection](self.latest) if projection else self.latest
            self.encoded[projection] = "event: " + self.event + "\ndata: " + json.dumps(snapshot, ensure_ascii=False) + "\n\n"
        return self.encoded[projection]

    def publish(self, event=None):
        for queue, projection in tuple(self.listeners.items()):
            message = event if event is not None else self.encode(projection)
            if event is None and callable(projection):
                if self.sent.get(queue) == message:
                    message = ": keepalive\n\n"
                else:
                    self.sent[queue] = message
            if queue.full():
                # A slow consumer still needs the latest state (or error).
                # Heartbeats carry no state and must not displace it.
                if message.startswith(":"):
                    continue
                queue.get_nowait()
            queue.put_nowait(message)

    async def poll(self):
        previous = None
        deadline = 0
        try:
            while self.listeners:
                loop = asyncio.get_running_loop()
                full = self.latest is None or loop.time() >= deadline
                self.changed.clear()
                if full:
                    snapshot = await asyncio.to_thread(self.read)
                    deadline = loop.time() + self.interval
                else:
                    snapshot = await asyncio.to_thread(self.read_fast, self.latest)
                # Fetch time alone is not a business change. Do not rerender 350
                # cards or transmit the complete catalog for every heartbeat.
                value = {key: item for key, item in snapshot.items() if key != "fetchedAt"}
                if value != previous:
                    previous = value
                    self.latest = snapshot
                    self.encoded = {}
                    self.publish()
                else:
                    self.publish(": keepalive\n\n")
                if not self.changed.is_set():
                    try:
                        await asyncio.wait_for(self.changed.wait(), max(0, deadline - loop.time()))
                    except TimeoutError:
                        pass
        except asyncio.CancelledError:
            raise
        except Exception:
            self.publish('event: unavailable\ndata: {"detail":"状态更新暂不可用，请刷新核验"}\n\n')

    async def events(self, *, projection=None):
        queue = asyncio.Queue(maxsize=1)
        self.listeners[queue] = projection
        if self.latest is not None:
            initial = self.encode(projection)
            if callable(projection): self.sent[queue] = initial
            queue.put_nowait(initial)
        if self.worker is None or self.worker.done():
            self.worker = asyncio.create_task(self.poll())
        try:
            while True:
                event = await queue.get()
                yield event
                if event.startswith("event: unavailable"):
                    return
        finally:
            self.listeners.pop(queue, None)
            self.sent.pop(queue, None)
            if callable(projection): self.encoded.pop(projection, None)
            if not self.listeners:
                worker, self.worker = self.worker, None
                self.latest = None
                self.encoded = {}
                self.changed.clear()
                if worker:
                    worker.cancel()
                    try:
                        await worker
                    except asyncio.CancelledError:
                        pass
