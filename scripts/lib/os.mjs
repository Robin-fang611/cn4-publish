/**
 * 操作系统差异集中在这里：进程、空闲检测、本地通知。
 * 主流程（macOS/Linux/Windows）都要能跑；做不到的能力降级，不抛。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { isLinux, isMac, isWindows } from './paths.mjs';

/** 进程列表：[{pid, command}]。 */
export function listProcesses() {
  try {
    if (isWindows) {
      const out = execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress'],
        { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const data = JSON.parse(out || '[]');
      const rows = Array.isArray(data) ? data : [data];
      return rows
        .filter((row) => row && row.ProcessId)
        .map((row) => ({ pid: Number(row.ProcessId), command: String(row.CommandLine || '') }));
    }
    const out = execFileSync('ps', ['-axo', 'pid,command'], { encoding: 'utf8', timeout: 10000 });
    return out
      .split('\n')
      .slice(1)
      .map((line) => {
        const match = /^\s*(\d+)\s+(.*)$/.exec(line);
        return match ? { pid: Number(match[1]), command: match[2] } : null;
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** 杀进程；Windows 用 taskkill（SIGTERM 在 Windows 上不可靠）。 */
export function killProcess(pid, signal = 'SIGTERM') {
  if (!Number.isFinite(pid)) return false;
  try {
    if (isWindows) {
      const result = spawnSync('taskkill', ['/PID', String(pid), '/F'], { timeout: 15000, stdio: 'ignore' });
      return result.status === 0;
    }
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

export function pidAlive(pid) {
  if (!Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 键盘鼠标空闲秒数。Windows/Linux 没有稳定实现时返回 0（不跳过巡检）。 */
export function idleSeconds() {
  if (!isMac) return 0;
  try {
    const out = execFileSync('ioreg', ['-c', 'IOHIDSystem'], { encoding: 'utf8', timeout: 8000 });
    const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(out);
    return match ? Number(match[1]) / 1e9 : 0;
  } catch {
    return 0;
  }
}

/** 本地通知；失败静默。 */
export function notifyLocal(title, text) {
  try {
    if (isMac) {
      execFileSync('osascript', ['-e', `display notification ${JSON.stringify(text)} with title ${JSON.stringify(title)}`], { timeout: 5000, stdio: 'ignore' });
      return true;
    }
    if (isLinux) {
      const result = spawnSync('notify-send', [title, text], { timeout: 5000, stdio: 'ignore' });
      return result.status === 0;
    }
    // Windows 不引入第三方 toast 库，保持静默；报告仍在文件里
    return false;
  } catch {
    return false;
  }
}

/** 打开一个可见窗口只用于扫码登录：Windows 需要 start，macOS/Linux 直接 spawn。 */
export function openPathHint() {
  return isWindows ? 'Windows 任务栏' : isMac ? 'Dock' : '桌面';
}
