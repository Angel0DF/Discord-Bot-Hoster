const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const pidusage = require('pidusage');

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const windowsProcessList = "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2} {3}' -f $_.ProcessId,$_.ParentProcessId,$_.WorkingSetSize,([uint64]$_.KernelModeTime + [uint64]$_.UserModeTime) }";
let windowsSnapshot;

function listWindowsProcesses() {
  if (!windowsSnapshot) {
    windowsSnapshot = exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsProcessList], {
      windowsHide: true,
      timeout: 5000,
    }).then(({ stdout }) => ({
      time: Date.now(),
      rows: stdout.trim().split(/\r?\n/).map((line) => line.trim().split(/\s+/).map(Number)),
    })).finally(() => { windowsSnapshot = undefined; });
  }
  return windowsSnapshot;
}

function processTree(rows, rootPid) {
  const children = new Map();
  for (const row of rows) {
    const [pid, parentPid] = row;
    if (pid === parentPid) continue;
    if (!children.has(parentPid)) children.set(parentPid, []);
    children.get(parentPid).push(pid);
  }
  const pids = new Set([rootPid]);
  for (const pid of pids) {
    for (const child of children.get(pid) ?? []) pids.add(child);
  }
  return pids;
}

function createProcessSampler(rootPid) {
  let previous;
  return async () => {
    if (windows) {
      const { time, rows } = await listWindowsProcesses();
      const pids = processTree(rows, rootPid);
      const processes = rows.filter(([pid]) => pids.has(pid));
      if (!processes.some(([pid]) => pid === rootPid)) throw new Error('PID non trovato');

      const totals = new Map(processes.map(([pid, , , cpu]) => [pid, cpu]));
      let cpuDelta = 0;
      for (const [pid, cpu] of totals) {
        cpuDelta += Math.max(0, cpu - (previous?.totals.get(pid) ?? cpu));
      }
      const elapsed = previous ? time - previous.time : 0;
      previous = { time, totals };
      return {
        cpu: elapsed > 0 ? cpuDelta / elapsed / 100 : 0,
        memory: processes.reduce((total, [, , bytes]) => total + bytes, 0),
      };
    }

    // BusyBox ps (Alpine) lists all processes without -e.
    const { stdout } = await exec('ps', ['-e', '-o', 'pid,ppid'], { timeout: 2000 })
      .catch(() => exec('ps', ['-o', 'pid,ppid'], { timeout: 2000 }))
      .catch(() => ({ stdout: '' }));
    const rows = stdout.split(/\r?\n/).map((line) => line.trim().split(/\s+/).map(Number));
    const samples = await Promise.allSettled([...processTree(rows, rootPid)].map((pid) => pidusage(pid)));
    if (samples[0].status === 'rejected') throw samples[0].reason;
    return samples.reduce((total, sample) => {
      if (sample.status === 'fulfilled') {
        total.cpu += sample.value.cpu;
        total.memory += sample.value.memory;
      }
      return total;
    }, { cpu: 0, memory: 0 });
  };
}

module.exports = { createProcessSampler };
