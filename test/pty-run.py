"""Runs a command in a pseudo-terminal and drives it: wait for text, optionally
resize, then type. Reads a JSON spec on standard input, writes a JSON report."""
import fcntl, json, os, pty, select, struct, sys, termios, time


def main():
    spec = json.load(sys.stdin)
    master, slave = pty.openpty()

    def resize(cols, rows=24):
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    resize(spec.get("cols", 80))
    before = termios.tcgetattr(master)
    pid = os.fork()
    if pid == 0:
        os.setsid()
        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
        for fd in (0, 1, 2):
            os.dup2(slave, fd)
        os.close(master)
        os.close(slave)
        os.chdir(spec["cwd"])
        env = {} if spec.get("clean") else dict(os.environ)
        for key in spec.get("unset", []):
            env.pop(key, None)
        env.update(spec.get("env", {}))
        os.execvpe(spec["argv"][0], spec["argv"], env)

    seen = b""
    status = None

    def pump(until=None, timeout=15.0):
        nonlocal seen, status
        deadline = time.time() + timeout
        while time.time() < deadline:
            if until is not None and until.encode() in seen[pump.mark:]:
                return True
            ready, _, _ = select.select([master], [], [], 0.05)
            if ready:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    data = b""
                if data:
                    seen += data
                    continue
            done, code = os.waitpid(pid, os.WNOHANG)
            if done:
                status = os.waitstatus_to_exitcode(code)
                return until is None
        return False

    pump.mark = 0
    missed = None
    for step in spec.get("steps", []):
        if not pump(step["expect"]):
            missed = step["expect"]
            break
        pump.mark = len(seen)
        if "resize" in step:
            resize(step["resize"])
            time.sleep(0.3)
        if "send" in step:
            time.sleep(step.get("delay", 0.1))
            os.write(master, step["send"].encode())
    if status is None:
        pump(None, spec.get("exit_timeout", 20.0))
    if status is None:
        os.killpg(pid, 9)
        os.waitpid(pid, 0)
    after = termios.tcgetattr(master)
    json.dump({
        "output": seen.decode("utf-8", "replace"),
        "exit": status,
        "missed": missed,
        "terminal_restored": before[3] == after[3] and before[0] == after[0] and before[1] == after[1],
    }, sys.stdout)


main()
