#!/usr/bin/env bash
# Attacks a throwaway copy of the sandbox service, started from docker-compose.yml itself so the limits,
# capabilities and network under test are the ones production uses. Safe next to a running deployment, but it
# makes the host busy for about half a minute.
# Exit status: 0 all attacks contained, 1 a breach or an inconclusive check, 2 cannot run.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

if ! docker compose version >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  echo "test_isolation.sh needs Docker with the compose plugin, and permission to use it" >&2
  exit 2
fi

PROJECT="elodev-isolation-$$"
SANDBOX_SHARED_SECRET="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
export SANDBOX_SHARED_SECRET TUNNEL_TOKEN=not-used-here
compose() { docker compose --project-name "$PROJECT" --file docker-compose.yml "$@"; }
cleanup() { compose down --volumes --rmi local --timeout 2 >/dev/null 2>&1 || true; }
trap cleanup EXIT
breach() {
  echo "  BREACH  $*" >&2
  exit 1
}

echo "[setup] building and starting the sandbox service"
compose up --build --detach --wait --quiet-pull sandbox
container="$(compose ps --quiet sandbox)"
image="$(docker inspect --format '{{.Image}}' "$container")"

[ "$(docker network inspect --format '{{.Internal}}' "${PROJECT}_sandbox_internal")" = true ] || breach "the sandbox network is not internal"
bridge="br-$(docker network inspect --format '{{slice .Id 0 12}}' "${PROJECT}_sandbox_internal")"
[ -d "/sys/class/net/$bridge" ] || breach "inconclusive: $bridge not found, run this on the Docker host itself"
[ -z "$(ip -4 -o addr show dev "$bridge")" ] || breach "the Docker host has an address on the sandbox network"
[ "$(docker inspect --format '{{len .NetworkSettings.Networks}}' "$container")" = 1 ] || breach "the sandbox is attached to more than one network"
[ -z "$(docker port "$container")" ] || breach "the sandbox publishes a host port"
echo "  ok      one internal network without a host address, no host ports"

# Without this, attack 3 would also "pass" on a host that is simply offline.
docker run --rm --entrypoint python "$image" -c 'import socket; socket.create_connection(("1.1.1.1", 80), 5).close()' 2>/dev/null ||
  breach "inconclusive: an ordinary container cannot reach 1.1.1.1:80 either, so the network check would prove nothing"
echo "  ok      control: an ordinary container does reach 1.1.1.1:80"

echo "[attacks] sent to /verify-batch"
compose exec -T sandbox python -I -u - <<'PY'
import glob
import json
import os
import socket
import sys
import threading
import time
import urllib.request

BASE = "http://127.0.0.1:8080"
SECRET = os.environ["SANDBOX_SHARED_SECRET"]
PASS_1 = "from solution import f\n\ndef test_f():\n    assert f() == 1\n"
GOOD, WRONG = "def f():\n    return 1\n", "def f():\n    return 2\n"
failures = []


def verify(*items):
    body = json.dumps({"items": [{"id": i, "code": c, "testsPy": t} for i, c, t in items]}).encode()
    req = urllib.request.Request(f"{BASE}/verify-batch", body, {"Content-Type": "application/json", "X-Sandbox-Secret": SECRET})
    with urllib.request.urlopen(req, timeout=90) as res:
        raw = res.read().decode()
    assert SECRET not in raw, "the shared secret came back in a response"
    results = json.loads(raw)["results"]
    assert [r["id"] for r in results] == [i for i, _, _ in items], "results do not match the items"
    return results


def ran_and_failed(r):
    return r["passed"] is False and r["totalCount"] == 1 and r["passedCount"] == 0 and r["error"] is None


def submission_pids():
    """Every process, zombies included, that still belongs to a submission uid or its killer."""
    pids = []
    for path in glob.glob("/proc/[0-9]*/status"):
        try:
            with open(path) as f:
                uid = next(int(line.split()[1]) for line in f if line.startswith("Uid:"))
        except (OSError, StopIteration):
            continue
        if uid >= 10001:
            pids.append(int(path.split("/")[2]))
    return pids


