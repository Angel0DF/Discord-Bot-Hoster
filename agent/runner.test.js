const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const { createBotRunner } = require('./runner');

async function eventually(read, predicate, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  let value;
  do {
    value = read();
    if (predicate(value)) return value;
    await sleep(50);
  } while (Date.now() < deadline);
  assert.fail(`Stato inatteso: ${JSON.stringify(value)}`);
}

async function fixture(t, bots, scripts) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-runner-test-'));
  const runner = createBotRunner({
    listBots: () => structuredClone(bots),
    saveBots: (updated) => { bots = updated; },
    directory,
    label: 'Test',
  });
  t.after(async () => {
    await Promise.all(bots.map(({ id }) => runner.stop(id)));
    await fs.rm(directory, { recursive: true, force: true });
  });
  for (const [id, script] of Object.entries(scripts)) {
    const cwd = path.join(directory, id);
    await fs.mkdir(cwd);
    await fs.writeFile(path.join(cwd, 'index.js'), script);
  }
  return { runner, directory, state: (id) => runner.getState(bots.find((bot) => bot.id === id)) };
}

test('riparte dopo un crash e si può annullare un riavvio in attesa', { timeout: 20_000 }, async (t) => {
  const bots = [
    { id: 'recover', name: 'Recover', maxRestarts: 2, restartDelay: 1000 },
    { id: 'cancel', name: 'Cancel', enabled: false, restartDelay: 1000 },
  ];
  const { runner, state } = await fixture(t, bots, {
    recover: `const fs = require('node:fs');
      if (!fs.existsSync('started')) { fs.writeFileSync('started', ''); process.exit(1); }
      setInterval(() => {}, 1000);`,
    cancel: 'process.exit(1);',
  });

  assert.equal(runner.start('recover').success, true);
  const recovered = await eventually(() => state('recover'), (bot) => bot.status === 'online' && bot.restartsCount === 1);
  assert.equal(runner.start('cancel').success, true);
  await eventually(() => state('cancel'), (bot) => bot.status === 'starting' && !!bot.error);
  assert.equal((await runner.stop('cancel')).success, true);
  const cancelled = await eventually(() => state('cancel'), (bot) => bot.status === 'offline');
  await sleep(1200);
  assert.equal(state('cancel').lastStarted, cancelled.lastStarted);

  assert.equal((await runner.restart('recover')).success, true);
  const restarted = await eventually(() => state('recover'), (bot) => bot.status === 'online');
  assert.notEqual(restarted.stats.pid, recovered.stats.pid);
  assert.equal(restarted.restartsCount, 0);
});

test('rispetta il limite dei crash consecutivi', { timeout: 12_000 }, async (t) => {
  const { runner, state } = await fixture(t, [
    { id: 'crash', name: 'Crash', maxRestarts: 1, restartDelay: 1000 },
  ], { crash: 'process.exit(2);' });
  runner.start('crash');
  const failed = await eventually(() => state('crash'), (bot) => bot.status === 'error');
  assert.equal(failed.restartsCount, 1);
  assert.match(failed.error, /codice 2.*Limite di 1 riavvii/);
});

test('attende Lavalink anche con MBOT al primo posto e legge la RAM del processo', { timeout: 35_000 }, async (t) => {
  const socket = net.createServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));

  const { runner, directory, state } = await fixture(t, [
    { id: 'mbot', name: 'MBOT', bootOrder: 1, runtime: 'nodejs', env: { LAVALINK_PORT: String(port), LAVALINK_HOST: '127.0.0.1' } },
    { id: 'audio', name: 'Lavalink', bootOrder: 2, runtime: 'java', startCommand: 'node index.js',
      restartDelay: 1000, env: { LAVALINK_HEALTH_PORT: String(port), LAVALINK_SERVER_PASSWORD: 'fixture' } },
  ], {
    mbot: `fetch('http://127.0.0.1:${port}/version', { headers: { Authorization: 'fixture' } })
      .then(async (response) => {
        if (!response.ok) process.exit(1);
        console.log('audio raggiunto');
        setInterval(() => {}, 1000);
      }).catch(() => process.exit(1));`,
    audio: `const fs = require('node:fs');
      const { createServer } = require('node:http');
      setTimeout(() => createServer((req, res) => {
        if (fs.existsSync('hang')) return;
        if (req.headers.authorization !== 'fixture') { res.writeHead(401).end(); return; }
        res.end('4.2.2');
      }).listen(${port}, '127.0.0.1'), 1200);`,
  });

  runner.startSequence();
  await eventually(() => state('audio'), (bot) => bot.status === 'starting' && bot.stats.uptime > 0);
  assert.equal(state('mbot').status, 'offline');
  const mbot = await eventually(() => state('mbot'), (bot) => bot.logs.some((line) => line.includes('audio raggiunto')));
  const audio = await eventually(() => state('audio'), (bot) => bot.status === 'online' && bot.stats.memory > 10 * 1024 ** 2);
  assert.ok(audio.stats.uptime > 0);

  const hang = path.join(directory, 'audio', 'hang');
  await fs.writeFile(hang, '');
  await eventually(() => state('audio'), (bot) => bot.status === 'starting' && !!bot.error, 27_000);
  await fs.unlink(hang);
  const recovered = await eventually(() => state('audio'), (bot) => bot.status === 'online');
  assert.notEqual(recovered.stats.pid, audio.stats.pid);
  assert.equal(state('mbot').stats.pid, mbot.stats.pid);
});
