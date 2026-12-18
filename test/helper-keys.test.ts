import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ClientKeys, desktopUids } from '../src/helper/clientKeys';
import { RemoteVpn } from '../src/main/remoteVpn';
import type { AppProfile, Settings } from '../src/shared/types';

const dirs: string[] = [];
const servers: net.Server[] = [];
const sockets = new Set<net.Socket>();
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-keys-'));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('the helper keys', () => {
  it('makes a private key per user once, and knows whose a key is', () => {
    const dir = path.join(tmp(), 'keys');
    const owned: [string, number][] = [];
    const keys = new ClientKeys({ dir, uids: () => [1000, 1001], own: (file, uid) => void owned.push([path.basename(file), uid]) });
    keys.refresh();
    const key1000 = fs.readFileSync(path.join(dir, '1000'), 'utf8');
    expect(key1000).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.statSync(path.join(dir, '1000')).mode & 0o777).toBe(0o400);
    expect(owned).toEqual([['1000', 1000], ['1001', 1001]]);
    expect(keys.check(key1000)).toBe(1000);
    expect(keys.check(fs.readFileSync(path.join(dir, '1001'), 'utf8'))).toBe(1001);
    expect(keys.check('0'.repeat(64))).toBeNull();
    expect(keys.check(undefined)).toBeNull();

    keys.refresh();
    expect(fs.readFileSync(path.join(dir, '1000'), 'utf8')).toBe(key1000);
    expect(owned).toHaveLength(2);
  });

  it('replaces a key file that is not a key', () => {
    const dir = path.join(tmp(), 'keys');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '1000'), 'guess');
    const keys = new ClientKeys({ dir, uids: () => [1000], own: () => undefined });
    keys.refresh();
    expect(keys.check('guess')).toBeNull();
    expect(keys.check(fs.readFileSync(path.join(dir, '1000'), 'utf8'))).toBe(1000);
  });

  it('are for login accounts and logged-in users, not service accounts', () => {
    const files: Record<string, string> = {
      '/etc/passwd': ['root:x:0:0::/root:/bin/bash', 'www-data:x:33:33::/var/www:/usr/sbin/nologin', 'dana:x:1000:1000::/home/dana:/bin/bash', 'svc:x:1002:1002::/:/bin/false', 'nobody:x:65534:65534::/:/bin/sh'].join('\n'),
    };
    const fake = {
      readdirSync: (dir: string) => (dir === '/run/user' ? ['1000', '1005', '120'] : []),
      readFileSync: (file: string) => files[file],
    } as unknown as typeof fs;
    expect(desktopUids('linux', fake)).toEqual([1000, 1005]);
  });
});

describe('the app and the helper', () => {
  const profile = { account: {}, locations: [], configs: [] } as unknown as AppProfile;
  const at = () => path.join(tmp(), 'helper.sock');

  // A helper that knows one key, and learns a second one after refusing it once (a user it made a key for since).
  function helper(sock: string, known: Set<string>, learns?: string): Promise<void> {
    const server = net.createServer((socket) => {
      sockets.add(socket);
      let authed = false;
      socket.on('data', (chunk) => {
        for (const line of chunk.toString().split('\n').filter(Boolean)) {
          const req = JSON.parse(line) as { id: number; method: string; params?: { key?: string } };
          if (req.method === 'hello') {
            authed = known.has(req.params?.key ?? '');
            if (!authed && learns) known.add(learns);
            socket.write(`${JSON.stringify(authed ? { id: req.id, ok: true, value: { version: 2 } } : { id: req.id, ok: false, code: 'unauthorized' })}\n`);
          } else {
            socket.write(`${JSON.stringify(authed ? { id: req.id, ok: true, value: { state: 'connected', locationId: 3 } } : { id: req.id, ok: false, code: 'unauthorized' })}\n`);
          }
        }
      });
    });
    servers.push(server);
    return new Promise((resolve) => server.listen(sock, resolve));
  }

  it('shows its key before anything else', async () => {
    const sock = at();
    await helper(sock, new Set(['k1']));
    const status = await new RemoteVpn(sock, 'helper_unreachable', () => 'k1').connect(profile, {} as Settings, 3);
    expect(status).toEqual({ state: 'connected', locationId: 3 });
  });

  it('asks again once the helper has made its key', async () => {
    const sock = at();
    await helper(sock, new Set(), 'k2');
    const status = await new RemoteVpn(sock, 'helper_unreachable', () => 'k2').connect(profile, {} as Settings, 3);
    expect(status.state).toBe('connected');
  });

  it('says so when the helper does not take its key', async () => {
    const sock = at();
    await helper(sock, new Set(['other']));
    const status = await new RemoteVpn(sock, 'helper_unreachable', () => 'mine').connect(profile, {} as Settings, 3);
    expect(status).toEqual({ state: 'disconnected', locationId: 3, error: 'helper_unauthorized' });
  });
});
