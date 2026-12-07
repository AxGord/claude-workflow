"""Host-side ownership of Codex descendants that close pipes and clear their environment."""

import ctypes
import os
import signal
import struct
import subprocess
import sys
import time


class DarwinFamily:
    # PROC_PIDUNIQIDENTIFIERINFO includes the immutable fork-parent identity, even after reparenting.
    # See XNU bsd/sys/proc_info_private.h, struct proc_uniqidentifierinfo.
    def __init__(self):
        self.lib = ctypes.CDLL("/usr/lib/libproc.dylib")
        self.known = set()
        self.buffer = ctypes.create_string_buffer(56)

    def identity(self, pid):
        if self.lib.proc_pidinfo(pid, 17, ctypes.c_uint64(0), self.buffer, 56) == 56:
            return struct.unpack_from("=QQ", self.buffer, 16)
        return None

    def members(self):
        count = self.lib.proc_listallpids(None, 0)
        while count > 0:
            capacity = count + 64
            pids = (ctypes.c_int * capacity)()
            count = self.lib.proc_listallpids(pids, ctypes.sizeof(pids))
            if 0 < count < capacity:
                break
        if count <= 0:
            raise RuntimeError("cannot enumerate host processes")
        rows = [(pid, self.identity(pid)) for pid in pids[:count]]
        children = {}
        for pid, identity in rows:
            if identity:
                uid, parent = identity
                children.setdefault(parent, []).append(uid)
        pending = list(self.known)
        while pending:
            for uid in children.get(pending.pop(), ()):
                if uid not in self.known:
                    self.known.add(uid)
                    pending.append(uid)
        return [(pid, ids[0]) for pid, ids in rows if ids and ids[0] in self.known]


def start(command):
    # The measuring shell owns the group wf-codex signals. Keep the supervisor alive
    # through a group SIGKILL so it can still reap children which started a new session.
    group = os.getpgrp()
    os.setpgid(0, 0)
    env = os.environ.copy()
    env["WF_CODEX_ATTEMPT"] = env.pop("WF_CODEX_SUPERVISOR")
    result = env.pop("WF_CODEX_LAUNCH_RESULT", None)
    worker = subprocess.Popen(command, env=env, preexec_fn=lambda: os.setpgid(0, group))
    if result:
        try:
            os.replace(result + "." + env["WF_CODEX_ATTEMPT"] + ".tmp", result)
        except OSError:
            worker.kill()
            worker.wait()
            raise
    return worker


def run_darwin(command):
    family = DarwinFamily()
    worker = start(command)
    # Popen retains the root PID (including a fast-exiting zombie) until poll/wait.
    identity = family.identity(worker.pid)
    if not identity:
        worker.kill()
        worker.wait()
        raise RuntimeError("cannot identify the Codex process on the host")
    family.known.add(identity[0])
    while True:
        try:
            code = worker.wait(timeout=1)
            break
        except subprocess.TimeoutExpired:
            family.members()
    deadline = time.monotonic() + 5
    while True:
        members = family.members()
        if not members:
            return code
        for pid, uid in members:
            current = family.identity(pid)
            if current and current[0] == uid:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        if time.monotonic() >= deadline:
            raise RuntimeError("Codex descendants remained alive on the host")
        time.sleep(0.025)


def run_linux(command):
    # A subreaper adopts orphaned grandchildren across setsid, exec and environment changes.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise OSError(ctypes.get_errno(), "cannot become a Codex child subreaper")
    code = start(command).wait()
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return code
        if pid:
            continue
        with open("/proc/thread-self/children", encoding="ascii") as children:
            for pid in children.read().split():
                try:
                    os.kill(int(pid), signal.SIGKILL)
                except ProcessLookupError:
                    pass
        time.sleep(0.025)


if __name__ == "__main__":
    result = (run_darwin if sys.platform == "darwin" else run_linux)(sys.argv[1:])
    sys.exit(128 - result if result < 0 else result)
