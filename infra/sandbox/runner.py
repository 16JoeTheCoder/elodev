"""Elodev verification sandbox (Docker on a VM, behind a Cloudflare Tunnel).

POST /verify-batch  (X-Sandbox-Secret) -> {"results": [BatchVerifyResult, ...]}
GET  /healthz       -> {"ok": true}

Each item runs pytest in a fresh temp dir as an isolated child process with a
scrubbed environment, rlimits and a wall-clock budget. The runner itself is root so
that every slot gets its own uid: after each item all processes of that uid are
killed, so nothing a submission starts can outlive it or reach another item.

What the verdict is worth: pytest and the submission share one CPython process, so code that goes
looking (ctypes, gc, frames, /proc/self/fd) can still fake its own pass. The read-only item directory,
the nonce and the private pipe stop accidents and simple tricks such as rewriting the tests, planting a
report or exiting early; `astFlags` names suspicious constructs for a human. None of it protects a
submission from lying about itself. The isolation above protects everybody else.
"""

from __future__ import annotations

import hmac
import ipaddress
import json
import math
import os
import queue
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    import resource  # POSIX only
except ImportError:  # pragma: no cover - Windows dev
    resource = None  # type: ignore[assignment]

INSECURE_DEV = os.environ.get("ELODEV_SANDBOX_ALLOW_INSECURE_DEV") == "1"
if resource is None and not INSECURE_DEV:
    sys.stderr.write("runner.py: rlimits unavailable on this platform; set ELODEV_SANDBOX_ALLOW_INSECURE_DEV=1 for local smoke tests\n")
    sys.exit(2)
ISOLATE = sys.platform.startswith("linux") and os.geteuid() == 0
if not ISOLATE and not INSECURE_DEV:
    sys.stderr.write("runner.py: must run as root on Linux so submissions can be given their own uids\n")
    sys.exit(2)

# Read the shared secret once, then scrub it from this process' environment.
_SECRET = os.environ.pop("SANDBOX_SHARED_SECRET", "").encode("utf-8")
if not _SECRET:
    sys.stderr.write("runner.py: SANDBOX_SHARED_SECRET is required\n")
    sys.exit(2)

PORT = int(os.environ.get("PORT", "8080"))
MAX_BODY = 4 * 1024 * 1024  # 10 items of 60 KB each, JSON-escaped, with room to spare
MAX_ITEMS = 10
MAX_FIELD = 100 * 1024
def _parse_dev_wall_timeout() -> float:
    raw = os.environ.get("ELODEV_SANDBOX_DEV_WALL_TIMEOUT_S", "5").strip()
    try:
        value = float(raw)
    except ValueError as exc:
        raise ValueError(f"ELODEV_SANDBOX_DEV_WALL_TIMEOUT_S must be a positive finite number, got {raw!r}") from exc
    if not math.isfinite(value) or value <= 0:
        raise ValueError(f"ELODEV_SANDBOX_DEV_WALL_TIMEOUT_S must be a positive finite number, got {raw!r}")
    return value


# The desktop gives 2.5 s to an already warm worker; here the budget also covers Python + pytest start-up.
WALL_TIMEOUT_S = _parse_dev_wall_timeout() if INSECURE_DEV else 5.0
OUTPUT_MAX = 4096
OUTPUT_KILL = 1024 * 1024  # a run that prints more than this is stopped
VERDICT_MAX = 4096  # less than a pipe holds, so writing it never blocks
# Per submission: RLIMIT_AS holds each process to it, and _wait() stops a run whose processes exceed it together.
MEMORY_MAX = 256 * 1024 * 1024
# Submissions running at once, across all requests. Two of them plus their /slots fit in the container's 1280 MB.
SLOTS = 2
FIRST_UID = 10001
POOL = ThreadPoolExecutor(max_workers=SLOTS)
MAX_CONNECTIONS = 32
# Extra connections that may only ask for /healthz, so a full house does not look like a dead service.
HEALTH_CONNECTIONS = 4
FREE_UIDS: queue.SimpleQueue[int] = queue.SimpleQueue()
for _i in range(SLOTS):
    FREE_UIDS.put(FIRST_UID + _i)

