require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');
const { createBotRunner } = require('./runner');
let AdmZip;
try { AdmZip = require('adm-zip'); } catch {}

const app = express();
const PORT = process.env.PORT || 4000;
const SECRET_KEY = process.env.AGENT_SECRET_KEY || 'proxmox_discord_secret_2026';

const DATA_DIR = path.join(__dirname, 'data');
const BOTS_DIR = path.join(DATA_DIR, 'bots');
const BOTS_FILE = path.join(DATA_DIR, 'bots.json');

// Ensure directories
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(BOTS_DIR)) fs.mkdirSync(BOTS_DIR, { recursive: true });
if (!fs.existsSync(BOTS_FILE)) fs.writeFileSync(BOTS_FILE, JSON.stringify([], null, 2));

// CORS and Preflight handling
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, x-agent-secret');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '150mb' }));
app.use(express.urlencoded({ limit: '150mb', extended: true }));

// Middleware for authentication
app.use((req, res, next) => {
  // Allow OPTIONS preflight and health ping without auth
  if (req.method === 'OPTIONS') return next();
  if (req.path === '/api/health' || req.path.endsWith('/webhook')) return next();

  const authHeader = req.headers['authorization'] || req.headers['x-agent-secret'];
  const querySecret = req.query.secret;

  const provided = authHeader ? authHeader.replace(/^Bearer\s+/i, '') : querySecret;

  if (SECRET_KEY && provided !== SECRET_KEY) {
    return res.status(401).json({ success: false, error: 'Accesso non autorizzato. Secret Key non valida.' });
  }
  next();
});

