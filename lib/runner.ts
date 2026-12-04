import { createBotRunner } from '../agent/runner';
import { getBotById, getAllBots, saveBots, BOTS_STORAGE_DIR } from './storage';

declare global {
  var __BOT_RUNNER: ReturnType<typeof createBotRunner> | undefined;
}

const runner = global.__BOT_RUNNER ??= createBotRunner({
  listBots: getAllBots,
  saveBots,
  directory: BOTS_STORAGE_DIR,
  label: 'Host Manager',
});

export const {
  addLogListener,
  start: startBot,
  stop: stopBot,
  restart: restartBot,
  startSequence: startBotsInOrder,
  sendInput: sendBotInput,
  clearLogs: clearBotLogs,
  forget: forgetBot,
} = runner;

export function getBotState(botId: string) {
  const config = getBotById(botId);
  return config ? runner.getState(config) : null;
}

export function getAllBotStates() {
  return getAllBots().map(runner.getState);
}

if (process.env.NEXT_PHASE !== 'phase-production-build') {
  runner.scheduleAutoBoot();
}