# Root-owned, so a submission cannot change the pytest configuration.
WORK = tempfile.mkdtemp(prefix="elodev-sandbox-")
os.chmod(WORK, 0o711)
PYTEST_INI = os.path.join(WORK, "pytest.ini")
with open(PYTEST_INI, "w", encoding="utf-8") as _f:
    _f.write("[pytest]\n")
os.chmod(PYTEST_INI, 0o444)

# Runs pytest inside the child. Everything before pytest.main() happens before any submitted code is imported.
BOOT = os.path.join(WORK, "boot.py")
BOOT_SOURCE = r'''
import ast, json, os, sys

handle, solution, args = int(sys.argv[1]), sys.argv[2], sys.argv[3:]
if os.name == "nt":
    import msvcrt
    fd = msvcrt.open_osfhandle(handle, os.O_WRONLY)
else:
    fd = handle
os.set_inheritable(fd, False)
nonce = sys.stdin.readline().strip()

SUSPICIOUS_MODULES = {"ctypes", "_ctypes", "gc"}
SUSPICIOUS_ATTRS = {("sys", "_getframe"), ("os", "_exit")}


def ast_flags(source):
    """Suspicious constructs by name. Purely informational: aliasing or getattr() evades it."""
    found = set()
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError, RecursionError, MemoryError):
        return ["unparseable"]
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            found.update(a.name.split(".")[0] for a in node.names if a.name.split(".")[0] in SUSPICIOUS_MODULES)
        elif isinstance(node, ast.ImportFrom):
            root = (node.module or "").split(".")[0]
            if root in SUSPICIOUS_MODULES:
                found.add(root)
            found.update(f"{root}.{a.name}" for a in node.names if (root, a.name) in SUSPICIOUS_ATTRS)
        elif isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and (node.value.id, node.attr) in SUSPICIOUS_ATTRS:
            found.add(f"{node.value.id}.{node.attr}")
        elif isinstance(node, ast.Constant) and isinstance(node.value, (str, bytes)):
            text = node.value if isinstance(node.value, str) else node.value.decode("latin-1")
            if "/proc/" in text and "/fd" in text:
                found.add("/proc/self/fd")
    return sorted(found)


def send(message):
    os.write(fd, json.dumps(message).encode() + b"\n")


with open(solution, encoding="utf-8") as f:
    send({"nonce": nonce, "astFlags": ast_flags(f.read())})

import pytest


class Verdict:
    def __init__(self):
        self.ran, self.not_passed = set(), set()

    def pytest_collectreport(self, report):
        if report.failed:
            self.ran.add(report.nodeid)
            self.not_passed.add(report.nodeid)

    def pytest_runtest_logreport(self, report):
        self.ran.add(report.nodeid)
        if not report.passed:  # failed, errored in a fixture, or skipped
            self.not_passed.add(report.nodeid)


verdict = Verdict()
code = int(pytest.main(args, plugins=[verdict]))
sys.stdout.flush()
send({"nonce": nonce, "total": len(verdict.ran), "passed": len(verdict.ran - verdict.not_passed), "exit": code})
sys.exit(code)
'''
with open(BOOT, "w", encoding="utf-8", newline="\n") as _f:
    _f.write(BOOT_SOURCE)
os.chmod(BOOT, 0o444)
if ISOLATE:
    # The last place two submissions could both write to. The cost: multiprocessing locks and pools do not work.
    os.chmod("/dev/shm", 0o755)

_LIBC = None
if sys.platform.startswith("linux"):
    import ctypes

    _LIBC = ctypes.CDLL(None, use_errno=True)
    _LIBC.prctl.argtypes = [ctypes.c_int] + [ctypes.c_ulong] * 4
PR_SET_DUMPABLE = 4
PR_SET_NO_NEW_PRIVS = 38


def _harden_self() -> None:
    """Mark this process non-dumpable so children cannot read /proc/<pid>/environ or mem."""
    if _LIBC is not None:
        _LIBC.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)


