import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { Os } from '../shared/platform';

// Each desktop user's key to the root helper, readable by that user alone: a process of a service
// account (a web server, nobody) or of another sandboxed program cannot drive the VPN for the machine.
export const clientKeyDir: Record<Exclude<Os, 'windows'>, string> = {
  linux: '/run/dt-connect/keys',
  macos: '/var/run/dt-connect-keys',
};

export function clientKeyFile(os: Exclude<Os, 'windows'>, uid: number): string {
  return path.join(clientKeyDir[os], String(uid));
}

const firstUid: Record<Exclude<Os, 'windows'>, number> = { linux: 1000, macos: 501 };

// The people who can sign in: Linux's accounts with a login shell in /etc/passwd and anyone logged in
// (logind's /run/user/<uid>, which also covers directory-service accounts); macOS's home folders.
export function desktopUids(os: Exclude<Os, 'windows'>, read: typeof fs = fs): number[] {
  const human = (uid: number) => Number.isSafeInteger(uid) && uid >= firstUid[os] && uid < 65534;
  const uids = new Set<number>();
  if (os === 'macos') {
    for (const name of safeList(read, '/Users')) {
      if (name === 'Shared' || name.startsWith('.')) continue;
      try {
        uids.add(read.statSync(path.join('/Users', name)).uid);
      } catch {
        // A folder the helper cannot read belongs to no one who signs in.
      }
    }
  } else {
    for (const name of safeList(read, '/run/user')) uids.add(Number(name));
    try {
      for (const line of read.readFileSync('/etc/passwd', 'utf8').split('\n')) {
        const [, , uid, , , , shell] = line.split(':');
        if (shell && !/(nologin|false)$/.test(shell.trim())) uids.add(Number(uid));
      }
    } catch {
      // The logged-in users are enough.
    }
  }
  return [...uids].filter(human).sort((a, b) => a - b);
}

function safeList(read: typeof fs, dir: string): string[] {
  try {
    return read.readdirSync(dir);
  } catch {
    return [];
  }
}

export interface KeyFiles {
  dir: string;
  uids: () => number[];
  // Gives the file to its user; root does this, a test cannot.
  own: (file: string, uid: number) => void;
}

// The helper's side: makes a key for each desktop user that has none, and checks the one a client sends.
export class ClientKeys {
  private keys = new Map<number, Buffer>();

  constructor(private readonly files: KeyFiles) {}

  refresh(): void {
    fs.mkdirSync(this.files.dir, { recursive: true, mode: 0o755 });
    fs.chmodSync(this.files.dir, 0o755);
    for (const uid of this.files.uids()) {
      const file = path.join(this.files.dir, String(uid));
      let key: Buffer | null = null;
      try {
        const text = fs.readFileSync(file, 'utf8').trim();
        if (/^[0-9a-f]{64}$/.test(text)) key = Buffer.from(text, 'hex');
      } catch {
        // Made below.
      }
      if (!key) {
        key = randomBytes(32);
        fs.rmSync(file, { force: true });
        fs.writeFileSync(file, key.toString('hex'), { mode: 0o400, flag: 'wx' });
        this.files.own(file, uid);
      }
      this.keys.set(uid, key);
    }
  }

  // The user the key belongs to, or null.
  check(sent: unknown): number | null {
    if (typeof sent !== 'string' || !/^[0-9a-f]{64}$/.test(sent)) return null;
    const given = Buffer.from(sent, 'hex');
    for (const [uid, key] of this.keys) if (timingSafeEqual(key, given)) return uid;
    return null;
  }
}

// The app's side: its user's key, or '' before the helper has made one.
export function readClientKey(os: Exclude<Os, 'windows'>, uid: number | undefined = process.getuid?.()): string {
  if (uid === undefined) return '';
  try {
    return fs.readFileSync(clientKeyFile(os, uid), 'utf8').trim();
  } catch {
    return '';
  }
}
