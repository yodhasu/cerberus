import { spawn, type ChildProcess } from 'node:child_process'
import type { WebSocket } from 'ws'
import { detectPodShell } from './exec-ops.ts'

const PYTHON_PTY_BRIDGE = `
import fcntl, json, os, pty, select, signal, struct, sys, termios

shell = os.environ.get("CERBERUS_PTY_SHELL", "/bin/bash")
cwd = os.environ.get("CERBERUS_PTY_CWD", "/workspace")
cols = int(os.environ.get("CERBERUS_PTY_COLS", "100"))
rows = int(os.environ.get("CERBERUS_PTY_ROWS", "28"))

master_fd, slave_fd = pty.openpty()

def set_winsize(fd, r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(4, r), max(10, c), 0, 0))
    except Exception:
        pass

set_winsize(slave_fd, rows, cols)

pid = os.fork()
if pid == 0:
    os.setsid()
    try:
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    except Exception:
        pass
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    os.close(master_fd)
    os.close(slave_fd)
    try:
        os.chdir(cwd)
    except Exception:
        pass
    env = os.environ.copy()
    env.pop("POD_TOKEN", None)
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    os.execvpe(shell, [os.path.basename(shell), "-i"], env)

os.close(slave_fd)
stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
in_buf = b""

try:
    while True:
        rlist, _, _ = select.select([master_fd, stdin_fd], [], [], 0.2)
        if master_fd in rlist:
            try:
                data = os.read(master_fd, 16384)
            except OSError:
                break
            if not data:
                break
            os.write(stdout_fd, data)
        if stdin_fd in rlist:
            chunk = os.read(stdin_fd, 16384)
            if not chunk:
                break
            in_buf += chunk
            while b"\\n" in in_buf:
                line, in_buf = in_buf.split(b"\\n", 1)
                if not line:
                    continue
                try:
                    msg = json.loads(line.decode("utf-8", "replace"))
                    t = msg.get("t")
                    if t == "in":
                        os.write(master_fd, str(msg.get("d", "")).encode("utf-8", "replace"))
                    elif t == "resize":
                        set_winsize(master_fd, int(msg.get("r", rows)), int(msg.get("c", cols)))
                        try:
                            os.killpg(os.getpgid(pid), signal.SIGWINCH)
                        except Exception:
                            pass
                except Exception:
                    pass
        wpid, _ = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            break
finally:
    try:
        os.killpg(os.getpgid(pid), signal.SIGTERM)
    except Exception:
        pass
    try:
        os.close(master_fd)
    except Exception:
        pass
`

export function attachPodTerminal(ws: WebSocket, workspaceRoot: string, opts?: { cols?: number; rows?: number }): void {
  const cols = Math.max(20, Math.min(400, opts?.cols ?? 100))
  const rows = Math.max(5, Math.min(120, opts?.rows ?? 28))
  const isPosix = process.platform !== 'win32'

  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  delete childEnv.POD_TOKEN

  let child: ChildProcess
  let jsonFraming = false

  if (isPosix) {
    jsonFraming = true
    child = spawn('python3', ['-u', '-c', PYTHON_PTY_BRIDGE], {
      cwd: workspaceRoot,
      env: {
        ...childEnv,
        CERBERUS_PTY_SHELL: '/bin/bash',
        CERBERUS_PTY_CWD: workspaceRoot,
        CERBERUS_PTY_COLS: String(cols),
        CERBERUS_PTY_ROWS: String(rows),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } else {
    const shell = detectPodShell()
    const args = shell.kind === 'git-bash' ? ['-i'] : ['-NoLogo', '-NoProfile']
    child = spawn(shell.bin, args, {
      cwd: workspaceRoot,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
  }

  const sendOut = (data: Buffer | string) => {
    if (ws.readyState !== 1) return
    const text = typeof data === 'string' ? data : data.toString('utf8')
    ws.send(JSON.stringify({ t: 'output', data: text }))
  }

  child.stdout?.on('data', sendOut)
  child.stderr?.on('data', sendOut)

  child.on('error', (err) => {
    sendOut(`\r\n[terminal error: ${err.message}]\r\n`)
    if (ws.readyState === 1) ws.close(1011, 'Terminal spawn error')
  })

  child.on('exit', (code, signal) => {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ t: 'exit', code, signal }))
      ws.close(1000, 'Shell exited')
    }
  })

  ws.on('message', (raw) => {
    let msg: { t?: string; data?: string; cols?: number; rows?: number }
    try {
      msg = JSON.parse(raw.toString('utf8')) as typeof msg
    } catch {
      return
    }
    if (!child.stdin || child.stdin.destroyed) return
    if (msg.t === 'input' && typeof msg.data === 'string') {
      if (jsonFraming) {
        child.stdin.write(`${JSON.stringify({ t: 'in', d: msg.data })}\n`)
      } else {
        child.stdin.write(msg.data)
      }
    } else if (msg.t === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
      if (jsonFraming) {
        child.stdin.write(`${JSON.stringify({ t: 'resize', c: Math.floor(msg.cols), r: Math.floor(msg.rows) })}\n`)
      }
    }
  })

  const cleanup = () => {
    if (!child.killed) {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (!child.killed) {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }
      }, 1000).unref()
    }
  }

  ws.on('close', cleanup)
  ws.on('error', cleanup)
}