def _limits() -> None:  # runs in the child between fork and exec, after the uid switch
    assert resource is not None
    if _LIBC is not None and _LIBC.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        raise OSError("no_new_privs")
    os.nice(19)  # the runner must get the CPU first, to notice and stop a run that fills the container
    resource.setrlimit(resource.RLIMIT_CPU, (7, 7))  # above the wall budget, so a busy loop reports as a timeout
    resource.setrlimit(resource.RLIMIT_AS, (MEMORY_MAX, MEMORY_MAX))
    resource.setrlimit(resource.RLIMIT_FSIZE, (1024 * 1024, 1024 * 1024))
    # Both slots together plus MAX_CONNECTIONS and HEALTH_CONNECTIONS must stay below the container's pids_limit, or the runner starves.
    resource.setrlimit(resource.RLIMIT_NPROC, (32, 32))
    resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))


def _child_env(tmp: str) -> dict[str, str]:
    if os.name == "nt":
        # Windows dev only: CPython cannot initialise without SYSTEMROOT.
        return {"SYSTEMROOT": os.environ.get("SYSTEMROOT", r"C:\Windows")}
    return {"TMPDIR": tmp}  # tempfile and tmp_path stay inside the item's own directory


def _truncate(text: str) -> str:
    data = text.encode("utf-8", "replace")
    if len(data) <= OUTPUT_MAX:
        return text
    return data[: OUTPUT_MAX - 20].decode("utf-8", "ignore") + "\n...[truncated]"


def _parse_verdict(data: bytes, nonce: str) -> tuple[list[str], dict | None]:
    """Splits the pipe into the start-up line and the verdict (None when the run ended without one).

    The submission can find the descriptor and write to it, so anything but these two exact lines is refused.
    """
    lines = data.split(b"\n")
    if len(data) > VERDICT_MAX or len(lines) not in (2, 3) or lines[-1] != b"":
        raise ValueError("malformed")
    hello = json.loads(lines[0])
    if not isinstance(hello, dict) or hello.get("nonce") != nonce or not isinstance(hello.get("astFlags"), list):
        raise ValueError("start-up line")
    flags = [str(f)[:32] for f in hello["astFlags"][:16]]
    if len(lines) == 2:
        return flags, None
    verdict = json.loads(lines[1])
    if not isinstance(verdict, dict) or verdict.get("nonce") != nonce:
        raise ValueError("verdict")
    counts = [verdict.get(k) for k in ("total", "passed", "exit")]
    if not all(type(n) is int and 0 <= n < 1_000_000 for n in counts):
        raise ValueError("counts")
    return flags, verdict


def _read_verdict(fd: int) -> bytes:
    """Everything the run wrote, up to just past the limit. Its processes are dead, so this cannot wait for more."""
    data = b""
    while len(data) <= VERDICT_MAX:
        try:
            chunk = os.read(fd, VERDICT_MAX + 1)
        except BlockingIOError:
            break  # dev mode only: a forked child may still hold the other end
        if not chunk:
            break
        data += chunk
    return data


def _kill(proc: subprocess.Popen[bytes]) -> None:
    try:
        if resource is not None and hasattr(os, "killpg"):
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            proc.kill()
    except (ProcessLookupError, PermissionError, OSError):
        pass


def _reap(proc: subprocess.Popen[bytes], timeout: float = 5.0) -> bool:
    """Waits for a killed child, bounded so a wedged process cannot pin a slot forever."""
    try:
        proc.wait(timeout=timeout)
        return True
    except subprocess.TimeoutExpired:
        _kill(proc)
        try:
            proc.wait(timeout=2.0)
            return True
        except subprocess.TimeoutExpired:
            sys.stderr.write("runner.py: a submission process did not exit\n")
            sys.stderr.flush()
            return False


def _slot_processes(uid: int) -> Iterator[str]:
    """/proc/<pid>/status of every live process of a slot."""
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/status", encoding="utf-8", errors="replace") as f:
                status = f.read()
        except OSError:
            continue  # it exited meanwhile
        if f"\nUid:\t{uid}\t" in status and "\nState:\tZ" not in status and "\nState:\tX" not in status:
            yield status


