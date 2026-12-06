import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { ensureBuoyDirSync } from '@buoy-design/core';

export interface HistoryEntry {
  timestamp: string;
  score: number | null;
  tier: string;
  driftCount: number;
  componentCount: number;
}

const MAX_ENTRIES = 50;
const HISTORY_FILE = 'history.json';

export function loadHistory(cwd: string): HistoryEntry[] {
  const path = join(cwd, '.buoy', HISTORY_FILE);
  if (!existsSync(path)) return [];
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return [];
  }
}

export function saveHistory(cwd: string, entry: HistoryEntry): void {
  const dir = ensureBuoyDirSync(cwd);
  const history = loadHistory(cwd);
  history.push(entry);
  if (history.length > MAX_ENTRIES) history.splice(0, history.length - MAX_ENTRIES);
  writeFileSync(join(dir, HISTORY_FILE), JSON.stringify(history, null, 2));
}

export function getLastScore(cwd: string): number | null {
  const history = loadHistory(cwd);
  if (history.length < 2) return null;
  return history[history.length - 2]!.score;
}
