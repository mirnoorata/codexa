"""Run the standalone workflows with only the fixture and executable accessible.

Linux x86-64 Landlock ABI 3 or newer is required. Restrictions apply to the
CLI child before exec. Python and Git still prepare the test fixtures normally.
"""
import ctypes
import os
from pathlib import Path
import platform
import subprocess
import unittest
from unittest.mock import patch

from test_native import Native


LIBC = ctypes.CDLL(None, use_errno=True)
CREATE_RULESET, ADD_RULE, RESTRICT_SELF = 444, 445, 446
VERSION, PATH_BENEATH, NO_NEW_PRIVS = 1, 1, 38
EXECUTE, READ_FILE = 1, 4
FS_RIGHTS = (1 << 15) - 1  # All filesystem rights through ABI 3, including truncate.
EXTERNAL = {"test_hosted_batch", "test_github_wrong_certificate", "test_github_https", "test_lsp", "test_hosted", "test_codeql_adapter", "test_local_embeddings",
            "test_scanner_commands", "test_scanner_stdout_budget_is_independent_of_artifacts",
            "test_targeted_verification"}
commands = set()


class PathRule(ctypes.Structure):
    _pack_ = 1
    _fields_ = [("access", ctypes.c_uint64), ("parent_fd", ctypes.c_int)]


def checked(value):
    if value < 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))
    return value


def isolate(executable):
    # ABI 4 adds a TCP connect right. Deny outbound connections while
    # allowing the loopback HTTP server to bind and answer fixture requests.
    abi = checked(LIBC.syscall(CREATE_RULESET, 0, 0, VERSION))
    rights = (ctypes.c_uint64 * 2)(FS_RIGHTS, 2) if abi >= 4 else ctypes.c_uint64(FS_RIGHTS)
    rules = checked(LIBC.syscall(CREATE_RULESET, ctypes.byref(rights), ctypes.sizeof(rights), 0))
    for path, allowed in [(executable.parent, FS_RIGHTS & ~EXECUTE),
                          (executable, READ_FILE | EXECUTE)]:
        fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
        rule = PathRule(allowed, fd)
        checked(LIBC.syscall(ADD_RULE, rules, PATH_BENEATH, ctypes.byref(rule), 0))
        os.close(fd)
    checked(LIBC.prctl(NO_NEW_PRIVS, 1, 0, 0, 0))
    checked(LIBC.syscall(RESTRICT_SELF, rules, 0))
    os.close(rules)
    try:
        os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    except PermissionError:
        return
    raise RuntimeError("Isolation failed")


class RestrictedProcess(subprocess.Popen):
    def __init__(self, argv, *args, **opts):
        exe = Path(argv[0])
        if exe.name == "codexa":
            if exe.parent != Path(opts["env"]["HOME"]):
                raise RuntimeError("Expected executable in private fixture directory")
            opts["preexec_fn"] = lambda: isolate(exe)
            opts["env"] = dict(opts["env"], PATH="", GIT_CONFIG_NOSYSTEM="1")
            commands.add(argv[1])
        super().__init__(argv, *args, **opts)


if __name__ == "__main__":
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise SystemExit("Isolation test requires Linux x86-64")
    if LIBC.syscall(CREATE_RULESET, 0, 0, VERSION) < 3:
        raise SystemExit("Landlock ABI 3 or newer required")
    abi = checked(LIBC.syscall(CREATE_RULESET, 0, 0, VERSION))
    print("Landlock ABI", abi, "TCP connect denied" if abi >= 4 else "filesystem only")
    suite = unittest.TestSuite(Native(n) for n in unittest.defaultTestLoader.getTestCaseNames(Native)
                               if n not in EXTERNAL)
    with patch.object(subprocess, "Popen", RestrictedProcess):
        result = unittest.TextTestRunner().run(suite)
    if not result.wasSuccessful() or not commands:
        raise SystemExit(1)
    print("Isolated invocations covered", *sorted(commands))