// Storage helpers
function getBots() {
  try {
    return JSON.parse(fs.readFileSync(BOTS_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveBots(bots) {
  fs.writeFileSync(BOTS_FILE, JSON.stringify(bots, null, 2));
}

const runner = createBotRunner({
  listBots: getBots,
  saveBots,
  directory: BOTS_DIR,
  label: 'Proxmox Agent',
});
const { log: broadcastLog, restart: restartBotProcess } = runner;

// System stats calculation
let prevCpus = os.cpus();
function getCpuUsage() {
  const currentCpus = os.cpus();
  let idleDiff = 0, totalDiff = 0;
  for (let i = 0; i < currentCpus.length; i++) {
    const prev = prevCpus[i]?.times || { idle: 0, user: 0, nice: 0, sys: 0, irq: 0 };
    const curr = currentCpus[i].times;
    idleDiff += curr.idle - prev.idle;
    totalDiff += (curr.user + curr.nice + curr.sys + curr.idle + curr.irq) - (prev.user + prev.nice + prev.sys + prev.idle + prev.irq);
  }
  prevCpus = currentCpus;
  if (totalDiff === 0) return 0;
  return Math.max(0, Math.min(100, Math.round((100 - (100 * idleDiff) / totalDiff) * 10) / 10));
}

// REST Endpoints
app.get('/api/health', (req, res) => {
  res.json({ success: true, status: 'ok', hostname: os.hostname(), uptime: os.uptime() });
});

app.get('/api/system', (req, res) => {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  res.json({
    success: true,
    stats: {
      hostname: os.hostname(),
      platform: `${os.platform()} (${os.release()})`,
      uptime: Math.floor(os.uptime()),
      cpuModel: os.cpus()[0]?.model || 'Unknown',
      cpuCores: os.cpus().length,
      cpuUsage: getCpuUsage(),
      totalMem,
      freeMem,
      usedMem,
      memUsagePercent: Math.round((usedMem / totalMem) * 1000) / 10,
      nodeVersion: process.version,
      isProxmoxGuest: true,
    },
  });
});

app.get('/api/bots', (req, res) => {
  const states = getBots().map(runner.getState);
  res.json({ success: true, bots: states });
});

// Git Helper Utilities
function getBotGitStatus(botId) {
  const botDir = path.join(BOTS_DIR, botId);
  const gitDir = path.join(botDir, '.git');
  const bots = getBots();
  const bot = bots.find((b) => b.id === botId);

  if (!fs.existsSync(gitDir)) {
    return {
      isGit: false,
      synced: false,
      repoUrl: bot?.gitRepo || undefined,
      branch: bot?.gitBranch || 'main',
    };
  }

  try {
    let branch = bot?.gitBranch || 'main';
    try {
      const bOut = execSync('git rev-parse --abbrev-ref HEAD', { cwd: botDir, stdio: 'pipe' }).toString().trim();
      if (bOut && bOut !== 'HEAD') branch = bOut;
    } catch {}

    const localCommit = execSync('git rev-parse HEAD', { cwd: botDir, stdio: 'pipe' }).toString().trim();
    const localCommitShort = localCommit.substring(0, 7);
    let localMessage = '';
    try {
      localMessage = execSync('git log -1 --format=%s', { cwd: botDir, stdio: 'pipe' }).toString().trim();
    } catch {}

    let repoUrl = bot?.gitRepo || '';
    try {
      const gitRemoteUrl = execSync('git config --get remote.origin.url', { cwd: botDir, stdio: 'pipe' }).toString().trim();
      if (gitRemoteUrl) repoUrl = gitRemoteUrl;
    } catch {}

    let remoteCommit = localCommit;
    let remoteCommitShort = localCommitShort;
    let synced = true;

    if (repoUrl) {
      try {
        const lsRemoteOutput = execSync(`git ls-remote origin refs/heads/${branch}`, { cwd: botDir, stdio: 'pipe', timeout: 6000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).toString().trim();
        if (lsRemoteOutput) {
          const parts = lsRemoteOutput.split(/\s+/);
          if (parts[0]) {
            remoteCommit = parts[0];
            remoteCommitShort = remoteCommit.substring(0, 7);
            synced = (localCommit === remoteCommit);
          }
        }
      } catch (remoteErr) {
        // Fall back to local check if remote query is slow/offline
      }
    }

    return {
      isGit: true,
      synced,
      branch,
      repoUrl,
      localCommit,
      localCommitShort,
      localMessage,
      remoteCommit,
      remoteCommitShort,
      behindCount: synced ? 0 : 1,
      lastChecked: new Date().toISOString(),
    };
  } catch (err) {
    return {
      isGit: true,
      synced: false,
      error: err.message,
    };
  }
}

async function performGitPull(botId, overrideToken) {
  const botDir = path.join(BOTS_DIR, botId);
  const config = getBots().find((bot) => bot.id === botId);
  const status = config && runner.getState(config).status;
  const wasOnline = status === 'online' || status === 'starting';

  broadcastLog(botId, `🔄 [GitHub Sync] Inizio sincronizzazione con repository...`);

  try {
    const botConfig = config;
    const branch = botConfig?.gitBranch || 'main';
    const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

    // If an updated/valid token is provided, update remote origin URL automatically
    if (overrideToken && typeof overrideToken === 'string' && overrideToken.trim().length > 10) {
      try {
        const curRemote = execSync('git remote get-url origin', { cwd: botDir, stdio: 'pipe' }).toString().trim();
        let updatedRemote = curRemote;
        const cleanTok = overrideToken.trim();
        if (curRemote.includes('@github.com/')) {
          updatedRemote = curRemote.replace(/https:\/\/[^@]+@github\.com\//, `https://${cleanTok}@github.com/`);
        } else if (curRemote.startsWith('https://github.com/')) {
          updatedRemote = curRemote.replace('https://github.com/', `https://${cleanTok}@github.com/`);
        }
        if (updatedRemote !== curRemote) {
          execSync(`git remote set-url origin "${updatedRemote}"`, { cwd: botDir, stdio: 'pipe', env: gitEnv });
          broadcastLog(botId, `🔑 [GitHub Sync] Token di autenticazione GitHub aggiornato nel repository.`);
          if (botConfig && botConfig.gitRepo && botConfig.gitRepo.includes('@github.com/')) {
            botConfig.gitRepo = botConfig.gitRepo.replace(/https:\/\/[^@]+@github\.com\//, `https://${cleanTok}@github.com/`);
            saveBots(bots);
          }
        }
      } catch (tokErr) {
        // Non-fatal
      }
    }

    // Step 1: Discard local modifications to tracked files (like package-lock.json modified by npm install)
    try {
      execSync('git reset --hard HEAD', { cwd: botDir, stdio: 'pipe', timeout: 15000, env: gitEnv });
    } catch {}

    // Step 2: Fetch latest updates from remote origin
    execSync(`git fetch origin ${branch}`, { cwd: botDir, stdio: 'pipe', timeout: 30000, env: gitEnv });

    // Step 3: Hard reset to remote branch to guarantee clean sync without merge conflicts
    execSync(`git reset --hard origin/${branch}`, { cwd: botDir, stdio: 'pipe', timeout: 30000, env: gitEnv });

    let pullOutput = '';
    try {
      pullOutput = execSync('git log -1 --format="%h - %s"', { cwd: botDir, stdio: 'pipe' }).toString().trim();
    } catch {
      pullOutput = 'Sincronizzato con successo';
    }
    broadcastLog(botId, `📥 [Git Pull] Aggiornato al commit: ${pullOutput}`);

    // Auto-install dependencies if package.json or requirements.txt exists
    if (fs.existsSync(path.join(botDir, 'package.json'))) {
      broadcastLog(botId, `📦 [GitHub Sync] Installazione dipendenze Node.js (npm install)...`);
      try {
        execSync('npm install --prefer-offline --no-audit --no-fund', { cwd: botDir, stdio: 'pipe', timeout: 60000 });
        broadcastLog(botId, `✅ [GitHub Sync] Dipendenze npm aggiornate.`);
      } catch (npmErr) {
        broadcastLog(botId, `⚠️ [GitHub Sync] Avviso npm install: ${npmErr.message}`);
      }
    } else if (fs.existsSync(path.join(botDir, 'requirements.txt'))) {
      broadcastLog(botId, `📦 [GitHub Sync] Installazione dipendenze Python (pip install)...`);
      try {
        execSync('pip3 install -r requirements.txt', { cwd: botDir, stdio: 'pipe', timeout: 60000 });
        broadcastLog(botId, `✅ [GitHub Sync] Dipendenze Python aggiornate.`);
      } catch (pipErr) {
        broadcastLog(botId, `⚠️ [GitHub Sync] Avviso pip install: ${pipErr.message}`);
      }
    }

    const shouldRestart = wasOnline || (botConfig && botConfig.enabled !== false && botConfig.autoRestart !== false);

    if (shouldRestart) {
      broadcastLog(botId, `⚡ [GitHub Sync] Riavvio immediato del bot con il nuovo codice...`);
      const restarted = await restartBotProcess(botId);
      if (!restarted.success) {
        return { success: false, error: `Repository aggiornato. ${restarted.message}` };
      }
    } else {
      broadcastLog(botId, `ℹ️ [GitHub Sync] Codice aggiornato. Il bot è attualmente offline.`);
    }

    const updatedStatus = getBotGitStatus(botId);
    return { success: true, message: 'Repository sincronizzato con successo', gitStatus: updatedStatus };
  } catch (err) {
    let friendlyError = err.message;
    if (
      friendlyError.includes('could not read Password') ||
      friendlyError.includes('Authentication failed') ||
      friendlyError.includes('terminal prompts disabled') ||
      friendlyError.includes('Invalid username or password')
    ) {
      friendlyError = "Token GitHub scaduto o non valido! Genera un nuovo Token (Classic) con permesso 'repo' su GitHub e ricollega il tuo account nella dashboard.";
    }
    broadcastLog(botId, `❌ [GitHub Sync] Errore durante git pull: ${friendlyError}`);
    return { success: false, error: friendlyError };
  }
}

function performGitClone(botId, repoUrl, branch = 'main') {
  const botDir = path.join(BOTS_DIR, botId);
  fs.mkdirSync(botDir, { recursive: true });

  broadcastLog(botId, `🔄 [GitHub Clone] Clonazione da ${repoUrl} (branch: ${branch})...`);

  try {
    // If directory already has files or .git, remove existing contents
    const existing = fs.readdirSync(botDir);
    if (existing.length > 0) {
      for (const item of existing) {
        fs.rmSync(path.join(botDir, item), { recursive: true, force: true });
      }
    }

    const cloneCmd = `git clone -b ${branch} --single-branch "${repoUrl}" "${botDir}"`;
    execSync(cloneCmd, { stdio: 'pipe', timeout: 60000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    broadcastLog(botId, `✅ [GitHub Clone] Repository clonato con successo!`);

    // Install dependencies
    if (fs.existsSync(path.join(botDir, 'package.json'))) {
      broadcastLog(botId, `📦 [GitHub Clone] Installazione dipendenze iniziali npm...`);
      try {
        execSync('npm install --prefer-offline --no-audit --no-fund', { cwd: botDir, stdio: 'pipe', timeout: 60000 });
        broadcastLog(botId, `✅ [GitHub Clone] Dipendenze npm installate.`);
      } catch (npmErr) {
        broadcastLog(botId, `⚠️ [GitHub Clone] Avviso npm install: ${npmErr.message}`);
      }
    } else if (fs.existsSync(path.join(botDir, 'requirements.txt'))) {
      broadcastLog(botId, `📦 [GitHub Clone] Installazione dipendenze Python...`);
      try {
        execSync('pip3 install -r requirements.txt', { cwd: botDir, stdio: 'pipe', timeout: 60000 });
        broadcastLog(botId, `✅ [GitHub Clone] Dipendenze Python installate.`);
      } catch (pipErr) {
        broadcastLog(botId, `⚠️ [GitHub Clone] Avviso pip install: ${pipErr.message}`);
      }
    }

    // Update bot config with repo URL
    const bots = getBots();
    const bIndex = bots.findIndex((b) => b.id === botId);
    if (bIndex !== -1) {
      bots[bIndex].gitRepo = repoUrl;
      bots[bIndex].gitBranch = branch;
      saveBots(bots);
    }

    const gitStatus = getBotGitStatus(botId);
    return { success: true, message: 'Clonazione completata', gitStatus };
  } catch (err) {
    let friendlyError = err.message;
    if (friendlyError.includes('could not read Password') || friendlyError.includes('Authentication failed') || friendlyError.includes('terminal prompts disabled') || friendlyError.includes('Invalid username or password')) {
      friendlyError = "Token GitHub scaduto o non valido! Genera un nuovo Token (Classic) con permesso 'repo' su GitHub e ricollega il tuo account nella dashboard.";
    }
    broadcastLog(botId, `❌ [GitHub Clone] Errore clonazione: ${friendlyError}`);
    return { success: false, error: friendlyError };
  }
}

app.get('/api/bots/:id', (req, res) => {
  const { id } = req.params;
  const bots = getBots();
  const bot = bots.find((b) => b.id === id);
  if (!bot) return res.status(404).json({ success: false, error: 'Bot non trovato' });

  const state = { ...runner.getState(bot), gitStatus: getBotGitStatus(id) };
  res.json({ success: true, bot: state });
});

app.post('/api/bots', (req, res) => {
  const { name, runtime = 'nodejs', mainFile, description, env, templateFiles } = req.body;
  if (!name) return res.status(400).json({ success: false, error: 'Nome obbligatorio' });

  const id = 'bot_' + Math.random().toString(36).substring(2, 9);
  const now = new Date().toISOString();
  const botDir = path.join(BOTS_DIR, id);
  fs.mkdirSync(botDir, { recursive: true });

  // Write template files if provided
  if (Array.isArray(templateFiles)) {
    for (const f of templateFiles) {
      const target = path.join(botDir, f.name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, f.content || '');
    }
  }

  const config = {
    id,
    name: name.trim(),
    description: description || '',
    runtime,
    mainFile: mainFile || (runtime === 'python' ? 'main.py' : 'index.js'),
    env: env || {},
    autoRestart: true,
    maxRestarts: 5,
    restartDelay: 3000,
    createdAt: now,
    updatedAt: now,
  };

  const bots = getBots();
  bots.push(config);
  saveBots(bots);

  res.json({ success: true, bot: config });
});

app.put('/api/bots/:id', (req, res) => {
  const { id } = req.params;
  const bots = getBots();
  const index = bots.findIndex((b) => b.id === id);
  if (index === -1) return res.status(404).json({ success: false, error: 'Bot non trovato' });

  const updated = { ...bots[index], ...req.body, id, updatedAt: new Date().toISOString() };
  bots[index] = updated;
  saveBots(bots);

  if (req.body.gitRepo) {
    const botDir = path.join(BOTS_DIR, id);
    if (fs.existsSync(path.join(botDir, '.git'))) {
      try {
        execSync(`git remote set-url origin "${req.body.gitRepo}"`, {
          cwd: botDir,
          stdio: 'pipe',
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        });
      } catch (err) {
        console.error(`Failed to update git remote url for bot ${id}:`, err.message);
      }
    }
  }

  res.json({ success: true, bot: updated });
});

app.delete('/api/bots/:id', async (req, res, next) => {
  const { id } = req.params;
  try {
    const stopped = await runner.stop(id);
    if (!stopped.success) return res.status(409).json({ success: false, error: stopped.message });
    const botDir = path.join(BOTS_DIR, id);
    if (fs.existsSync(botDir)) fs.rmSync(botDir, { recursive: true, force: true });
    saveBots(getBots().filter((bot) => bot.id !== id));
    runner.forget(id);
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

app.post('/api/bots/reorder', (req, res) => {
  const { orders } = req.body;
  if (!Array.isArray(orders)) return res.status(400).json({ success: false, error: 'Formato ordini non valido' });

  const bots = getBots();
  for (const item of orders) {
    const b = bots.find((x) => x.id === item.id);
    if (b) {
      if (typeof item.bootOrder === 'number') b.bootOrder = item.bootOrder;
      if (typeof item.startDelay === 'number') b.startDelay = item.startDelay;
      b.updatedAt = new Date().toISOString();
    }
  }
  saveBots(bots);
  res.json({ success: true, message: 'Ordine di avvio salvato con successo' });
});

app.post('/api/bots/start-all-in-order', (req, res) => res.json(runner.startSequence()));

app.post('/api/bots/:id/power', async (req, res, next) => {
  const { id } = req.params;
  const { action } = req.body;
  try {
    if (action === 'start') return res.json(runner.start(id));
    if (action === 'stop') return res.json(await runner.stop(id));
    if (action === 'restart') return res.json(await runner.restart(id));
    res.status(400).json({ success: false, error: 'Azione non valida' });
  } catch (error) {
    next(error);
  }
});

// Git & Webhook Endpoints
app.get('/api/bots/:id/git/status', (req, res) => {
  const { id } = req.params;
  const status = getBotGitStatus(id);
  res.json({ success: true, gitStatus: status });
});

app.post('/api/bots/:id/git/pull', async (req, res, next) => {
  const { id } = req.params;
  const token = req.body?.token;
  try {
    res.json(await performGitPull(id, token));
  } catch (error) {
    next(error);
  }
});

app.post('/api/bots/:id/git/clone', (req, res) => {
  const { id } = req.params;
  const { repoUrl, branch = 'main' } = req.body;
  if (!repoUrl) return res.status(400).json({ success: false, error: 'URL del repository obbligatorio' });

  const result = performGitClone(id, repoUrl, branch);
  res.json(result);
});

// Universal and Bot-specific Webhook Handler
async function handleGitHubWebhook(req, res, targetBotId) {
  const bots = getBots();
  const event = req.headers['x-github-event'] || 'push';
  const ref = req.body?.ref || '';
  const repoFullName = req.body?.repository?.full_name || '';
  const repoCloneUrl = req.body?.repository?.clone_url || '';
  const repoName = req.body?.repository?.name || '';

  // Find matching bots (either by specific botId, or matching repo URL/name)
  let matchingBots = [];
  if (targetBotId) {
    const directBot = bots.find((b) => b.id === targetBotId);
    if (directBot) matchingBots.push(directBot);
  }

  if (matchingBots.length === 0 && (repoFullName || repoName)) {
    matchingBots = bots.filter((b) => {
      if (!b.gitRepo) return false;
      const cleanUrl = b.gitRepo.toLowerCase();
      return (
        (repoFullName && cleanUrl.includes(repoFullName.toLowerCase())) ||
        (repoCloneUrl && cleanUrl.includes(repoCloneUrl.toLowerCase())) ||
        (repoName && cleanUrl.endsWith(`/${repoName.toLowerCase()}.git`)) ||
        (repoName && cleanUrl.endsWith(`/${repoName.toLowerCase()}`))
      );
    });
  }

  if (matchingBots.length === 0) {
    console.log(`[GitHub Webhook] Nessun bot corrispondente trovato per repository: ${repoFullName || targetBotId}`);
    return res.json({ success: true, message: 'Nessun bot configurato per questo repository' });
  }

  const results = [];
  for (const bot of matchingBots) {
    const expectedBranch = bot.gitBranch || 'main';
    broadcastLog(bot.id, `🪝 [GitHub Webhook] Ricevuto push per ${repoFullName || bot.name} (ref: ${ref || 'default'})`);

    if (ref && !ref.endsWith(`/${expectedBranch}`)) {
      broadcastLog(bot.id, `ℹ️ [GitHub Webhook] Push ignorato (branch ${ref} non corrisponde a ${expectedBranch})`);
      continue;
    }

    const pullResult = await performGitPull(bot.id);
    results.push({ botId: bot.id, botName: bot.name, result: pullResult });
  }

  res.json({ success: true, deployed: true, count: matchingBots.length, results });
}

app.post('/api/bots/:id/webhook', (req, res, next) => {
  handleGitHubWebhook(req, res, req.params.id).catch(next);
});

app.post('/api/github/webhook', (req, res, next) => {
  handleGitHubWebhook(req, res, null).catch(next);
});

app.get('/api/bots/:id/logs', (req, res) => {
  const { id } = req.params;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');

  const config = getBots().find((bot) => bot.id === id);
  const logs = config ? runner.getState(config).logs : [];
  res.write(`data: ${JSON.stringify({ type: 'history', logs })}\n\n`);
  const removeListener = runner.addLogListener(id, (line) => {
    res.write(`data: ${JSON.stringify({ type: 'log', log: line })}\n\n`);
  });

  const pingInterval = setInterval(() => res.write(': ping\n\n'), 15000);

  req.on('close', () => {
    clearInterval(pingInterval);
    removeListener();
  });
});

app.post('/api/bots/:id/logs', (req, res) => {
  const { id } = req.params;
  const { input, action } = req.body;
  if (action === 'clear') {
    runner.clearLogs(id);
    return res.json({ success: true });
  }

  if (typeof input === 'string') {
    return res.json({ success: runner.sendInput(id, input) });
  }

  res.status(400).json({ success: false });
});

app.get('/api/bots/:id/files', (req, res) => {
  const { id } = req.params;
  const subPath = req.query.path || '';
  const isContent = req.query.content === 'true';
  const target = path.join(BOTS_DIR, id, subPath);

  if (!fs.existsSync(target)) return res.status(404).json({ success: false, error: 'Non trovato' });
  const stat = fs.statSync(target);

  if (isContent) {
    return res.json({ success: true, content: fs.readFileSync(target, 'utf8') });
  }

  if (stat.isDirectory()) {
    const items = fs.readdirSync(target).map((name) => {
      const itemPath = path.join(target, name);
      const s = fs.statSync(itemPath);
      return {
        name,
        path: path.relative(path.join(BOTS_DIR, id), itemPath).replace(/\\/g, '/'),
        isDirectory: s.isDirectory(),
        size: s.size,
      };
    });
    return res.json({ success: true, files: items });
  }

  res.json({ success: true, content: fs.readFileSync(target, 'utf8'), isFile: true });
});

app.post('/api/bots/:id/files', (req, res) => {
  const { id } = req.params;
  const { path: filePath, content, isDirectory, action, encoding, isBinary, deleteAfter } = req.body;
  const botDir = path.join(BOTS_DIR, id);
  const target = path.join(botDir, filePath);

  if (action === 'delete') {
    if (fs.existsSync(target)) {
      if (fs.statSync(target).isDirectory()) fs.rmSync(target, { recursive: true, force: true });
      else fs.unlinkSync(target);
      return res.json({ success: true });
    }
    return res.status(404).json({ success: false });
  }

  if (action === 'unzip') {
    if (!fs.existsSync(target)) {
      return res.status(404).json({ success: false, error: 'Archivio non trovato: ' + filePath });
    }
    const destDir = path.dirname(target);
    try {
      const ext = path.extname(target).toLowerCase();
      let extracted = false;
      let lastErr = null;

      // 1. Try AdmZip for zip files
      if (ext === '.zip' && AdmZip) {
        try {
          const zip = new AdmZip(target);
          zip.extractAllTo(destDir, true);
          extracted = true;
        } catch (err) {
          lastErr = err;
        }
      }

      // 2. Try native system extraction tools (7z, unzip, tar, unrar)
      if (!extracted) {
        if (ext === '.zip') {
          try {
            execSync(`unzip -o "${target}" -d "${destDir}"`, { stdio: 'pipe' });
            extracted = true;
          } catch (e1) {
            try {
              execSync(`7z x -y "${target}" -o"${destDir}"`, { stdio: 'pipe' });
              extracted = true;
            } catch (e2) {
              lastErr = e2;
            }
          }
        } else if (ext === '.rar') {
          try {
            execSync(`7z x -y "${target}" -o"${destDir}"`, { stdio: 'pipe' });
            extracted = true;
          } catch (e1) {
            try {
              execSync(`unrar x -o+ "${target}" "${destDir}"`, { stdio: 'pipe' });
              extracted = true;
            } catch (e2) {
              try {
                execSync(`unrar-free -x "${target}" "${destDir}"`, { stdio: 'pipe' });
                extracted = true;
              } catch (e3) {
                lastErr = e3;
              }
            }
          }
        } else if (ext === '.tar' || ext === '.gz' || ext === '.tgz' || ext === '.bz2') {
          try {
            execSync(`tar -xf "${target}" -C "${destDir}"`, { stdio: 'pipe' });
            extracted = true;
          } catch (e) {
            lastErr = e;
          }
        } else {
          try {
            execSync(`7z x -y "${target}" -o"${destDir}"`, { stdio: 'pipe' });
            extracted = true;
          } catch (e) {
            lastErr = e;
          }
        }
      }

      if (!extracted && lastErr) {
        throw lastErr;
      }

      if (deleteAfter === true) {
        try { fs.unlinkSync(target); } catch {}
      }
      return res.json({ success: true, message: 'Archivio decompresso con successo' });
    } catch (err) {
      console.error('Extraction error:', err);
      return res.status(500).json({ success: false, error: 'Errore estrazione: ' + (err.message || 'Installa p7zip-full o unzip sul server') });
    }
  }

  if (isDirectory) {
    fs.mkdirSync(target, { recursive: true });
    return res.json({ success: true });
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (isBinary || encoding === 'base64') {
    const buffer = Buffer.from(content, 'base64');
    fs.writeFileSync(target, buffer);
  } else {
    fs.writeFileSync(target, content ?? '', 'utf8');
  }
  res.json({ success: true });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 [Proxmox Bot Hoster Agent] In ascolto sulla porta ${PORT}`);
  console.log(`🔑 Secret Key configurata: ${SECRET_KEY ? 'Presente' : 'Disabilitata'}`);

  runner.scheduleAutoBoot();
});