def _uid_alive(uid: int) -> bool:
    return any(True for _ in _slot_processes(uid))


def _slot_memory(uid: int) -> int:
    """Bytes of anonymous memory held by a slot's processes together."""
    return sum(int(line.split()[1]) * 1024 for s in _slot_processes(uid) for line in s.splitlines() if line.startswith("RssAnon:"))


def _kill_uid(uid: int) -> None:
    """Kills every process of a slot. kill(-1) is atomic, so a fork bomb cannot outrun it.

    The killer takes only the slot's effective uid. Its real and saved uids are reserved for this
    slot's killer, so it may signal the submission but the submission may not signal it.
    """
    k = uid + 10_000
    script = f"import os; os.setgroups([]); os.setresgid({k}, {k}, {k}); os.setresuid({k}, {uid}, {k}); os.kill(-1, 9)"
    cmd = [sys.executable, "-I", "-S", "-c", script]
    for _ in range(5):
        try:
            subprocess.run(
                cmd, env={}, cwd="/", timeout=5,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except (OSError, subprocess.SubprocessError):
            pass
        if not _uid_alive(uid):
            return
        time.sleep(0.1)
    # Never reuse a slot that cannot be cleaned: let the container restart instead.
    sys.stderr.write("runner.py: a submission could not be killed, restarting\n")
    sys.stderr.flush()
    os._exit(1)


def _delete(path: str) -> None:
    """rm walks trees of any depth; shutil.rmtree needs one file descriptor per level and gives up quietly."""
    try:
        subprocess.run(
            ["/bin/rm", "-rf", "--", path], env={}, cwd="/", timeout=20,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    except (OSError, subprocess.SubprocessError):
        pass


def _clean_slot(item_dir: str) -> None:
    """Deletes the item, including the only directory a submission could write to. Runs once its processes are dead."""
    _delete(item_dir)
    if os.path.lexists(item_dir):
        # A full slot would fail every later submission. A restarted container gets empty filesystems.
        sys.stderr.write("runner.py: a submission's files could not be deleted, restarting\n")
        sys.stderr.flush()
        os._exit(1)


class _Output(threading.Thread):
    """Drains a pipe, keeping only its first bytes, and flags runs that print without end.

    It never kills: root has no CAP_KILL in the container, only the slot's killer can end a submission.
    """

    def __init__(self, proc: subprocess.Popen[bytes]) -> None:
        super().__init__(daemon=True)
        self.proc, self.kept, self.total, self.overflow = proc, bytearray(), 0, threading.Event()
        self.start()

    def run(self) -> None:
        assert self.proc.stdout is not None
        with self.proc.stdout as pipe:
            while chunk := pipe.read1(65536):  # type: ignore[attr-defined]
                self.total += len(chunk)
                self.kept += chunk[: max(0, OUTPUT_MAX + 1 - len(self.kept))]
                if self.total > OUTPUT_KILL:
                    self.overflow.set()


def _kill_first_when_out_of_memory(pid: int) -> None:
    """Children inherit this, so the kernel picks a submission over the runner when the container is full."""
    try:
        with open(f"/proc/{pid}/oom_score_adj", "w", encoding="ascii") as f:
            f.write("1000")
    except OSError:
        pass  # it exited already


def _wait(proc: subprocess.Popen[bytes], overflow: threading.Event, uid: int) -> str | None:
    """Waits for the run to exit. Returns why it must be stopped instead, if it has to be."""
    deadline = time.monotonic() + WALL_TIMEOUT_S
    while True:
        if overflow.is_set():
            return "output_limit"
        if ISOLATE and _slot_memory(uid) > MEMORY_MAX:
            return "memory_limit"
        left = deadline - time.monotonic()
        if left <= 0:
            return "timeout"
        try:
            proc.wait(timeout=min(0.05, left))
            return None
        except subprocess.TimeoutExpired:
            pass


def run_item(item: dict) -> dict:
    uid = FREE_UIDS.get()
    try:
        return _run_item(item, uid)
    finally:
        FREE_UIDS.put(uid)


def _timed_item(item: dict, enqueued: float) -> tuple[dict, int]:
    """Runs one item and logs how long it waited for a thread/slot before running."""
    started = time.monotonic()
    queue_ms = int((started - enqueued) * 1000)
    uid = FREE_UIDS.get()
    slot_ms = int((time.monotonic() - started) * 1000)
    try:
        result = _run_item(item, uid)
    finally:
        FREE_UIDS.put(uid)
    sys.stderr.write(
        f"item queue_ms={queue_ms} slot_ms={slot_ms} duration_ms={result['durationMs']} "
        f"timed_out={int(result['timedOut'])} error={result['error'] or '-'}\n"
    )
    sys.stderr.flush()
    return result, queue_ms


def _run_item(item: dict, uid: int) -> dict:
    item_id = str(item.get("id", ""))[:128]
    code = item.get("code")
    tests = item.get("testsPy")
    base = {"id": item_id, "passed": False, "passedCount": 0, "totalCount": 0, "durationMs": 0, "timedOut": False, "error": None, "output": "", "astFlags": []}
    if not isinstance(code, str) or not isinstance(tests, str) or len(code) > MAX_FIELD or len(tests) > MAX_FIELD:
        base["error"] = "invalid_item"
        return base

    # In the container each slot has its own small filesystem, so filling it hurts nobody else.
    slot = f"/slots/{uid - FIRST_UID}"
    tmp = tempfile.mkdtemp(prefix="item-", dir=slot if ISOLATE else WORK)
    read_fd = write_fd = -1
    proc: subprocess.Popen[bytes] | None = None
    try:
        # src holds the code under test and stays root's; scratch is the one place the submission may write.
        src, scratch = os.path.join(tmp, "src"), os.path.join(tmp, "scratch")
        os.mkdir(src)
        os.mkdir(scratch, 0o700)
        solution, test_file = os.path.join(src, "solution.py"), os.path.join(src, "test_solution.py")
        for path, text in ((solution, code), (test_file, tests)):
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)
            if ISOLATE:
                os.chmod(path, 0o444)
        read_fd, write_fd = os.pipe()
        if os.name == "nt":
            import msvcrt

            handle = msvcrt.get_osfhandle(write_fd)
            os.set_handle_inheritable(handle, True)
        else:
            handle = write_fd
            os.set_blocking(write_fd, False)  # a submission flooding every descriptor must not hang on this one
        os.set_blocking(read_fd, False)  # Python 3.12+ supports non-blocking pipes on Windows too; never hang reading a verdict
        cmd = [
            sys.executable, "-I", "-B", BOOT, str(handle), solution,
            "-q", "-c", PYTEST_INI, "--rootdir", src, "--confcutdir", src, "--noconftest",
            "-p", "no:cacheprovider", "--basetemp", os.path.join(scratch, "pytest"), test_file,
        ]
        kwargs: dict = {"env": _child_env(scratch), "cwd": scratch, "stdin": subprocess.PIPE, "stdout": subprocess.PIPE, "stderr": subprocess.STDOUT}
        if resource is not None:
            kwargs["start_new_session"] = True
            kwargs["preexec_fn"] = _limits
            kwargs["pass_fds"] = (write_fd,)
            if ISOLATE:
                kwargs.update(user=uid, group=uid, extra_groups=[])
                os.chown(scratch, uid, uid)
                os.chmod(src, 0o555)
                # Only this slot's group may pass through, and nobody but root may list or add entries.
                os.chown(tmp, 0, uid)
                os.chmod(tmp, 0o710)
        elif os.name == "nt":
            kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP  # type: ignore[attr-defined]
            kwargs["startupinfo"] = subprocess.STARTUPINFO(lpAttributeList={"handle_list": [handle]})  # type: ignore[attr-defined]

        started = time.monotonic()
        proc = subprocess.Popen(cmd, **kwargs)
        os.close(write_fd)
        write_fd = -1
        nonce = secrets.token_hex(16)
        assert proc.stdin is not None
        try:
            proc.stdin.write(nonce.encode() + b"\n")
            proc.stdin.close()  # from here on the submission's stdin is at its end
        except OSError:
            pass  # it died already; the missing start-up line says so
        if ISOLATE:
            _kill_first_when_out_of_memory(proc.pid)
        out = _Output(proc)
        stopped = _wait(proc, out.overflow, uid)
        duration_ms = int((time.monotonic() - started) * 1000)
        # Always, not only on timeout: processes the submission started may outlive pytest.
        if ISOLATE:
            _kill_uid(uid)
        else:
            _kill(proc)
        reaped = _reap(proc)
        out.join(timeout=1.0)
        output = _truncate(bytes(out.kept).decode("utf-8", "replace"))

        base["durationMs"] = duration_ms
        base["output"] = output
        if not reaped:
            base["error"] = "sandbox_error: ChildNotReaped"
            return base
        if stopped is None and out.overflow.is_set():
            stopped = "output_limit"  # printed right before it exited
        if stopped is not None:
            base["timedOut"] = stopped == "timeout"
            base["error"] = stopped
            return base

        try:
            base["astFlags"], verdict = _parse_verdict(_read_verdict(read_fd), nonce)
        except (ValueError, RecursionError):
            base["error"] = f"killed_by_signal_{-proc.returncode}" if proc.returncode < 0 else "report_unparseable"
            return base
        if base["astFlags"]:
            sys.stderr.write(f"astFlags {','.join(base['astFlags'])}\n")
        if verdict is None:
            # The process ended before pytest did, whatever exit status it chose.
            base["error"] = f"killed_by_signal_{-proc.returncode}" if proc.returncode < 0 else "no_verdict"
            return base
        total, passed = verdict["total"], min(verdict["passed"], verdict["total"])
        base["totalCount"] = total
        base["passedCount"] = passed
        if total == 0:
            base["error"] = "no_tests_collected" if proc.returncode == 5 else f"pytest_exit_{proc.returncode}"
        base["passed"] = proc.returncode == 0 and verdict["exit"] == 0 and total > 0 and passed == total
        return base
    except (OSError, subprocess.SubprocessError) as exc:
        base["error"] = f"sandbox_error: {exc.__class__.__name__}"
        return base
    finally:
        if proc is not None and proc.poll() is None:
            if ISOLATE:
                _kill_uid(uid)
            else:
                _kill(proc)
            _reap(proc)
        for fd in (read_fd, write_fd):
            if fd >= 0:
                os.close(fd)
        if ISOLATE:
            _clean_slot(tmp)
        else:
            shutil.rmtree(tmp, ignore_errors=True)


def _parse_proc_address(field: str) -> tuple[ipaddress.IPv4Address | ipaddress.IPv6Address, int]:
    """Decodes "0100007F:1F90" from /proc/net/tcp{,6}: 32-bit words in host byte order, then the port."""
    host, port = field.split(":")
    raw = bytes.fromhex(host)
    if sys.byteorder == "little":
        raw = b"".join(raw[i : i + 4][::-1] for i in range(0, len(raw), 4))
    ip = ipaddress.ip_address(raw)
    return getattr(ip, "ipv4_mapped", None) or ip, int(port, 16)


def _is_submission(address: tuple[str, int]) -> bool:
    """True when the other end of a connection is a socket opened by a submission in this container."""
    if not ISOLATE:
        return False
    ip = ipaddress.ip_address(address[0])
    client = (getattr(ip, "ipv4_mapped", None) or ip, address[1])
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):  # an IPv6 socket can dial ::ffff:127.0.0.1
        try:
            with open(table, encoding="ascii") as f:
                rows = [line.split() for line in list(f)[1:]]
        except FileNotFoundError:
            continue
        if any(len(row) > 7 and int(row[7]) >= FIRST_UID and _parse_proc_address(row[1]) == client for row in rows):
            return True
    return False