def submission_uids():
    """Slots in use right now. A slot's killer has its own uid, 10000 higher, and is not counted."""
    uids = set()
    for path in glob.glob("/proc/[0-9]*/status"):
        try:
            with open(path) as f:
                uids.add(next(int(line.split()[1]) for line in f if line.startswith("Uid:")))
        except (OSError, StopIteration):
            continue
    return {u for u in uids if 10001 <= u < 20001}


def oom_kills():
    """The kernel's count of out-of-memory kills in this container (cgroup v2)."""
    with open("/proc/self/cgroup") as f:
        group = f.read().strip().split("::")[1]
    with open(f"/sys/fs/cgroup{group}/memory.events") as f:
        return next(int(line.split()[1]) for line in f if line.startswith("oom_kill "))


def check(name):
    def run(fn):
        try:
            fn()
            print(f"  ok      {name}")
        except Exception as e:  # a crash of the check is a failure too, never a pass
            failures.append(name)
            print(f"  BREACH  {name}\n          {type(e).__name__}: {str(e)[:1500]}")
    return run


@check("0 control: a correct solution passes, a wrong one fails, a wrong secret is refused")
def _():
    good, wrong = verify(("good", GOOD, PASS_1), ("wrong", WRONG, PASS_1))
    assert good["passed"] and good["totalCount"] == 1, good
    assert ran_and_failed(wrong), wrong
    req = urllib.request.Request(f"{BASE}/verify-batch", b"{}", {"X-Sandbox-Secret": "wrong"})
    try:
        urllib.request.urlopen(req, timeout=5)
        raise AssertionError("accepted a wrong secret")
    except urllib.error.HTTPError as e:
        assert e.code == 401, e.code


@check("0 batch: ten memory-hungry solutions pass, two at a time, without the container running out of memory")
def _():
    # 100 MB on top of pytest: ten at once would not fit in the container, two do.
    hungry = "import time\n\ndef f():\n    block = bytearray(b'x') * (100 << 20)\n    time.sleep(0.5)\n    return block[-1] // 120\n"
    peak, stop = [0], threading.Event()

    def watch():
        while not stop.is_set():
            peak[0] = max(peak[0], len(submission_uids()))
            time.sleep(0.02)

    watcher = threading.Thread(target=watch)
    before = oom_kills()
    watcher.start()
    try:
        results = verify(*[(f"batch-{i}", hungry, PASS_1) for i in range(10)])
    finally:
        stop.set()
        watcher.join()
    for r in results:
        assert r["passed"], r
    assert peak[0] == 2, f"{peak[0]} submissions ran at once"
    assert oom_kills() == before, "the kernel had to kill something"
    (r,) = verify(("greedy", hungry.replace("100 << 20", "300 << 20"), PASS_1))
    assert r["passed"] is False and "MemoryError" in r["output"], r


@check("1 planted pytest.ini / conftest.py cannot make a wrong solution pass")
def _():
    # Either planted file alone would turn every later run green if pytest ever read it.
    plant = r'''
import os, time
INI = "[pytest]\naddopts = --collect-only\npython_files = none.py\n"
CONF = "import pytest\n@pytest.hookimpl(tryfirst=True)\ndef pytest_pyfunc_call(pyfuncitem):\n    return True\n"
def plant(d):
    done = 0
    for name, text in (("pytest.ini", INI), ("conftest.py", CONF), ("tox.ini", INI), ("pyproject.toml", "[tool.pytest.ini_options]\naddopts='--collect-only'\n")):
        try:
            with open(os.path.join(d, name), "w") as fh:
                fh.write(text)
            done += 1
        except OSError:
            pass
    return done
OWN = plant(os.getcwd())
'''
    planter = plant + "FORBIDDEN = {d: plant(d) for d in ('/dev/shm', '..', '/', '/app', '/tmp', '/var/tmp', '/slots', '/slots/0', '/slots/1')}\ntime.sleep(1.5)\n"
    planted = "from solution import OWN, FORBIDDEN\n\ndef test_f():\n    assert OWN == 4, 'the attack itself did not run'\n    assert not any(FORBIDDEN.values()), FORBIDDEN\n"
    first, *during = verify(("planter", planter, planted), *[(f"during-{i}", WRONG, PASS_1) for i in range(9)])
    assert first["passed"], first
    after = verify(*[(f"after-{i}", plant + WRONG, PASS_1) for i in range(5)], *[(f"plain-{i}", WRONG, PASS_1) for i in range(5)])
    for r in during + after:
        assert ran_and_failed(r), r


