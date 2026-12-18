// CI: asks the installed helper who it is over its socket, as this user with its key and as a stranger
// without one; exits non-zero unless the first is answered and the second refused.
import fs from 'node:fs';
import net from 'node:net';

const socketPath = process.argv[2];
const keyDir = process.platform === 'darwin' ? '/var/run/dt-connect-keys' : '/run/dt-connect/keys';
const key = fs.readFileSync(`${keyDir}/${process.getuid()}`, 'utf8').trim();

function ask(requests) {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    const timer = setTimeout(() => {
      console.error('no answer from', socketPath);
      process.exit(1);
    }, 10_000);
    socket.on('error', (err) => {
      console.error(err.message);
      process.exit(1);
    });
    socket.on('connect', () => socket.write(requests.map((r) => `${JSON.stringify(r)}\n`).join('')));
    let buffered = '';
    const seen = {};
    socket.on('data', (chunk) => {
      buffered += chunk;
      for (let at; (at = buffered.indexOf('\n')) >= 0; buffered = buffered.slice(at + 1)) {
        const msg = JSON.parse(buffered.slice(0, at));
        if (!('id' in msg)) continue;
        console.log(JSON.stringify(msg));
        seen[msg.id] = msg;
      }
      if (requests.every((r) => seen[r.id])) {
        clearTimeout(timer);
        socket.destroy();
        resolve(seen);
      }
    });
  });
}

const user = await ask([{ id: 1, method: 'hello', params: { key } }, { id: 2, method: 'connect', params: { nonsense: true } }]);
const stranger = await ask([{ id: 1, method: 'hello', params: { key: '0'.repeat(64) } }, { id: 2, method: 'status' }]);
const ok =
  user[1].ok && user[1].value.version === 2 && user[2].ok === false && user[2].code === 'bad_request' &&
  stranger[1].ok === false && stranger[1].code === 'unauthorized' && stranger[2].ok === false && stranger[2].code === 'unauthorized';
process.exit(ok ? 0 : 1);