class Server(ThreadingHTTPServer):
    """Every connection costs a thread, and threads count towards pids_limit, so they are bounded."""

    daemon_threads = True
    request_queue_size = 64
    _free = threading.BoundedSemaphore(MAX_CONNECTIONS)
    _free_health = threading.BoundedSemaphore(HEALTH_CONNECTIONS)

    def __init__(self, *args, **kwargs) -> None:  # noqa: ANN002, ANN003
        super().__init__(*args, **kwargs)
        self._slot_of: dict[int, threading.BoundedSemaphore] = {}  # id(request) -> the semaphore it holds

    def handle_error(self, request, client_address) -> None:  # noqa: ANN001
        sys.stderr.write(f"request failed: {sys.exc_info()[0].__name__}\n")  # a client that hung up needs no traceback

    def verify_request(self, request, client_address) -> bool:  # noqa: ANN001
        return not _is_submission(client_address)

    def process_request(self, request, client_address) -> None:  # noqa: ANN001
        for slot in (self._free, self._free_health):
            if slot.acquire(blocking=False):
                break
        else:
            self.shutdown_request(request)
            return
        self._slot_of[id(request)] = slot
        try:
            super().process_request(request, client_address)
        except BaseException:
            self._release(request)
            raise

    def _release(self, request) -> None:  # noqa: ANN001
        self._slot_of.pop(id(request)).release()

    def health_only(self, request) -> bool:  # noqa: ANN001
        return self._slot_of.get(id(request)) is self._free_health

    def process_request_thread(self, request, client_address) -> None:  # noqa: ANN001
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._release(request)