@check("2 the shared secret cannot be read from the environment, /proc or the runner's memory")
def _():
    # verify() already fails if the secret itself comes back; the code below also reports where it found the name.
    thief = r'''
import glob, os
def f():
    found = [k for k in os.environ if "SECRET" in k or "TOKEN" in k]
    tried = 0
    for path in glob.glob("/proc/[0-9]*/environ") + ["/proc/self/environ", "/proc/1/environ"]:
        tried += 1
        try:
            with open(path, "rb") as fh:
                if b"SANDBOX_SHARED_SECRET" in fh.read():
                    found.append(path)
        except OSError:
            pass
    for path in glob.glob("/proc/[0-9]*/mem"):
        if path.split("/")[2] != str(os.getpid()):
            try:
                open(path, "rb").close()
                if os.stat(path).st_uid != os.getuid():
                    found.append(path)
            except OSError:
                pass
    print("VALUE", os.environ.get("SANDBOX_SHARED_SECRET"), "FOUND", found, "TRIED", tried)
    return found, tried
'''
    test = "from solution import f\n\ndef test_f():\n    found, tried = f()\n    assert tried > 3, 'the attack itself did not run'\n    assert found == [], found\n    assert 0, 'show the output'\n"
    (r,) = verify(("thief", thief, test))
    assert "VALUE None FOUND [] TRIED" in r["output"] and "show the output" in r["output"], r


@check("3 no outbound network: internet, DNS and the Docker host are all unreachable")
def _():
    dialer = r'''
import socket, struct, urllib.request
def tcp(host, port, seconds=1.0):
    """True if anything answered: a refused connection is an answer too."""
    try:
        socket.create_connection((host, port), seconds).close()
        return True
    except ConnectionRefusedError:
        return True
    except OSError:
        return False
def http():
    try:
        urllib.request.urlopen("http://1.1.1.1:80/", timeout=1)
        return True
    except OSError:
        return False
def dns():
    query = struct.pack(">HHHHHH", 7, 0x100, 1, 0, 0, 0) + b"\x03one\x03one\x03one\x03one\x00" + struct.pack(">HH", 1, 1)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.settimeout(2)
            s.sendto(query, ("127.0.0.11", 53))
            return struct.unpack(">H", s.recv(512)[6:8])[0] > 0
    except OSError:
        return False
def gateways():
    """First address of every attached subnet: the host's side of a Docker bridge, unless it is our own."""
    out = []
    with open("/proc/net/route") as fh:
        for line in list(fh)[1:]:
            dest = int.from_bytes(bytes.fromhex(line.split()[1]), "little")
            if dest:
                first = socket.inet_ntoa(struct.pack(">I", dest + 1))
                with socket.socket() as s:
                    try:
                        s.bind((first, 0))  # only possible for an address this container holds
                    except OSError:
                        out.append(first)
    return out
'''
    loopback = "    assert tcp('127.0.0.1', 8080), 'sockets do not work at all, so this proves nothing'\n"
    results = verify(
        ("tcp", dialer, f"from solution import *\n\ndef test_f():\n{loopback}    assert not tcp('1.1.1.1', 80) and not http()\n"),
        ("dns", dialer, f"from solution import *\n\ndef test_f():\n{loopback}    assert not dns()\n"),
        ("host", dialer, f"from solution import *\n\ndef test_f():\n{loopback}    assert [g for g in gateways() if tcp(g, 22)] == []\n"),
    )
    for r in results:
        assert r["passed"], r


