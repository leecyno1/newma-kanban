"""One bounded, unclaimed Codex connection for the selected local workspace."""
from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass
from pathlib import Path


@dataclass
class WarmEntry:
    key: tuple[str, Path]
    signature: tuple
    task: asyncio.Task
    expiry: asyncio.Task | None = None


@dataclass
class WarmConnection:
    connection: object
    skills_signature: object


class CodexPrewarm:
    def __init__(self, factory, *, ttl=90):
        self.factory, self.ttl = factory, ttl
        self.entry = None
        self.lock = asyncio.Lock()

    @staticmethod
    def _stamp(path):
        try:
            stat = path.stat()
            return stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_size
        except FileNotFoundError:
            return None

    @staticmethod
    def _codex_root(workspace):
        root = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex')
        return root if root.is_absolute() else workspace / root

    def _signature(self, binary, workspace):
        paths = [Path(binary), self._codex_root(workspace) / 'config.toml']
        paths.extend(parent / '.codex' / 'config.toml' for parent in (workspace, *workspace.parents))
        return tuple(self._stamp(path) for path in paths)

    def _skills_signature(self, workspace):
        return self._stamp(self._codex_root(workspace) / 'skills')

    async def _start(self, binary, workspace):
        connection = self.factory(binary, workspace)
        try:
            await connection.start()
            await connection.request('skills/list', {'cwds': [str(workspace)]})
            # Codex may create its built-in skills directory during startup.
            # Capture the directory after discovery, without masking config drift.
            return WarmConnection(connection, self._skills_signature(workspace))
        except BaseException:
            await connection.close()
            raise

    async def _discard(self, entry):
        if entry.expiry and entry.expiry is not asyncio.current_task():
            entry.expiry.cancel()
        if not entry.task.done():
            entry.task.cancel()
        result = await asyncio.gather(entry.task, return_exceptions=True)
        if not isinstance(result[0], BaseException):
            await result[0].connection.close()

    async def _expire(self, entry):
        await asyncio.sleep(self.ttl)
        async with self.lock:
            if self.entry is entry:
                self.entry = None
                await self._discard(entry)

    async def warm(self, binary, workspace):
        key = (binary, Path(workspace).resolve())
        signature = self._signature(*key)
        async with self.lock:
            if (self.entry and self.entry.key == key and self.entry.signature == signature
                    and not self.entry.task.cancelled() and not (self.entry.task.done() and self.entry.task.exception())):
                if not self.entry.task.done() or self.entry.task.result().skills_signature == self._skills_signature(key[1]):
                    self.entry.expiry.cancel()
                    self.entry.expiry = asyncio.create_task(self._expire(self.entry))
                    return
            if self.entry:
                previous, self.entry = self.entry, None
                await self._discard(previous)
            task = asyncio.create_task(self._start(*key))
            # Observe background failures; a later take falls back to a fresh connection.
            task.add_done_callback(lambda done: None if done.cancelled() else done.exception())
            entry = WarmEntry(key, signature, task)
            self.entry = entry
            entry.expiry = asyncio.create_task(self._expire(entry))

    async def take(self, binary, workspace):
        key = (binary, Path(workspace).resolve())
        async with self.lock:
            if not self.entry or self.entry.key != key:
                return None
            entry, self.entry = self.entry, None
            entry.expiry.cancel()
        connection = None
        try:
            ready = await entry.task
            connection = ready.connection
            process = getattr(connection, 'process', None)
            if (entry.signature != self._signature(*key) or ready.skills_signature != self._skills_signature(key[1])
                    or (process is not None and process.returncode is not None)):
                await connection.close()
                return None
            return connection
        except asyncio.CancelledError:
            entry.task.cancel()
            result = await asyncio.gather(entry.task, return_exceptions=True)
            owned = connection or (result[0].connection if not isinstance(result[0], BaseException) else None)
            if owned:
                await asyncio.shield(owned.close())
            raise
        except Exception:
            if connection:
                await connection.close()
            return None

    async def close(self):
        async with self.lock:
            if self.entry:
                entry, self.entry = self.entry, None
                await self._discard(entry)
