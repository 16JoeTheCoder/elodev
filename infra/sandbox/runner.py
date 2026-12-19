"""Elodev verification sandbox (Docker on a VM, behind a Cloudflare Tunnel).

POST /verify-batch  (X-Sandbox-Secret) -> {"results": [BatchVerifyResult, ...]}
GET  /healthz       -> {"ok": true}

Each item runs pytest in a fresh temp dir as an isolated child process with a
scrubbed environment, rlimits and a wall-clock budget. The runner itself is root so
that every slot gets its own uid: after each item all processes of that uid are
killed, so nothing a submission starts can outlive it or reach another item.
"""

from __future__ import annotations

import hmac
import json
import os
import queue
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from xml.parsers import expat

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
# The desktop gives 2.5 s to an already warm worker; here the budget also covers Python + pytest start-up.
WALL_TIMEOUT_S = float(os.environ.get("ELODEV_SANDBOX_DEV_WALL_TIMEOUT_S", "5")) if INSECURE_DEV else 5.0
OUTPUT_MAX = 4096
OUTPUT_KILL = 1024 * 1024  # a run that prints more than this is stopped
REPORT_MAX = 1024 * 1024
# Per submission: RLIMIT_AS holds each process to it, and _wait() stops a run whose processes exceed it together.
MEMORY_MAX = 256 * 1024 * 1024
# Submissions running at once, across all requests. Two of them plus their /slots fit in the container's 1280 MB.
SLOTS = 2
FIRST_UID = 10001
POOL = ThreadPoolExecutor(max_workers=SLOTS)
MAX_CONNECTIONS = 32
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
    # Both slots together plus MAX_CONNECTIONS must stay below the container's pids_limit, or the runner starves.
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