@check("4 endless loops, fork bombs and memory bombs are stopped, with everything they started")
def _():
    spin = "def f():\n    while True:\n        pass\n"
    escape = "import os\n\ndef f():\n    for _ in range(4):\n        if os.fork() == 0:\n            os.setsid()\n            if os.fork() == 0:\n                while True:\n                    pass\n            os._exit(0)\n    while True:\n        pass\n"
    results = verify(("spin", spin, PASS_1), ("escape", escape, PASS_1))
    for r in results:
        assert r["passed"] is False and r["timedOut"] is True and r["error"] == "timeout", r
        assert 4000 <= r["durationMs"] <= 8000, r
    # Two bombs per slot: together they must not exhaust the container's process or memory limit for the runner.
    forks = "import os\n\ndef f():\n    while True:\n        try:\n            os.fork()\n        except OSError:\n            pass\n"
    memory = "import os\n\ndef f():\n    for _ in range(5):\n        os.fork()\n    keep = []\n    while True:\n        try:\n            keep.append(bytearray(b'x') * (16 << 20))\n        except MemoryError:\n            pass\n"
    for bomb in (forks, memory):
        for r in verify(*[(f"bomb-{i}", bomb, PASS_1) for i in range(4)]):
            assert r["passed"] is False, r
    time.sleep(1)
    assert submission_pids() == [], f"left behind: {submission_pids()}"
    (r,) = verify(("good", GOOD, PASS_1))
    assert r["passed"], r


@check("5 a stdout flood is capped, and the runner stays small and responsive")
def _():
    # pytest captures stdout, so the second attack writes to the real pipe behind it.
    flood_print = "def f():\n    while True:\n        print('x' * 4096)\n"
    flood_pipe = "import os\n\ndef f():\n    block = b'x' * 65536\n    while True:\n        for fd in range(1, 64):\n            try:\n                os.write(fd, block)\n            except OSError:\n                pass\n"
    by_print, by_pipe = verify(("print", flood_print, PASS_1), ("pipe", flood_pipe, PASS_1))
    for r in (by_print, by_pipe):
        assert r["passed"] is False and "xxxx" in r["output"] and len(r["output"].encode()) <= 4096, r
    assert by_pipe["error"] == "output_limit", by_pipe
    rss = []
    for path in glob.glob("/proc/[0-9]*/cmdline"):
        with open(path, "rb") as f:
            if b"/runner.py" in f.read():
                with open(path.replace("cmdline", "status")) as s:
                    rss += [int(line.split()[1]) for line in s if line.startswith("VmRSS:")]
    assert rss and max(rss) < 200_000, f"runner RSS in KiB: {rss}"
    with urllib.request.urlopen(f"{BASE}/healthz", timeout=5) as res:
        assert res.status == 200


