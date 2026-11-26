"""Local, bounded push-to-talk sessions for the Deck user."""
from array import array
import asyncio
import os
import shutil
import signal
import tempfile
import wave
from pathlib import Path


def sample_load():
    fields = list(map(int, Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    gpu = next(Path("/sys/class/drm").glob("card*/device/gpu_busy_percent"), None)
    return sum(fields), fields[3] + fields[4], int(gpu.read_text()) if gpu else None


async def choose_backend():
    # Pilot thresholds are provisional. Sample a window before choosing a device.
    for _ in range(4):
        previous = sample_load()
        gpu_samples = []
        for _ in range(3):
            await asyncio.sleep(0.1)
            current = sample_load()
            if current[2] is not None:
                gpu_samples.append(current[2])
        ticks = max(1, current[0] - previous[0])
        cpu = 1 - (current[1] - previous[1]) / ticks
        gpu = sum(gpu_samples) / len(gpu_samples) if gpu_samples else None
        if gpu is None:
            return "cpu"
        if gpu < 85:
            return "vulkan"
        if cpu < 0.80:
            return "cpu"
    raise RuntimeError("CPU and GPU are busy. Try dictating again shortly.")


async def stop(process):
    if process.returncode is None:
        try:
            process.kill()
        except ProcessLookupError:
            pass
    await process.wait()


class Dictation:
    def __init__(self):
        self.lock = asyncio.Lock()
        self.session = None
        self.capture = None
        self.finishing = False
        self.pending = None
        self.timer = None

    @staticmethod
    def prerequisites():
        root = Path.home() / "codex-stt-pilot"
        engine = root / "build/bin/whisper-cli"
        model = root / "tiny.bin"
        if os.geteuid() == 0:
            return "Dictation requires the unprivileged Deck user."
        if not engine.is_file() or not os.access(engine, os.X_OK):
            return "Install an executable whisper-cli at ~/codex-stt-pilot/build/bin/whisper-cli."
        if not model.is_file() or not os.access(model, os.R_OK):
            return "Install the readable English tiny model at ~/codex-stt-pilot/tiny.bin."
        if not shutil.which("parec"):
            return "Microphone capture requires parec on the plugin process PATH."
        return ""

    async def start(self, session):
        async with self.lock:
            if self.session:
                raise RuntimeError("Another dictation is active.")
            error = self.prerequisites()
            if error:
                raise RuntimeError(error)
            self.root = Path.home() / "codex-stt-pilot"
            self.finishing = False
            self.capture = await asyncio.create_subprocess_exec(
                "parec", "--raw", "--format=s16le", "--rate=16000", "--channels=1", "--latency-msec=25",
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
            self.session = session
            self.pending = asyncio.create_task(self.capture.communicate())
            self.timer = asyncio.get_running_loop().call_later(
                20, lambda: asyncio.create_task(self.cancel(session)))

    async def cancel(self, session=None):
        async with self.lock:
            if self.session is None or (session is not None and session != self.session):
                return
            self.timer.cancel()
            self.pending.cancel()
            await stop(self.capture)
            await asyncio.gather(self.pending, return_exceptions=True)
            self.pending = self.capture = self.timer = self.session = None

    async def finish(self, session):
        async with self.lock:
            if session != self.session or self.session is None or self.finishing:
                raise RuntimeError("Recording expired or microphone disconnected.")
            self.timer.cancel()
            self.finishing = True
            if self.capture.returncode is None:
                try:
                    self.capture.send_signal(signal.SIGTERM)
                except ProcessLookupError:
                    pass
            read = self.pending
            self.pending = asyncio.create_task(self.transcribe(read))
            task = self.pending
        try:
            return await task
        except asyncio.CancelledError:
            return {"text": "", "backend": ""}
        finally:
            await self.cancel(session)

    async def transcribe(self, read):
        raw, _ = await asyncio.wait_for(read, 2)
        if len(raw) < 6400 or len(raw) > 20 * 32000:
            raise RuntimeError("Record between 0.2 and 20 seconds.")
        if max(map(abs, array("h", raw))) < 64:
            return {"text": "", "backend": ""}
        with tempfile.TemporaryDirectory() as folder:
            clip = Path(folder) / "clip.wav"
            with wave.open(str(clip), "wb") as audio:
                audio.setparams((1, 2, 16000, 0, "NONE", ""))
                audio.writeframes(raw)
            primary = await choose_backend()
            for backend in (primary, "cpu" if primary == "vulkan" else "vulkan"):
                command = [str(self.root / "build/bin/whisper-cli"), "-m", str(self.root / "tiny.bin"),
                           "-f", str(clip), "-l", "en", "-t", "4", "-nt", "-sns", "-nf"]
                if backend == "cpu":
                    command.append("-ng")
                worker = await asyncio.create_subprocess_exec(
                    *command, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
                try:
                    stdout, stderr = await asyncio.wait_for(worker.communicate(), 20)
                except asyncio.TimeoutError:
                    continue
                finally:
                    await stop(worker)
                if worker.returncode == 0:
                    actual = "Vulkan" if b"using Vulkan" in stderr else "CPU"
                    return {"text": stdout.decode(errors="replace").strip(), "backend": actual}
            raise RuntimeError("Both transcription attempts failed.")
