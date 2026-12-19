export type LogLevel = 'I' | 'W' | 'E';

// The level of a line, from its words: engines write free text, so the app reads it the way a person would.
export function levelOf(text: string): LogLevel {
  if (/\b(error|errors|failed|fatal|panic|refused|denied|auth_failed|cannot|could not|exited \(code [1-9])/i.test(text)) return 'E';
  if (/\b(warn|warning|timeout|timed out|did not|dropped|stalled|stopped passing|retry|retrying|no answer|lost)\b/i.test(text)) return 'W';
  return 'I';
}

// "2026-12-18 10:00:01.234 W [vpn] #3fa2c1 text": the level, the source and the connection it belongs to.
export const logLine = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}) ([IWE]) \[([^\]]+)\](?: #([0-9a-f]{6}))? (.*)$/;

export interface LogEntry {
  at: string;
  level: LogLevel;
  source: string;
  session: string;
  text: string;
}

// A log's lines as entries; a line in another form (a report's header, the helper's older log) keeps
// its text as an info line of no source.
export function parseLog(text: string): LogEntry[] {
  const out: LogEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const m = logLine.exec(line);
    out.push(m ? { at: m[1], level: m[2] as LogLevel, source: m[3], session: m[4] ?? '', text: m[5] } : { at: '', level: 'I', source: '', session: '', text: line });
  }
  return out;
}