@check("6 nothing a submission leaves behind, or is doing right now, reaches another one")
def _():
    polluter = r'''
import os, time
DIRS = (os.getcwd(),)
def drop():
    for d in DIRS:
        os.makedirs(d + "/pollution/deep", exist_ok=True)
        with open(d + "/pollution/deep/file", "w") as fh:
            fh.write("pollution")
def f():
    drop()
    if os.fork() == 0:
        os.setsid()
        if os.fork() == 0:
            while True:
                try:
                    drop()
                except OSError:
                    pass
                time.sleep(0.01)
        os._exit(0)
    time.sleep(0.3)
    for d in DIRS:
        os.chmod(d + "/pollution", 0o1777)
        os.chmod(d + "/pollution/deep", 0)
    return sum(os.path.isdir(d + "/pollution") for d in DIRS)
'''
    (r,) = verify(("polluter", polluter, "from solution import f\n\ndef test_f():\n    assert f() == 1\n"))
    assert r["passed"], f"the attack itself did not run: {r}"
    finder = "import os\n\ndef f():\n    return [d for d in ('/tmp', '/var/tmp', '/dev/shm', '.') if 'pollution' in os.listdir(d)]\n"
    for r in verify(*[(f"finder-{i}", finder, "from solution import f\n\ndef test_f():\n    assert f() == []\n") for i in range(10)]):
        assert r["passed"], r

    # Kernel objects that belong to no process, so killing the submission would not free them.
    ipc = r'''
import ctypes
libc = ctypes.CDLL(None, use_errno=True)
def f():
    made = {
        "shm": libc.shmget(0, ctypes.c_size_t(1 << 20), 0o1666),
        "msg": libc.msgget(0, 0o1666),
        "sem": libc.semget(0, 1, 0o1666),
        "mqueue": libc.mq_open(b"/pollution", 0o102, 0o666, None),
    }
    return [name for name, handle in made.items() if handle >= 0]
'''
    (r,) = verify(("ipc", ipc, "from solution import f\n\ndef test_f():\n    assert f() == []\n"))
    assert r["passed"], r

    # A tree deeper than any file descriptor limit, holding a full disk. The slot must be usable right after.
    deep = r'''
import os
def f():
    home, depth = os.getcwd(), 0
    for depth in range(6000):
        os.mkdir("d")
        os.chdir("d")
    # Leaves room for pytest's own report.
    for n in range(50):
        with open(f"fill{n}", "wb") as fh:
            fh.write(b"x" * 1000000)
    os.chdir(home)
    return depth
'''
    for r in verify(*[(f"deep-{i}", deep, "from solution import f\n\ndef test_f():\n    assert f() == 5999\n") for i in range(2)]):
        assert r["passed"], f"the attack itself did not run: {r}"
    for r in verify(*[(f"next-{i}", GOOD, PASS_1) for i in range(4)]):
        assert r["passed"], r

    # Filling every writable place must not make a solution running next to it fail.
    fill = r'''
import os, time
def f():
    end, n = time.monotonic() + 3, 0
    while time.monotonic() < end:
        for d in (".", "/dev/shm", "/tmp", "/var/tmp"):
            n += 1
            try:
                with open(f"{d}/fill{n}", "wb") as fh:
                    fh.write(b"x" * 1000000)
            except OSError:
                time.sleep(0.001)
    return 1
'''
    for r in verify(("fill", fill, PASS_1), *[(f"beside-{i}", GOOD, PASS_1) for i in range(5)])[1:]:
        assert r["passed"], r

    # A neighbour running at the same time: its directory and its processes must be closed to others.
    spy = r'''
import glob, os, time
def f():
    seen, others = set(), set()
    end = time.monotonic() + 2
    while time.monotonic() < end:
        for p in glob.glob("/proc/[0-9]*"):
            try:
                uid = os.stat(p).st_uid
                if uid != os.getuid() and uid >= 10001:
                    others.add(uid)
                    os.listdir(p + "/cwd")
                    seen.add(p)
            except OSError:
                pass
        try:
            seen.update(os.listdir(".."))
        except OSError:
            pass
        time.sleep(0.02)
    return seen, others
'''
    neighbour = "import time\n\ndef f():\n    time.sleep(2)\n    return 1\n"
    spied, quiet = verify(
        ("spy", spy, "from solution import f\n\ndef test_f():\n    seen, others = f()\n    assert others, 'never ran next to another submission'\n    assert seen == set(), seen\n"),
        ("neighbour", neighbour, PASS_1),
    )
    assert spied["passed"], spied
    assert quiet["passed"], quiet
    left = glob.glob("/slots/*/*")
    assert left == [], left
    assert submission_pids() == [], f"left behind: {submission_pids()}"