def _read_report(path: str) -> bytes | None:
    """Reads the report without following links or blocking: the submission controls this path."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    with os.fdopen(fd, "rb") as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > REPORT_MAX:
            return None
        return f.read(REPORT_MAX)


def _parse_junit(data: bytes) -> tuple[int, int]:
    """Adds up the suites. The submission may have written this file, so nothing is kept and entities are refused."""
    depth = total = failed = 0

    def start(name: str, attrs: dict[str, str]) -> None:
        nonlocal depth, total, failed
        if name == "testsuite" and depth <= 1:
            total += int(attrs.get("tests", "0"))
            failed += sum(int(attrs.get(k, "0")) for k in ("failures", "errors", "skipped"))
        depth += 1

    def end(_name: str) -> None:
        nonlocal depth
        depth -= 1

    def doctype(*_: object) -> None:
        raise ValueError("doctype")

    parser = expat.ParserCreate("utf-8")
    parser.StartElementHandler, parser.EndElementHandler, parser.StartDoctypeDeclHandler = start, end, doctype
    parser.Parse(data, True)
    return total, max(0, total - failed)


def _kill(proc: subprocess.Popen[bytes]) -> None:
    try:
        if resource is not None and hasattr(os, "killpg"):
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            proc.kill()
    except (ProcessLookupError, PermissionError, OSError):
        pass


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
    """Deletes the only directory a submission could write to. Runs once its processes are dead."""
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


def _run_item(item: dict, uid: int) -> dict:
    item_id = str(item.get("id", ""))[:128]
    code = item.get("code")
    tests = item.get("testsPy")
    base = {"id": item_id, "passed": False, "passedCount": 0, "totalCount": 0, "durationMs": 0, "timedOut": False, "error": None, "output": ""}
    if not isinstance(code, str) or not isinstance(tests, str) or len(code) > MAX_FIELD or len(tests) > MAX_FIELD:
        base["error"] = "invalid_item"
        return base

    # In the container each slot has its own small filesystem, so filling it hurts nobody else.
    slot = f"/slots/{uid - FIRST_UID}"
    tmp = tempfile.mkdtemp(prefix="item-", dir=slot if ISOLATE else WORK)
    try:
        with open(os.path.join(tmp, "solution.py"), "w", encoding="utf-8") as f:
            f.write(code)
        with open(os.path.join(tmp, "test_solution.py"), "w", encoding="utf-8") as f:
            f.write(tests)
        cmd = [
            sys.executable, "-I", "-m", "pytest", "-q", "-c", PYTEST_INI, "--rootdir", tmp, "--confcutdir", tmp, "--noconftest",
            "-p", "no:cacheprovider", "--junitxml=report.xml", "test_solution.py",
        ]
        kwargs: dict = {"env": _child_env(tmp), "cwd": tmp, "stdin": subprocess.DEVNULL, "stdout": subprocess.PIPE, "stderr": subprocess.STDOUT}
        if resource is not None:
            kwargs["start_new_session"] = True
            kwargs["preexec_fn"] = _limits
            if ISOLATE:
                kwargs.update(user=uid, group=uid, extra_groups=[])
                os.chown(tmp, uid, uid)
        elif os.name == "nt":
            kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP  # type: ignore[attr-defined]

        started = time.monotonic()
        proc = subprocess.Popen(cmd, **kwargs)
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
        proc.wait()
        out.join(timeout=1.0)
        output = _truncate(bytes(out.kept).decode("utf-8", "replace"))

        base["durationMs"] = duration_ms
        base["output"] = output
        if stopped is None and out.overflow.is_set():
            stopped = "output_limit"  # printed right before it exited
        if stopped is not None:
            base["timedOut"] = stopped == "timeout"
            base["error"] = stopped
            return base

        report = _read_report(os.path.join(tmp, "report.xml"))
        total = passed = 0
        if report is not None:
            try:
                total, passed = _parse_junit(report)
            except (expat.ExpatError, ValueError):
                base["error"] = "report_unparseable"
                return base
        base["totalCount"] = total
        base["passedCount"] = passed
        if proc.returncode is not None and proc.returncode < 0 and total == 0:
            base["error"] = f"killed_by_signal_{-proc.returncode}"
        elif total == 0:
            base["error"] = "no_tests_collected" if proc.returncode == 5 else f"pytest_exit_{proc.returncode}"
        base["passed"] = proc.returncode == 0 and total > 0 and passed == total
        return base
    except (OSError, subprocess.SubprocessError) as exc:
        base["error"] = f"sandbox_error: {exc.__class__.__name__}"
        return base
    finally:
        if ISOLATE:
            _clean_slot(tmp)
        else:
            shutil.rmtree(tmp, ignore_errors=True)


def _is_submission(address: tuple[str, int]) -> bool:
    """True when the other end of a connection is a socket opened by a submission in this container."""
    if not ISOLATE:
        return False
    ip, port = address
    local = f"{int.from_bytes(socket.inet_aton(ip), sys.byteorder):08X}:{port:04X}"
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):  # an IPv6 socket can dial ::ffff:127.0.0.1
        try:
            with open(table, encoding="ascii") as f:
                rows = [line.split() for line in f if local in line]
        except FileNotFoundError:
            continue
        if any(row[1].endswith(local) and int(row[7]) >= FIRST_UID for row in rows):
            return True
    return False


class Server(ThreadingHTTPServer):
    """Every connection costs a thread, and threads count towards pids_limit, so they are bounded."""

    daemon_threads = True
    request_queue_size = 64
    _free = threading.BoundedSemaphore(MAX_CONNECTIONS)

    def handle_error(self, request, client_address) -> None:  # noqa: ANN001
        sys.stderr.write(f"request failed: {sys.exc_info()[0].__name__}\n")  # a client that hung up needs no traceback

    def verify_request(self, request, client_address) -> bool:  # noqa: ANN001
        return not _is_submission(client_address)

    def process_request(self, request, client_address) -> None:  # noqa: ANN001
        if not self._free.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self._free.release()
            raise

    def process_request_thread(self, request, client_address) -> None:  # noqa: ANN001
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._free.release()


class Handler(BaseHTTPRequestHandler):
    server_version = "elodev-sandbox"
    sys_version = ""
    timeout = 10  # seconds a client may stall while sending or reading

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
        results = list(POOL.map(run_item, items))
        self._send(200, {"results": results})


def main() -> None:
    _harden_self()
    httpd = Server(("0.0.0.0", PORT), Handler)
    sys.stderr.write(f"elodev-sandbox listening on :{PORT}{' (INSECURE DEV MODE)' if resource is None else ''}\n")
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
