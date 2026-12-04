import type { BotConfig, BotState } from '../lib/types';

type Result = { success: boolean; message: string };

export function createBotRunner(options: {
  listBots: () => BotConfig[];
  saveBots: (bots: BotConfig[]) => void;
  directory: string;
  label: string;
}): {
  addLogListener(id: string, listener: (line: string) => void): () => void;
  getState(config: BotConfig): BotState;
  start(id: string): Result;
  stop(id: string): Promise<Result>;
  restart(id: string): Promise<Result>;
  startSequence(automatic?: boolean): Result;
  scheduleAutoBoot(): void;
  clearLogs(id: string): void;
  sendInput(id: string, input: string): boolean;
  forget(id: string): void;
};
