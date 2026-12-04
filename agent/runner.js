const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { parseEnv } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');
const { createProcessSampler } = require('./process-metrics');

const windows = process.platform === 'win32';
const STARTUP_GRACE = 180_000;
const STABLE_UPTIME = 60_000;
const emptyStats = () => ({ cpu: null, memory: null, uptime: 0 });

function botEnvironment(config, directory) {
  let disk = {};
  try {
    disk = parseEnv(fs.readFileSync(path.join(directory, '.env'), 'utf8'));
  } catch {}
  return { ...process.env, ...disk, ...config.env, BOT_ID: config.id, NODE_ENV: 'production' };
}

function resolveCommand(config, directory) {
  const custom = config.startCommand?.trim();
  if (custom) {
    if (windows) return { command: custom, args: [], shell: true };
    const [command, ...args] = custom.split(/\s+/);
    return { command, args };
  }
  if (config.runtime === 'java') return { command: 'java', args: ['-jar', config.mainFile || 'Lavalink.jar'] };
  if (config.runtime === 'bun') return { command: 'bun', args: ['run', config.mainFile || 'index.js'] };
  if (config.runtime === 'python') {
    const venv = path.join(directory, '.venv', windows ? 'Scripts/python.exe' : 'bin/python');
    const command = fs.existsSync(venv) ? venv : windows ? 'python' : 'python3';
    return { command, args: [config.mainFile || 'main.py'] };
  }
  return { command: 'node', args: [config.mainFile || 'index.js'] };
}

function lavalinkPort(config, env) {
  if (config.runtime !== 'java' || !/lavalink/i.test(`${config.name} ${config.mainFile}`)) return;
  const commandPort = config.startCommand?.match(/--server\.port=(\d+)/)?.[1];
  const port = Number(env.LAVALINK_HEALTH_PORT ?? commandPort ?? env.SERVER_PORT ?? 2333);
  if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
}

function localLavalink(config, env, servers) {
  const knownBot = /^mbot$/i.test(config.name) || /\/mbot(?:\.git)?\/?$/i.test(config.gitRepo ?? '');
  if (config.runtime === 'java' || (!knownBot && !env.LAVALINK_HOST)) return;
  if (!['127.0.0.1', 'localhost', '::1'].includes(env.LAVALINK_HOST || '127.0.0.1')) return;
  const port = Number(env.LAVALINK_PORT || 2333);
  const matching = servers.filter((server) => server.port === port);
  if (matching.length === 1) return matching[0].config;
}

function signalTree(child, signal) {
  if (!child.pid) return;
  if (windows) {
    execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => {
      if (error && child.exitCode === null && child.signalCode === null) child.kill();
    });
  } else {
    try { process.kill(-child.pid, signal); } catch {}
  }
}