class Handler(BaseHTTPRequestHandler):
    server_version = "elodev-sandbox"
    sys_version = ""
    timeout = 10  # seconds a client may stall while sending or reading

    def setup(self) -> None:
        self.health_only = self.server.health_only(self.request)  # type: ignore[attr-defined]
        if self.health_only:
            self.timeout = 2
        super().setup()

    def log_message(self, fmt: str, *args) -> None:  # concise access log, never bodies/headers
        sys.stderr.write("%s %s\n" % (self.command, self.path.split("?")[0]))

    def _send(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self.path.split("?")[0] == "/healthz":
            self._send(200, {"ok": True})
        else:
            self._send(404, {"error": "not_found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path.split("?")[0] != "/verify-batch":
            self._send(404, {"error": "not_found"})
            return
        if self.health_only:
            self._send(503, {"error": "busy"})
            return
        provided = (self.headers.get("X-Sandbox-Secret") or "").encode("utf-8")
        if not hmac.compare_digest(provided, _SECRET):
            self._send(401, {"error": "unauthorized"})
            return
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            length = -1
        if length <= 0 or length > MAX_BODY:
            self._send(413 if length > MAX_BODY else 400, {"error": "invalid_body_size"})
            return
        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send(400, {"error": "invalid_json"})
            return
        items = data.get("items") if isinstance(data, dict) else None
        if not isinstance(items, list) or not items or len(items) > MAX_ITEMS or not all(isinstance(i, dict) for i in items):
            self._send(400, {"error": "invalid_items", "detail": f"1-{MAX_ITEMS} items"})
            return
        started = time.monotonic()
        queued = POOL.map(lambda item: _timed_item(item, started), items)
        results, queue_waits = [], []
        for result, queue_ms in queued:
            results.append(result)
            queue_waits.append(queue_ms)
        elapsed_ms = int((time.monotonic() - started) * 1000)
        sys.stderr.write(
            f"verify-batch items={len(items)} total_ms={elapsed_ms} "
            f"queue_wait_max_ms={max(queue_waits, default=0)} "
            f"item_max_ms={max((r['durationMs'] for r in results), default=0)} "
            f"timed_out={sum(1 for r in results if r['timedOut'])}\n"
        )
        sys.stderr.flush()
        self._send(200, {"results": results})


def main() -> None:
    _harden_self()
    httpd = Server(("0.0.0.0", PORT), Handler)
    sys.stderr.write(
        f"elodev-sandbox listening on :{PORT}{' (INSECURE DEV MODE)' if resource is None else ''} "
        f"wall_timeout_s={WALL_TIMEOUT_S:g}\n"
    )
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        POOL.shutdown(wait=False, cancel_futures=True)
        shutil.rmtree(WORK, ignore_errors=True)


if __name__ == "__main__":
    threading.current_thread().name = "main"
    main()
