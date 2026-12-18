import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import os from 'node:os';

export type NetworkKind = 'wifi' | 'ethernet' | 'cellular' | 'other';

export interface NetworkInfo {
  // Stable while the device stays on the same network; '' with no network at all.
  key: string;
  kind: NetworkKind;
}

type Interfaces = NodeJS.Dict<os.NetworkInterfaceInfo[]>;

// Tunnels (this app's and others'), loopback and virtual switches say nothing about the network the
// device is on, and the app's own tunnel comes and goes with every connect.
const virtual = /^(lo|utun|tun|tap|wg|ppp|ipsec|gif|stf|awdl|llw|anpi|ap\d|bridge|docker|veth|virbr|vmnet|vboxnet|zt|tailscale|dt\s?connect|openvpn|wintun|vethernet|loopback|isatap|teredo|npcap)/i;

function kindOf(name: string): NetworkKind {
  if (/wi-?fi|wlan|wlp|wl\d|airport|wireless/i.test(name)) return 'wifi';
  if (/wwan|rmnet|cellular|mobile|usb\d|enx|rndis/i.test(name)) return 'cellular';
  if (/eth|^en|ethernet|lan/i.test(name)) return 'ethernet';
  return 'other';
}

// The network the device is on, from its physical interfaces and the /24 (IPv4) they sit in: a new
// Wi-Fi, a cable plugged in or a phone's hotspot each give a new key.
export function currentNetwork(interfaces: Interfaces = os.networkInterfaces()): NetworkInfo {
  const parts: string[] = [];
  let kind: NetworkKind | null = null;
  for (const [name, addresses] of Object.entries(interfaces).sort(([a], [b]) => a.localeCompare(b))) {
    if (!addresses || virtual.test(name)) continue;
    for (const a of addresses) {
      if (a.internal || a.family !== 'IPv4' || a.address.startsWith('169.254.') || a.mac === '00:00:00:00:00:00') continue;
      parts.push(`${name}|${a.address.split('.').slice(0, 3).join('.')}`);
      kind ??= kindOf(name);
    }
  }
  if (parts.length === 0) return { key: '', kind: 'other' };
  return { key: createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16), kind: kind ?? 'other' };
}

// Polls the interfaces and says when the network changes; Node has no event for it on every system.
export class NetworkWatcher extends EventEmitter {
  private timer: NodeJS.Timeout | null = null;
  private last: NetworkInfo;

  constructor(
    private readonly read: () => NetworkInfo = currentNetwork,
    private readonly everyMs = 4000,
  ) {
    super();
    this.last = read();
  }

  current(): NetworkInfo {
    return this.last;
  }

  start(): void {
    this.timer ??= setInterval(() => this.check(), this.everyMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // Emits 'change' with the new and the previous network.
  check(): void {
    const now = this.read();
    if (now.key === this.last.key) return;
    const before = this.last;
    this.last = now;
    this.emit('change', now, before);
  }
}