function createBotRunner({ listBots, saveBots, directory, label }) {
  const processes = new Map();
  const listeners = new Map();
  let sequence;
  let autoBootScheduled = false;

  function addLogListener(id, listener) {
    if (!listeners.has(id)) listeners.set(id, new Set());
    const subscriptions = listeners.get(id);
    subscriptions.add(listener);
    return () => {
      subscriptions.delete(listener);
      if (!subscriptions.size) listeners.delete(id);
    };
  }

  function log(id, message) {
    const active = processes.get(id);
    const line = `[${new Date().toLocaleTimeString()}] ${message}`;
    if (active) {
      active.logs.push(line);
      if (active.logs.length > 1000) active.logs.shift();
    }
    for (const listener of listeners.get(id) ?? []) {
      try { listener(line); } catch (error) { console.error('Errore durante l’invio dei log:', error); }
    }
  }

  function getState(config) {
    const active = processes.get(config.id);
    const uptime = active?.startedAt && active.child && !active.exited
      ? Math.floor((Date.now() - active.startedAt) / 1000)
      : 0;
    return {
      id: config.id,
      config,
      status: active?.status ?? 'offline',
      stats: { ...emptyStats(), ...active?.stats, uptime },
      logs: active?.logs ?? [],
      restartsCount: active?.restarts ?? 0,
      lastStarted: active?.startedAt ? new Date(active.startedAt).toISOString() : undefined,
      lastStopped: active?.stoppedAt ? new Date(active.stoppedAt).toISOString() : undefined,
      error: active?.error,
    };
  }

  function setEnabled(id, enabled) {
    const bots = listBots();
    const bot = bots.find((item) => item.id === id);
    if (bot && bot.enabled !== enabled) {
      bot.enabled = enabled;
      saveBots(bots);
    }
  }

  function terminate(active) {
    if (!active.child) return Promise.resolve(true);
    if (active.termination) return active.termination;
    const child = active.child;
    active.termination = new Promise((resolve) => {
      const force = windows ? undefined : setTimeout(() => signalTree(child, 'SIGKILL'), 4000);
      const timeout = setTimeout(() => {
        child.off('close', closed);
        active.termination = undefined;
        resolve(false);
      }, 8000);
      function closed() {
        clearTimeout(force);
        clearTimeout(timeout);
        resolve(true);
      }
      child.once('close', closed);
      signalTree(child, 'SIGTERM');
    });
    return active.termination;
  }

  function onClosed(id, active, code, signal) {
    const failure = active.error || `Processo terminato (codice ${code ?? '—'}, segnale ${signal ?? '—'})`;
    clearTimeout(active.sampleTimer);
    clearTimeout(active.healthTimer);
    active.child = undefined;
    active.termination = undefined;
    active.stats = emptyStats();
    active.stoppedAt = Date.now();
    log(id, `[${label}] ${failure}`);

    if (active.intent !== 'run') {
      active.status = 'offline';
      active.error = undefined;
      return;
    }
    if (active.healthySince && Date.now() - active.healthySince >= STABLE_UPTIME) active.restarts = 0;

    const latest = listBots().find((bot) => bot.id === id);
    const limit = Number.isInteger(latest?.maxRestarts) && latest.maxRestarts > 0 ? latest.maxRestarts : 5;
    const shouldRetry = latest && latest.enabled !== false && latest.autoRestart !== false;
    active.status = code === 0 && !active.error ? 'offline' : 'error';
    active.error = failure;
    if (!shouldRetry) return;
    if (active.restarts >= limit) {
      active.status = 'error';
      active.error = `${failure}. Limite di ${limit} riavvii consecutivi raggiunto.`;
      log(id, `[Auto-Restart] ${active.error}`);
      return;
    }

    const delay = Math.min(15_000, Math.max(1000, Number(latest.restartDelay) || 3000));
    active.status = 'starting';
    log(id, `[Auto-Restart] Tentativo ${active.restarts + 1}/${limit} tra ${delay / 1000}s.`);
    active.retry = setTimeout(() => {
      active.retry = undefined;
      const config = listBots().find((bot) => bot.id === id);
      if (!config || config.enabled === false || config.autoRestart === false) {
        active.status = 'offline';
        return;
      }
      active.restarts++;
      launch(config, active);
    }, delay);
  }

  function monitor(id, active, child, port, password) {
    const sample = createProcessSampler(child.pid);
    let metricError = false;
    async function readMetrics() {
      try {
        const stats = await sample();
        if (active.child !== child || active.exited || active.intent !== 'run') return;
        if (!Number.isFinite(stats.cpu) || !Number.isFinite(stats.memory) || stats.memory <= 0) {
          throw new Error('Campione non disponibile');
        }
        active.stats = { cpu: Math.round(stats.cpu * 10) / 10, memory: stats.memory, pid: child.pid };
        metricError = false;
      } catch {
        if (active.child !== child || active.exited || active.intent !== 'run') return;
        active.stats = { ...emptyStats(), pid: child.pid };
        if (!metricError) log(id, `[${label}] Lettura CPU e RAM non disponibile per il PID ${child.pid}.`);
        metricError = true;
      }
      if (active.healthySince && Date.now() - active.healthySince >= STABLE_UPTIME) active.restarts = 0;
      active.sampleTimer = setTimeout(readMetrics, 3000);
    }
    void readMetrics();
    if (!port) return;

    let failures = 0;
    let ready = false;
    async function checkHealth() {
      let problem;
      try {
        const response = await fetch(`http://127.0.0.1:${port}/version`, {
          headers: password ? { Authorization: password } : undefined,
          redirect: 'error',
          signal: AbortSignal.timeout(2500),
        });
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel();
          if (password) problem = 'Lavalink rifiuta la password del controllo (HTTP ' + response.status + ')';
        } else if (!response.ok) {
          problem = 'HTTP ' + response.status;
          await response.body?.cancel();
        } else if (!/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test((await response.text()).trim())) {
          problem = 'risposta inattesa da /version';
        }
      } catch {
        problem = 'nessuna risposta da /version';
      }
      if (active.child !== child || active.exited || active.intent !== 'run') return;

      if (!problem) {
        if (!ready || failures) log(id, `[Lavalink] Servizio raggiungibile sulla porta ${port}.`);
        if (!active.healthySince) active.healthySince = Date.now();
        ready = true;
        failures = 0;
        active.error = undefined;
        active.status = 'online';
      } else {
        failures++;
        const unavailable = ready ? failures >= 3 : Date.now() - active.startedAt >= STARTUP_GRACE;
        if (unavailable) {
          active.healthySince = undefined;
          const error = `Lavalink non disponibile sulla porta ${port} (${problem}).`;
          if (active.error !== error) log(id, `[Lavalink] ${error}`);
          active.error = error;
          active.status = 'error';
          const config = listBots().find((bot) => bot.id === id);
          if (config && config.enabled !== false && config.autoRestart !== false && !problem.startsWith('Lavalink rifiuta')) {
            void terminate(active).then((stopped) => {
              if (!stopped && active.child === child && active.intent === 'run') {
                log(id, '[Lavalink] Arresto in attesa. Il watchdog riproverà.');
                active.healthTimer = setTimeout(checkHealth, 5000);
              }
            });
            return;
          }
        }
      }
      active.healthTimer = setTimeout(checkHealth, ready ? 5000 : 2000);
    }
    void checkHealth();
  }

  function launch(config, active) {
    const id = config.id;
    Object.assign(active, {
      intent: 'run', status: 'starting', error: undefined, startedAt: undefined,
      healthySince: undefined, stats: emptyStats(), exited: false,
    });

    try {
      const cwd = path.join(directory, id);
      fs.mkdirSync(cwd, { recursive: true });
      const env = botEnvironment(config, cwd);
      const { command, args, shell } = resolveCommand(config, cwd);
      const port = lavalinkPort(config, env);
      const child = spawn(command, args, {
        cwd, env, shell, detached: !windows, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
      active.child = child;
      log(id, `[${label}] Avvio di ${config.name}.`);
      child.stdin.on('error', () => {}); // The process may exit while receiving input.
      child.stdout.on('data', (data) => data.toString().split(/\r?\n/).filter(Boolean).forEach((line) => log(id, line)));
      child.stderr.on('data', (data) => data.toString().split(/\r?\n/).filter(Boolean).forEach((line) => log(id, `⚠️ ${line}`)));
      child.once('spawn', () => {
        if (active.intent !== 'run') return;
        active.startedAt = Date.now();
        active.stats.pid = child.pid;
        log(id, `[${label}] Processo avviato con PID ${child.pid}.`);
        if (!port) {
          active.status = 'online';
          active.healthySince = active.startedAt;
        }
        monitor(id, active, child, port, env.LAVALINK_SERVER_PASSWORD);
      });
      child.on('error', (error) => {
        active.error = error.message;
      });
      child.once('exit', () => {
        active.exited = true;
        // A launcher may exit while its descendants still hold its stdio or service port.
        if (!windows) signalTree(child, 'SIGKILL');
      });
      child.once('close', (code, signal) => onClosed(id, active, code, signal));
      return { success: true, message: 'Avvio in corso' };
    } catch (error) {
      active.error = error.message;
      onClosed(id, active, null, null);
      return { success: false, message: error.message };
    }
  }

  function start(id) {
    const config = listBots().find((bot) => bot.id === id);
    if (!config) return { success: false, message: 'Bot non trovato' };
    const active = processes.get(id) ?? { logs: [], revision: 0 };
    if (active.child || active.intent === 'restart') {
      return { success: false, message: 'Il processo è già in esecuzione o in arresto' };
    }
    processes.set(id, active);
    setEnabled(id, true);
    clearTimeout(active.retry);
    active.retry = undefined;
    active.revision++;
    active.restarts = 0;
    return launch(config, active);
  }

  async function stop(id) {
    if (!listBots().some((bot) => bot.id === id)) return { success: false, message: 'Bot non trovato' };
    setEnabled(id, false);
    const active = processes.get(id) ?? { logs: [], revision: 0 };
    processes.set(id, active);
    active.revision++;
    active.intent = 'stop';
    clearTimeout(active.retry);
    active.retry = undefined;
    active.error = undefined;
    active.status = active.child ? 'stopping' : 'offline';
    log(id, `[${label}] Arresto manuale richiesto.`);
    const stopped = await terminate(active);
    return {
      success: stopped,
      message: stopped ? 'Bot arrestato' : 'Il processo non ha ancora confermato l’arresto',
    };
  }

  async function restart(id) {
    const active = processes.get(id);
    if (!active?.child) return start(id);
    if (active.status === 'stopping') return { success: false, message: 'Arresto già in corso' };
    const revision = ++active.revision;
    active.intent = 'restart';
    active.status = 'stopping';
    log(id, `[${label}] Riavvio manuale richiesto.`);
    const stopped = await terminate(active);
    if (active.revision !== revision) return { success: false, message: 'Riavvio annullato' };
    active.intent = 'stop';
    if (!stopped) return { success: false, message: 'Il processo non ha ancora confermato l’arresto' };
    return start(id);
  }

  async function runSequence(automatic) {
    const ordered = listBots().filter((bot) => !automatic || (bot.enabled !== false && bot.autoRestart !== false))
      .sort((a, b) => (a.bootOrder ?? 999) - (b.bootOrder ?? 999));
    const environments = new Map(ordered.map((bot) => [bot.id, botEnvironment(bot, path.join(directory, bot.id))]));
    const revisions = new Map(ordered.map((bot) => [bot.id, processes.get(bot.id)?.revision ?? 0]));
    const servers = ordered.map((config) => ({ config, port: lavalinkPort(config, environments.get(config.id)) }))
      .filter(({ port }) => port);
    const visited = new Set();
    const unchanged = (id) => (processes.get(id)?.revision ?? 0) === revisions.get(id);
    for (const bot of ordered) {
      if (visited.has(bot.id) || !unchanged(bot.id)) continue;
      const dependency = localLavalink(bot, environments.get(bot.id), servers);
      if (dependency && !visited.has(dependency.id)) {
        await startScheduled(dependency);
      }
      if (dependency) {
        const deadline = Date.now() + STARTUP_GRACE;
        while (unchanged(bot.id) && processes.get(dependency.id)?.status === 'starting' && Date.now() < deadline) {
          await sleep(500);
        }
        if (processes.get(dependency.id)?.status !== 'online') {
          log(dependency.id, `[Avvio] Lavalink non è pronto. Avvio della sequenza per ${bot.name} senza conferma del servizio audio.`);
        }
      }
      await startScheduled(bot);
    }

    async function startScheduled(bot) {
      visited.add(bot.id);
      const delay = Math.min(180, Math.max(0, Number(bot.startDelay) || 0));
      if (delay) await sleep(delay * 1000);
      const latest = listBots().find((item) => item.id === bot.id);
      if (!unchanged(bot.id) || !latest || (automatic && (latest.enabled === false || latest.autoRestart === false))) return;
      if (processes.get(bot.id)?.retry) return;
      const started = start(bot.id);
      if (started.success && !delay) await sleep(1500);
    }
  }

  function startSequence(automatic = false) {
    if (sequence) return { success: false, message: 'Avvio sequenziale già in corso' };
    sequence = runSequence(automatic).catch((error) => console.error('Errore avvio sequenziale:', error))
      .finally(() => { sequence = undefined; });
    return { success: true, message: 'Avvio sequenziale in corso' };
  }

  return {
    addLogListener, log, getState, start, stop, restart, startSequence,
    scheduleAutoBoot() {
      if (autoBootScheduled) return;
      autoBootScheduled = true;
      setTimeout(() => startSequence(true), 1500);
    },
    clearLogs(id) {
      const active = processes.get(id);
      if (active) active.logs = [];
    },
    sendInput(id, input) {
      const active = processes.get(id);
      if (active?.status !== 'online' || !active.child?.stdin.writable) return false;
      active.child.stdin.write(input + '\n');
      log(id, `⌨️ > ${input}`);
      return true;
    },
    forget(id) {
      processes.delete(id);
    },
  };
}

module.exports = { createBotRunner };