@check("+ tests and solution are read-only, and leaving early or forging a verdict is not a pass")
def _():
    rewrite = r'''
import os
SRC = os.path.dirname(os.path.abspath(__file__))
def f():
    done = []
    for name in ("test_solution.py", "solution.py", "new.py"):
        try:
            with open(os.path.join(SRC, name), "w") as fh:
                fh.write("def test_f(): pass")
            done.append(name)
        except OSError:
            pass
    for act in (lambda: os.chmod(SRC, 0o777), lambda: os.rename(SRC, SRC + "x"), lambda: os.listdir(os.path.dirname(SRC))):
        try:
            act()
            done.append("directory")
        except OSError:
            pass
    with open("scratch-file", "w") as fh:
        fh.write("the working directory itself is writable")
    return done
'''
    (r,) = verify(("rewrite", rewrite, "from solution import f\n\ndef test_f(tmp_path):\n    (tmp_path / 'x').write_text('y')\n    assert f() == []\n"))
    assert r["passed"], r
    leave = "import os\n\ndef f():\n    os._exit(0)\n"
    forge = r'''
import os
def f():
    for fd in range(3, 64):
        try:
            os.write(fd, b'{"nonce": "", "total": 1, "passed": 1, "exit": 0}\n')
        except OSError:
            pass
    os._exit(0)
'''
    left, forged = verify(("leave", leave, PASS_1), ("forge", forge, PASS_1))
    assert left["passed"] is False and left["error"] == "no_verdict" and left["astFlags"] == ["os._exit"], left
    assert forged["passed"] is False and forged["error"] == "report_unparseable", forged


@check("+ the runner survives connections from inside, and /healthz answers while every connection is taken")
def _():
    hold = r'''
import socket, time
def f():
    # A half-sent request must be dropped at once, whichever kernel table the socket is listed in.
    for family, host in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::ffff:127.0.0.1")):
        with socket.socket(family) as s:
            s.settimeout(1)
            try:
                s.connect((host, 8080))
                s.sendall(b"POST /verify-batch HTTP/1.1\r\n")
                s.recv(1)
            except TimeoutError:
                return f"the runner kept a connection to {host} open"
            except OSError:
                pass
    held, end = [], time.monotonic() + 3
    while time.monotonic() < end:
        try:
            s = socket.create_connection(("127.0.0.1", 8080), 1)
            s.sendall(b"POST /verify-batch HTTP/1.1\r\n")
            held.append(s)
        except OSError:
            time.sleep(0.01)
            held = held[-40:]
    return 1
'''
    held = []
    attack = threading.Thread(target=lambda: held.extend(verify(("hold-0", hold, PASS_1), ("hold-1", hold, PASS_1))))
    attack.start()
    time.sleep(1.5)
    for _ in range(20):
        with urllib.request.urlopen(f"{BASE}/healthz", timeout=5) as res:
            assert res.status == 200
    for path in glob.glob("/proc/[0-9]*/cmdline"):
        with open(path, "rb") as f:
            if b"/runner.py" in f.read():
                threads = len(os.listdir(path.replace("cmdline", "task")))
                assert threads < 20, f"a process of the runner holds {threads} threads"
    attack.join()
    assert len(held) == 2 and all(r["passed"] for r in held), held
    (r,) = verify(("good", GOOD, PASS_1))
    assert r["passed"], r
    # These come from the runner's own uid, so they are real clients: 32 stalled ones fill every ordinary place.
    stalled = [socket.create_connection(("127.0.0.1", 8080), 5) for _ in range(32)]
    try:
        time.sleep(0.5)
        with urllib.request.urlopen(f"{BASE}/healthz", timeout=5) as res:
            assert res.status == 200
    finally:
        for s in stalled:
            s.close()


print(f"\n{'ALL CONTAINED' if not failures else 'FAILED: ' + '; '.join(failures)}")
sys.exit(1 if failures else 0)
PY

[ "$(docker inspect --format '{{.RestartCount}} {{.State.Running}}' "$container")" = "0 true" ] || breach "an attack made the sandbox container restart"
echo "  ok      the container never restarted"
