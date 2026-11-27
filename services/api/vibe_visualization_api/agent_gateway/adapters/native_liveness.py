"""Bound native turns by inactivity, excluding user decisions and planned waits."""
import asyncio


class NativeLiveness:
    def __init__(self, seconds, agent):
        self.seconds, self.agent = seconds, agent
        self.paused = False
        self.retrying = False
        self.seen = {}
        self.planned_until = {}

    async def __aenter__(self):
        self.timer = asyncio.timeout(self.seconds)
        await self.timer.__aenter__()
        return self

    async def __aexit__(self, kind, error, traceback):
        try:
            return await self.timer.__aexit__(kind, error, traceback)
        except TimeoutError:
            if not self.timer.expired():
                raise
            reason = "，期间模型服务曾重试" if self.retrying else ""
            raise TimeoutError(
                f"{self.agent} 连续 {self.seconds:g} 秒没有新的输出或执行进展{reason}；"
                "原生计划等待与等待你确认的时间不计入。结果待核验，不会自动重发。"
            ) from None

    def _reschedule(self):
        now = asyncio.get_running_loop().time()
        deadline = max([now, *self.planned_until.values()]) + self.seconds
        self.timer.reschedule(None if self.paused else deadline)

    def planned_wait(self, key, milliseconds):
        # Honor at most twelve hours of an explicit native wait. Duplicate start
        # snapshots do not renew its deadline or make a lost completion indefinite.
        if key in self.planned_until or type(milliseconds) is not int or not 0 <= milliseconds <= 43_200_000:
            return
        self.planned_until[key] = asyncio.get_running_loop().time() + milliseconds / 1000
        self._reschedule()

    def finish_wait(self, key):
        if key in self.planned_until:
            del self.planned_until[key]
            self._reschedule()

    def waiting(self, pending):
        pending = bool(pending)
        if pending != self.paused:
            self.paused = pending
            self._reschedule()

    def progress(self, key=None, value=None):
        # Repeated snapshots/status notifications must not keep a stuck turn alive.
        if key is not None:
            if key in self.seen and self.seen[key] == value:
                return
            self.seen[key] = value
        self.retrying = False
        if not self.paused:
            self._reschedule()
