import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { useOs } from '../shared/engines';
import { helperProtocolVersion, helperSocket, lineSplitter, type HelperMessage, type HelperRequest } from '../shared/helperProtocol';
import { osOf } from '../shared/platform';
import type { Status } from '../shared/types';
import { SessionLog } from '../main/log';
import { linuxKit } from '../main/os/linux';
import { macosKit } from '../main/os/macos';
import { applyHostsLock } from '../main/system/hosts';
import { run } from '../main/system/run';
import { Vpn } from '../main/vpn';
import { ClientKeys, clientKeyDir, desktopUids } from './clientKeys';
import { sanitizeConnect, sanitizeLock } from './sanitize';

// Runs as root (systemd on Linux, launchd on macOS): the engines need it for the tunnel,
// routes, DNS and timezone. The app itself runs as the user and asks over the socket.
const os = osOf(process.platform);
if (os === 'windows') throw new Error('the helper is for Linux and macOS');
useOs(os);

const socketPath = helperSocket[os];
const work = os === 'macos' ? '/Library/Application Support/DT Connect/run' : '/var/lib/dt-connect/run';
fs.mkdirSync(work, { recursive: true, mode: 0o700 });
// What the engines said, for the app's support report (the 'logs' request); redacted as it is written.
const log = new SessionLog(800_000);
log.write('helper', `DT Connect helper on ${os} ${process.platform} ${process.arch}, Node ${process.version}`);
// Cached answers would keep a locked (or unlocked) site's old address.
async function flushNames(): Promise<void> {
  if (os === 'macos') {
    await run('/usr/bin/dscacheutil', ['-flushcache']);
    await run('/usr/bin/killall', ['-HUP', 'mDNSResponder']);
  } else await run('resolvectl', ['flush-caches']);
}

// A lock left by an app that did not get to lift it (a crash, a power cut); the app sets it again.
applyHostsLock([], '0.0.0.0');

const vpn = new Vpn({ bin: path.join(__dirname, '..', 'bin'), work }, os === 'macos' ? macosKit : linuxKit, log.write);
// Only a client that showed its user's key (hello) is answered or told anything.
const clients = new Set<net.Socket>();
const keys = new ClientKeys({ dir: clientKeyDir[os], uids: () => desktopUids(os), own: (file, uid) => fs.chownSync(file, uid, -1) });
try {
  keys.refresh();
} catch (err) {
  log.write('helper', `making the users' keys failed: ${err instanceof Error ? err.message : String(err)}`);
}

function send(socket: net.Socket, message: HelperMessage): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
}

vpn.on('status', (value: Status) => {
  log.tag = value.state === 'disconnected' ? '' : (value.session ?? '');
  for (const socket of clients) send(socket, { event: 'status', value });
});
vpn.on('live', (value) => {
  for (const socket of clients) send(socket, { event: 'live', value });
});
vpn.on('attempt', (value) => {
  for (const socket of clients) send(socket, { event: 'attempt', value });
});

let keysRefreshed = 0;

function hello(socket: net.Socket, params: unknown): unknown {
  const key = (params as { key?: unknown } | null)?.key;
  let uid = keys.check(key);
  // A user who signed in since the keys were made has none yet: made now, and the app asks again.
  if (uid === null && Date.now() - keysRefreshed > 5000) {
    keysRefreshed = Date.now();
    keys.refresh();
    uid = keys.check(key);
  }
  if (uid === null) throw new Error('unauthorized');
  clients.add(socket);
  return { version: helperProtocolVersion, os };
}

async function answer(socket: net.Socket, req: HelperRequest): Promise<unknown> {
  if (req.method === 'hello') return hello(socket, req.params);
  if (!clients.has(socket)) throw new Error('unauthorized');
  switch (req.method) {
    case 'status':
      return vpn.status();
    case 'connect': {
      const { profile, settings, locationId, latency, preferred } = sanitizeConnect(req.params);
      return vpn.connect(profile, settings, locationId, { latency, preferred });
    }
    case 'disconnect':
      return vpn.disconnect();
    case 'logs':
      return log.text();
    case 'lockSites': {
      const { sites, address } = sanitizeLock(req.params);
      const ok = applyHostsLock(sites, address);
      await flushNames();
      return ok;
    }
    default:
      throw new Error('bad_request');
  }
}

const server = net.createServer((socket) => {
  socket.on(
    'data',
    lineSplitter(
      (line) => {
        let req: HelperRequest;
        try {
          req = JSON.parse(line) as HelperRequest;
        } catch {
          socket.destroy();
          return;
        }
        if (!Number.isSafeInteger(req.id)) return;
        answer(socket, req).then(
          (value) => send(socket, { id: req.id, ok: true, value }),
          (err: unknown) => {
            const message = err instanceof Error ? err.message : String(err);
            log.write('helper', `${req.method} failed: ${message}`);
            send(socket, { id: req.id, ok: false, code: message === 'bad_request' || message === 'unauthorized' ? message : 'helper_error' });
          },
        );
      },
      () => socket.destroy(),
    ),
  );
  socket.on('close', () => clients.delete(socket));
  socket.on('error', () => clients.delete(socket));
});

fs.mkdirSync(path.dirname(socketPath), { recursive: true });
fs.rmSync(socketPath, { force: true });
server.listen(socketPath, () => {
  // The app runs as whichever user is signed in; what it may ask for is checked above.
  fs.chmodSync(socketPath, 0o666);
  console.log(`DT Connect helper listening on ${socketPath}`);
});

async function shutdown(): Promise<void> {
  server.close();
  await vpn.disconnect().catch(() => undefined);
  fs.rmSync(socketPath, { force: true });
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
