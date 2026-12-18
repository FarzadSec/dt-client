import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, safeStorage, shell, Tray } from 'electron';

import { addSpan, pushRecent } from '../shared/activity';
import { engineOf, useOs } from '../shared/engines';
import { helperSocket } from '../shared/helperProtocol';
import { osOf } from '../shared/platform';
import { linkSecrets, redact } from '../shared/redact';
import { planWarnings, warningKey } from '../shared/warnings';
import { parseSignIn, signInScheme, type SignInCode } from '../shared/signin';
import type { AppProfile, AttemptResult, DiagnosticResult, LiveSample, LockHit, PingResult, ProfileUpdate, Settings, SplitApp, Status, UpdateInfo } from '../shared/types';
import { ApiError, AppApi, apiBases, PanelApi, subscriptionAccounts } from './api';
import { serverAddress } from './candidates';
import { Connector } from './connector';
import { diagnose } from './diagnose';
import { Guard } from './guard';
import { googleTest, HttpProbe } from './httpProbe';
import { appApiBase, LinkError } from './link';
import { NetworkWatcher, type NetworkInfo } from './network';
import { StatsQueue } from './stats';
import { checkUpdate } from './update';
import { windowsKit } from './os/windows';
import { SessionLog, tail } from './log';
import { realDelays, wireguardLocations } from './pinger';
import { readClientKey } from '../helper/clientKeys';
import { RemoteVpn } from './remoteVpn';
import { accountId, Store } from './store';
import { setAutostart } from './system/autostart';
import { applyHostsLock } from './system/hosts';
import { run } from './system/run';
import { deviceId, deviceName } from './system/device';
import { Vpn } from './vpn';

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

// dtconnect://login?sub=…&user=… opens the app and signs in: on Windows and Linux the link comes as an
// argument (of this start or of a second one), on macOS as an open-url event.
let pendingSignIn: SignInCode | null = signInLinkIn(process.argv);

function signInLinkIn(argv: string[]): SignInCode | null {
  const link = argv.find((arg) => arg.toLowerCase().startsWith(`${signInScheme}:`));
  return link ? parseSignIn(link) : null;
}

function takeSignInLink(code: SignInCode | null): void {
  if (!code) return;
  pendingSignIn = code;
  if (!ready) return;
  showWindow();
  window?.webContents.send('signInLink');
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  takeSignInLink(parseSignIn(url));
});

const system = osOf(process.platform);
useOs(system);
const userAgent = `DTConnect/${app.getVersion()} (${system})`;
// Since the app started: the app's own steps, the engines' output (Windows runs them here; Linux and
// macOS add the helper's log to a report) and the window's errors.
const sessionLog = new SessionLog();
const log = sessionLog.write;
log('app', `DT Connect ${app.getVersion()} on ${system} ${os.release()} (${process.arch}), Electron ${process.versions.electron}`);
process.on('uncaughtException', (err) => log('app', `uncaught: ${err.stack ?? String(err)}`));
process.on('unhandledRejection', (err) => log('app', `unhandled rejection: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`));
const binDir = app.isPackaged ? path.join(process.resourcesPath, 'bin') : path.join(app.getAppPath(), 'resources', 'bin');
const iconPath = app.isPackaged ? path.join(process.resourcesPath, 'icon.png') : path.join(app.getAppPath(), 'build', 'icon.png');
const trayDir = app.isPackaged ? path.join(process.resourcesPath, 'tray') : path.join(app.getAppPath(), 'build', 'tray');
const titleBarHeight = 56;

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let store: Store;
// Windows runs the engines itself, as administrator; Linux and macOS ask the root helper.
let vpn: Vpn | RemoteVpn;
let ready = false;
let profileCache: AppProfile | null = null;
let lastStatus: Status = { state: 'disconnected' };
let bookedUntil = 0;
let connector: Connector;
let networkWatcher: NetworkWatcher;
let stats: StatsQueue;
let lastUpdate: UpdateInfo | null = null;
// The connection the device was on until it left 'connected', for the panel (tellPanelLeft).
let leaving: { protocol: string; locationId: number | null; address?: string } | null = null;
let panelTold: Promise<void> = Promise.resolve();
let fetchedAt = 0;
// The newest notice the window has had; only ones after it arrive as system notifications.
let noticesKnownUpTo = 0;
// The live chart's last two minutes, for a window opened while connected.
let liveHistory: LiveSample[] = [];
let guard: Guard;

// Changes made on the panel reach a running app within this time; the refresh button is for now.
const profileRefreshMs = 10 * 60_000;

// IPC carries only a message string, so failures cross as a code the window translates.
type Result<T> = { ok: true; value: T } | { ok: false; code: string };

function codeOf(err: unknown): string {
  if (err instanceof ApiError) return err.code;
  if (err instanceof LinkError) return 'bad_link';
  return 'unexpected';
}

function handle<A extends unknown[], T>(channel: string, fn: (...args: A) => Promise<T> | T): void {
  ipcMain.handle(channel, async (_event, ...args: unknown[]): Promise<Result<T>> => {
    try {
      return { ok: true, value: await fn(...(args as A)) };
    } catch (err) {
      const code = codeOf(err);
      log('app', `${channel}: ${code}${code === 'unexpected' ? ` (${err instanceof Error ? (err.stack ?? err.message) : String(err)})` : ''}`);
      return { ok: false, code };
    }
  });
}

// The app API of the account in use, over its own address and the panel's backup addresses.
function panelApi(session: { subLink: string }, profile: AppProfile | null = profileCache ?? store.profile()): PanelApi {
  return new PanelApi(apiBases(session.subLink, profile?.apiMirrors ?? []), userAgent);
}

async function device() {
  const id = await deviceId(system, store.deviceIdFallback());
  if (!store.deviceIdFallback()) store.saveDeviceIdFallback(id);
  return { deviceId: id, deviceName: deviceName(), os: system, osVersion: os.release(), appVersion: app.getVersion() };
}

function profileSummary(profile: AppProfile): string {
  const counts = new Map<string, number>();
  for (const c of profile.configs) counts.set(c.protocol, (counts.get(c.protocol) ?? 0) + 1);
  return `${profile.locations.length} location(s), ${profile.configs.length} config(s): ${[...counts].map(([p, n]) => `${p} ${n}`).join(', ') || 'none'}`;
}

// Signs in with the subscription link alone: the panel's information page names its account. A
// dtconnect:// link may carry the username, which then goes first. Signing in to another subscription
// adds it to the accounts and makes it the one in use.
async function login(subLink: string, username?: string): Promise<AppProfile> {
  const link = String(subLink ?? '').trim();
  sessionLog.secret(...linkSecrets(link));
  const api = new AppApi(appApiBase(link), userAgent);
  let names = [String(username ?? '').trim()].filter(Boolean);
  if (names.length === 0) {
    log('app', `reading the account of the subscription on ${new URL(appApiBase(link)).host}`);
    names = await subscriptionAccounts(link, userAgent);
  }
  const info = await device();
  let lastError: unknown = null;
  for (const name of names.slice(0, 5)) {
    log('app', `signing in as ${name} on ${new URL(appApiBase(link)).host}`);
    try {
      const token = await api.login(name, info);
      sessionLog.secret(token);
      const profile = await api.profile(token, info.deviceId);
      log('app', `signed in: ${profileSummary(profile)}`);
      if (store.session()?.id !== accountId(link, name)) await connector.disconnect();
      store.saveSession(link, name, token);
      store.saveProfile(profile);
      profileCache = profile;
      fetchedAt = Date.now();
      noticesKnownUpTo = Math.max(0, ...(profile.notices ?? []).map((n) => n.id));
      return profile;
    } catch (err) {
      lastError = err;
      // Another name of the same subscription may be the one the panel knows.
      if (!(err instanceof ApiError && err.code === 'bad_login')) throw err;
    }
  }
  throw lastError ?? new ApiError('bad_login', 401);
}

// The accounts signed in on this device; switching to one disconnects first, then fetches its profile.
async function switchAccount(id: string): Promise<AppProfile | null> {
  if (store.session()?.id === id) return refreshProfile(false);
  const target = store.account(id);
  if (!target) return null;
  await connector.disconnect();
  if (!target.token) return login(target.subLink, target.username);
  store.setActive(id);
  sessionLog.secret(...linkSecrets(target.subLink), target.token);
  profileCache = store.profile();
  fetchedAt = 0;
  log('app', `switched to the account ${target.username}`);
  const update = await fetchProfile().catch(() => null);
  return update?.profile ?? profileCache;
}

async function removeAccount(id: string): Promise<AppProfile | null> {
  if (store.session()?.id === id) return logout();
  const target = store.account(id);
  if (target?.token) {
    const info = await device();
    const token = target.token;
    await panelApi(target, null).use((api) => api.logout(token, info.deviceId)).catch(() => undefined);
  }
  store.removeAccount(id);
  return profileCache;
}

const sessionEndingCodes = ['bad_session', 'app_disabled', 'not_found'];

// Fetches the profile; when the panel cannot be reached the last one is kept and the error reported.
async function fetchProfile(): Promise<ProfileUpdate | null> {
  const session = store.session();
  if (!session) return null;
  const info = await device();
  try {
    profileCache = await panelApi(session).use((api) => api.profile(session.token, info.deviceId));
    store.saveProfile(profileCache);
    if (Date.now() - fetchedAt > 60_000) log('app', `profile: ${profileSummary(profileCache)}`);
    fetchedAt = Date.now();
    noticesKnownUpTo = Math.max(noticesKnownUpTo, ...(profileCache.notices ?? []).map((n) => n.id));
    warnPlan(profileCache);
    return { profile: profileCache, fetchedAt };
  } catch (err) {
    log('app', `profile refresh failed: ${codeOf(err)}`);
    if (err instanceof ApiError && sessionEndingCodes.includes(err.code)) {
      store.clearSession();
      profileCache = null;
      throw err;
    }
    profileCache = profileCache ?? store.profile();
    if (!profileCache) throw err;
    return { profile: profileCache, fetchedAt, error: codeOf(err) };
  }
}

async function refreshProfile(force: boolean): Promise<AppProfile | null> {
  if (!store.session()) return null;
  if (!force && profileCache) return profileCache;
  return (await fetchProfile())?.profile ?? null;
}

// Runs every 10 minutes, when the computer wakes and whenever the window is opened; the window and the
// tray learn the result. Failed tries are repeated every two minutes until one gets through.
let lastTry = 0;
let refreshing: Promise<void> | null = null;
function backgroundRefresh(): Promise<void> {
  if (!store.session()) return Promise.resolve();
  refreshing ??= (async () => {
    const knownBefore = noticesKnownUpTo;
    lastTry = Date.now();
    try {
      const update = await fetchProfile();
      if (!update) return;
      window?.webContents.send('profile', update);
      announceNew(update.profile, knownBefore);
    } catch (err) {
      window?.webContents.send('signedOut', codeOf(err));
    }
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

function refreshDue(now = Date.now()): boolean {
  return now - fetchedAt >= profileRefreshMs && now - lastTry >= 2 * 60_000;
}

// The end of the plan near (two days, 3 GB) or reached: a system notification once each, beside the
// warning the window shows every time it is opened.
const warnedPlans = new Map<string, string>();
function warnPlan(profile: AppProfile): void {
  const id = store.session()?.id;
  if (!id) return;
  const warnings = planWarnings(profile.account);
  const key = warningKey(warnings);
  const before = warnedPlans.get(id);
  warnedPlans.set(id, key);
  // The open window shows the warning itself; one in the tray gets a notification.
  if (key === '' || key === before || (before === undefined && window?.isVisible())) return;
  const text = planNotice[store.settings().language];
  for (const w of warnings) notify(w.ended ? text.ended[w.kind] : text.near[w.kind], profile.account.username);
}

const planNotice = {
  fa: {
    near: { expiry: 'کمتر از ۲ روز از اشتراک شما مانده است', traffic: 'کمتر از ۳ گیگابایت از حجم اشتراک شما مانده است' },
    ended: { expiry: 'اشتراک شما به پایان رسیده است', traffic: 'حجم اشتراک شما تمام شده است' },
  },
  en: {
    near: { expiry: 'Less than 2 days left on your plan', traffic: 'Less than 3 GB left on your plan' },
    ended: { expiry: 'Your plan has ended', traffic: 'Your plan\'s traffic is used up' },
  },
};

function announceNew(profile: AppProfile, knownBefore: number): void {
  for (const n of profile.notices ?? []) {
    if (n.id <= knownBefore || n.level === 'info') continue;
    notify(n.level === 'critical' ? noticeTitles[store.settings().language].critical : noticeTitles[store.settings().language].warning, n.body);
  }
}

// Signs out of the account in use; another signed-in account, if there is one, takes its place.
async function logout(): Promise<AppProfile | null> {
  await connector.disconnect();
  const session = store.session();
  if (session) {
    const info = await device();
    await panelApi(session).use((api) => api.logout(session.token, info.deviceId)).catch(() => undefined);
    store.removeAccount(session.id);
  }
  profileCache = null;
  fetchedAt = 0;
  const next = store.accounts().find((a) => a.signedIn);
  if (!next) return null;
  return switchAccount(next.id);
}

// The real delay of each config (pinger.ts). One test at a time; a request while one runs shares it.
let pinging: Promise<PingResult[]> | null = null;
let lastPings: { at: number; results: PingResult[] } = { at: 0, results: [] };
function ping(): Promise<PingResult[]> {
  const profile = profileCache ?? store.profile();
  if (!profile) return Promise.resolve([]);
  pinging ??= (async () => {
    const work = path.join(app.getPath('userData'), 'test');
    const results = await realDelays(profile, { xray: path.join(binDir, system === 'windows' ? 'xray.exe' : 'xray'), work }, log);
    lastPings = { at: Date.now(), results };
    // A WireGuard test is a handshake, which the panel counts as a seat until the device says it left.
    const using = lastStatus.state === 'connected' && lastStatus.protocol === 'wireguard' ? (lastStatus.serverId ?? null) : null;
    for (const locationId of wireguardLocations(profile, results)) {
      if (locationId !== using) void tellPanelLeft({ protocol: 'wireguard', locationId });
    }
    return results;
  })().finally(() => {
    pinging = null;
  });
  return pinging;
}

// The fastest location by the last test, when it is recent; a new one otherwise.
async function latencyForFastest(): Promise<Map<string, number | null>> {
  const recent = Date.now() - lastPings.at < 5 * 60_000 ? lastPings.results : null;
  const latency = new Map((recent ?? (await ping())).map((p) => [p.link, p.ms]));
  log('app', `ping before choosing the fastest: ${[...latency.values()].filter((ms) => ms !== null).length}/${latency.size} servers answered`);
  return latency;
}

function connect(locationId: number | null): Promise<Status> {
  return connector.connect(locationId);
}

// Google's empty page through the routes the system has now (the tunnel's, when connected).
async function pageAnswers(tries = 2): Promise<number | null> {
  const probe = new HttpProbe(googleTest, null, false, null);
  try {
    for (let i = 0; i < tries; i++) {
      const r = await probe.measure(6000);
      if (r.ok) return r.ms;
    }
    return null;
  } finally {
    probe.close();
  }
}

// A connect result for the panel's connection stats: only with the user's yes and a panel that takes them.
function recordAttempt(attempt: AttemptResult, network: NetworkInfo): void {
  const profile = profileCache ?? store.profile();
  if (store.settings().shareStats !== true || !profile?.stats) return;
  stats.add({ at: attempt.at, protocol: attempt.protocol, locationId: attempt.locationId, ok: attempt.ok, ms: attempt.ms, error: attempt.error, network: network.kind, os: system, appVersion: app.getVersion() });
  if (stats.size >= 20) void stats.flush();
}

async function sendStats(batch: Parameters<AppApi['stats']>[2]): Promise<void> {
  const session = store.session();
  if (!session) throw new ApiError('bad_session', 401);
  const info = await device();
  const stored = await panelApi(session).use((api) => api.stats(session.token, info.deviceId, batch));
  log('app', `sent ${stored} connection result(s) to the panel`);
}

async function runDiagnostics(): Promise<DiagnosticResult[]> {
  const session = store.session();
  if (!session) return [];
  const info = await device();
  const profile = profileCache ?? store.profile();
  const helper = vpn instanceof RemoteVpn ? vpn : null;
  log('app', 'running the network check');
  const results = await diagnose({
    internet: () => pageAnswers(),
    panelHost: new URL(appApiBase(session.subLink)).hostname,
    addresses: apiBases(session.subLink, profile?.apiMirrors ?? []).map((base) => new AppApi(base, userAgent)),
    fetchProfile: async (api) => void (await api.profile(session.token, info.deviceId)),
    service: helper ? () => helper.reachable() : undefined,
    pings: () => ping(),
    tunnel: lastStatus.state === 'connected' ? async () => (await pageAnswers()) !== null : undefined,
  });
  log('app', `network check: ${results.map((r) => `${r.id} ${r.state}${r.detail ? ` (${r.detail})` : ''}`).join(', ')}`);
  return results;
}

let updateChecked = 0;
async function updateCheck(): Promise<UpdateInfo | null> {
  if (Date.now() - updateChecked < 60 * 60_000) return lastUpdate;
  updateChecked = Date.now();
  try {
    lastUpdate = await checkUpdate(app.getVersion(), system, userAgent);
    if (lastUpdate) {
      log('app', `a newer version is out: ${lastUpdate.version}`);
      window?.webContents.send('update', lastUpdate);
    }
  } catch {
    // Checked again later.
  }
  return lastUpdate;
}

// What support needs to read a log: the app, the system, the settings, the account's configs and the state.
function reportHeader(): string {
  const s = store.settings();
  const session = store.session();
  const profile = profileCache ?? store.profile();
  let engines = '';
  try {
    engines = fs.readFileSync(path.join(binDir, 'VERSIONS.txt'), 'utf8').trim().replace(/\r?\n/g, ', ');
  } catch {
    engines = system === 'windows' ? 'VERSIONS.txt missing' : 'in the helper';
  }
  const st = vpn.status();
  const lines = [
    `DT Connect ${app.getVersion()} · ${system} ${os.release()} ${process.arch} · Electron ${process.versions.electron}`,
    `Engines: ${engines}`,
    `Account: ${profile?.account.username ?? session?.username ?? '-'} · device ${deviceName()} · panel ${session ? new URL(appApiBase(session.subLink)).host : '-'}`,
    `Status: ${st.state}${st.protocol ? ` ${st.protocol}` : ''}${st.configName ? ` "${st.configName}"` : ''}${st.error ? ` error ${st.error}` : ''}${st.notice ? ` notice ${st.notice}` : ''}`,
    `Settings: protocol ${s.protocol}, kill switch ${s.killSwitch}, reconnect ${s.autoReconnect}, Iran direct ${s.iranDirect}, ad block ${s.adBlock}, DNS ${s.dns || 'default'}, split ${s.splitTunneling ? s.splitApps.length : 'off'}, WebRTC ${s.webrtcProtection}, timezone ${s.timezoneSpoof}, language ${s.language}`,
    `Profile: ${profile ? profileSummary(profile) : '-'}${fetchedAt ? ` · fetched ${new Date(fetchedAt).toISOString()}` : ''}`,
  ];
  for (const c of profile?.configs ?? []) {
    const target = serverAddress(c);
    lines.push(`  ${c.protocol.padEnd(11)} location ${String(c.locationId ?? '-').padEnd(4)} ${target ? `${target.host}:${target.port}` : '?'} "${c.name}"${engineOf(c) ? '' : ' (not run on this system)'}`);
  }
  return lines.join('\n');
}

async function logText(): Promise<string> {
  const helper = vpn instanceof RemoteVpn ? await vpn.logs() : '';
  const parts = [reportHeader(), '', '=== app ===', sessionLog.text()];
  if (helper) parts.push('=== helper (engines) ===', helper);
  const previous = sessionLog.previous(150_000);
  if (previous) parts.push('=== previous run (end) ===', previous);
  // The helper's log passes through the app's own redaction too.
  return redactWithSession(parts.join('\n'));
}

function redactWithSession(text: string): string {
  const session = store.session();
  return session ? redact(text, [...linkSecrets(session.subLink), session.token]) : text;
}

async function sendReport(message: string): Promise<{ id: string | null }> {
  const session = store.session();
  if (!session) throw new ApiError('bad_session', 401);
  const info = await device();
  const text = tail(await logText(), 2_000_000);
  log('app', 'sending a support report');
  const id = await panelApi(session).use((api) => api.report(session.token, { message: String(message ?? '').slice(0, 4000), log: text, ...info }));
  log('app', `support report sent${id ? ` (number ${id})` : ''}`);
  return { id };
}

async function saveLog(): Promise<boolean> {
  const name = `dt-connect-log-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`;
  const options = { defaultPath: path.join(app.getPath('downloads'), name), filters: [{ name: 'Text', extensions: ['txt'] }] };
  const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
  if (result.canceled || !result.filePath) return false;
  fs.writeFileSync(result.filePath, await logText());
  return true;
}

async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  if (patch.startWithWindows !== undefined && app.isPackaged) await setAutostart(system, patch.startWithWindows, process.env.APPIMAGE ?? process.execPath);
  const settings = store.saveSettings(patch);
  if (patch.theme) applyTheme(settings);
  if ('lockEnabled' in patch || 'lockApps' in patch || 'lockSites' in patch) guard.update(settings);
  return settings;
}

// sing-box matches a program by its file name: name.exe on Windows, the executable elsewhere.
async function pickApp(): Promise<SplitApp | null> {
  const filters = system === 'windows' ? [{ name: 'Programs', extensions: ['exe'] }] : system === 'macos' ? [{ name: 'Applications', extensions: ['app'] }] : [];
  const options = { properties: ['openFile' as const], filters, defaultPath: system === 'macos' ? '/Applications' : undefined };
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  const file = result.filePaths[0];
  if (result.canceled || !file) return null;
  const base = path.basename(file);
  if (system === 'windows') return { name: base.toLowerCase(), path: file };
  return { name: system === 'macos' ? base.replace(/\.app$/i, '') : base, path: file };
}

function onLockHit(hit: LockHit): void {
  showWindow();
  window?.webContents.send('lockHit', hit);
  const fa = store.settings().language === 'fa';
  notify(fa ? 'وی‌پی‌ان خاموش است' : 'The VPN is off', fa ? `${hit.name} بدون وی‌پی‌ان باز نمی‌شود` : `${hit.name} does not open without the VPN`);
}

async function appIcon(file: string): Promise<string | null> {
  try {
    return (await app.getFileIcon(file, { size: 'normal' })).toDataURL();
  } catch {
    return null;
  }
}

// The window controls Windows draws over the title bar follow the theme.
function applyTheme(settings: Settings): void {
  if (nativeTheme.themeSource !== settings.theme) nativeTheme.themeSource = settings.theme;
  paintWindowFrame();
}

function paintWindowFrame(): void {
  const dark = nativeTheme.shouldUseDarkColors;
  if (system === 'windows') window?.setTitleBarOverlay({ color: dark ? '#07141d' : '#f2f5f7', symbolColor: dark ? '#c9d6e0' : '#0b2b40', height: titleBarHeight });
  window?.setBackgroundColor(dark ? '#07141d' : '#f2f5f7');
}

// Windows draws its buttons over the app's own title bar, macOS its traffic lights; Linux keeps the system's frame.
function windowChrome(dark: boolean): Partial<Electron.BrowserWindowConstructorOptions> {
  if (system === 'windows') {
    return { titleBarStyle: 'hidden', titleBarOverlay: { color: dark ? '#07141d' : '#f2f5f7', symbolColor: dark ? '#c9d6e0' : '#0b2b40', height: titleBarHeight } };
  }
  if (system === 'macos') return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 20 } };
  return { autoHideMenuBar: true };
}

const notices = {
  fa: { connected: 'متصل شد', lost: 'اتصال قطع شد', disconnected: 'اتصال قطع شد' },
  en: { connected: 'Connected', lost: 'Connection lost', disconnected: 'Disconnected' },
};

const noticeTitles = {
  fa: { critical: 'اطلاعیه مهم', warning: 'اطلاعیه' },
  en: { critical: 'Important notice', warning: 'Notice' },
};

function notify(title: string, body: string): void {
  if (!store.settings().notifications || !Notification.isSupported()) return;
  new Notification({ title, body, icon: iconPath, silent: true }).show();
}

// Books connected time up to now; runs on every change and once a minute while connected.
function bookActivity(now = Date.now()): void {
  if (lastStatus.state !== 'connected' || !lastStatus.since) return;
  const from = Math.max(bookedUntil, lastStatus.since);
  if (now <= from) return;
  const activity = store.activity();
  store.saveActivity({ ...activity, days: addSpan(activity.days, from, now) });
  bookedUntil = now;
}

// Once the old tunnel is down (a disconnect, a switch to another location or protocol, a drop), the
// panel hears that this device left, so its seat is free at once and not only after WireGuard's quiet.
async function tellPanelLeft(left: { protocol: string; locationId: number | null; address?: string }): Promise<void> {
  const session = store.session();
  if (!session) return;
  const info = await device();
  await panelApi(session)
    .use((api) => api.disconnected(session.token, info.deviceId, left))
    .catch((err: unknown) => log('app', `telling the panel this device left failed: ${codeOf(err)}`));
}

function onStatus(status: Status): void {
  const previous = lastStatus;
  if (previous.state === 'connected' && status.state !== 'connected' && previous.protocol) {
    leaving = { protocol: previous.protocol, locationId: previous.serverId ?? null, address: previous.address };
  }
  if (status.state === 'disconnected' && leaving) {
    const left = leaving;
    leaving = null;
    panelTold = tellPanelLeft(left);
  }
  if (status.state !== previous.state || status.error !== previous.error) {
    log('app', `status ${status.state}${status.protocol ? ` ${status.protocol}` : ''}${status.configName ? ` "${status.configName}"` : ''}${status.error ? ` (${status.error})` : ''}${status.notice ? ` notice ${status.notice}` : ''}`);
  }
  bookActivity();
  lastStatus = status;
  if (system === 'windows') sessionLog.tag = status.state === 'disconnected' ? '' : (status.session ?? sessionLog.tag);
  if (status.state === 'connecting') guard.connecting();
  guard.vpn(status.state === 'connected' || status.blocking === true);
  if (status.state === 'connected' && previous.state !== 'connected') liveHistory = [];
  const text = notices[store.settings().language];
  if (status.state === 'connected' && previous.state !== 'connected') {
    bookedUntil = status.since ?? Date.now();
    const used = status.serverId ?? status.locationId;
    if (typeof used === 'number') {
      const activity = store.activity();
      store.saveActivity({ ...activity, recents: pushRecent(activity.recents, used) });
    }
    notify(text.connected, status.configName ?? '');
  }
  if (status.state === 'disconnected' && previous.state === 'connected') {
    notify(status.error === 'connection_lost' ? text.lost : text.disconnected, previous.configName ?? '');
  }
  window?.webContents.send('status', status);
  updateTray(status);
}

// Opening the window again (tray, dock, a second start) counts as opening the app: the window fetches
// the profile at once and shows the plan's warnings.
function showWindow(): void {
  if (!window) createWindow(true);
  const wasHidden = window ? !window.isVisible() || window.isMinimized() : false;
  window?.show();
  window?.focus();
  if (wasHidden) window?.webContents.send('shown');
}

function updateTray(status: Status): void {
  if (!tray) return;
  const connected = status.state === 'connected';
  tray.setToolTip(connected ? `DT Connect — ${status.configName ?? ''}` : 'DT Connect');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open DT Connect', click: showWindow },
      connected || status.blocking
        ? { label: 'Disconnect', click: () => void connector.disconnect() }
        : { label: 'Connect', click: () => void connect(store.settings().locationId) },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]),
  );
}

function createWindow(show: boolean): void {
  const dark = nativeTheme.shouldUseDarkColors;
  window = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 980,
    minHeight: 660,
    show,
    title: 'DT Connect',
    icon: iconPath,
    backgroundColor: dark ? '#07141d' : '#f2f5f7',
    ...windowChrome(dark),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.removeMenu();
  void window.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    window?.hide();
  });
}

app.on('second-instance', (_event, argv) => {
  showWindow();
  takeSignInLink(signInLinkIn(argv));
});

// The mark in one colour: white on a dark taskbar, navy on a light one, a template image in the macOS menu bar.
function trayImage(): Electron.NativeImage {
  if (system === 'macos') {
    const image = nativeImage.createFromPath(path.join(trayDir, 'trayTemplate.png'));
    image.setTemplateImage(true);
    return image;
  }
  const shade = system === 'linux' || nativeTheme.shouldUseDarkColors ? 'white' : 'navy';
  const file = system === 'windows' ? `tray-${shade}.ico` : `tray-${shade}-24.png`;
  const image = nativeImage.createFromPath(path.join(trayDir, file));
  return image.isEmpty() ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 }) : image;
}

app.whenReady().then(async () => {
  // Linux without a keyring has no safeStorage; the file is then only private to the user (0600).
  const sealing = safeStorage.isEncryptionAvailable();
  sessionLog.open(path.join(app.getPath('userData'), 'logs', 'dt-connect.log'));
  store = new Store(path.join(app.getPath('userData'), 'state.json'), {
    encrypt: (text) => (sealing ? safeStorage.encryptString(text).toString('base64') : `plain:${Buffer.from(text).toString('base64')}`),
    decrypt: (sealed) => (sealed.startsWith('plain:') ? Buffer.from(sealed.slice(6), 'base64').toString() : safeStorage.decryptString(Buffer.from(sealed, 'base64'))),
  });
  const saved = store.session();
  if (saved) {
    sessionLog.secret(...linkSecrets(saved.subLink), saved.token);
    log('app', `signed in as ${saved.username}`);
  }
  if (system === 'windows') {
    vpn = new Vpn({ bin: binDir, work: path.join(app.getPath('userData'), 'run') }, windowsKit, log);
  } else {
    const helperOs = system;
    const remote = new RemoteVpn(helperSocket[helperOs], helperOs === 'macos' ? 'helper_unreachable_macos' : 'helper_unreachable', () => readClientKey(helperOs));
    vpn = remote;
    void remote.sync();
  }
  profileCache = store.profile();
  noticesKnownUpTo = Math.max(0, ...(profileCache?.notices ?? []).map((n) => n.id));
  nativeTheme.themeSource = store.settings().theme;
  ready = true;

  handle('takeSignIn', () => {
    const code = pendingSignIn;
    pendingSignIn = null;
    return code;
  });
  handle('session', () => {
    const s = store.session();
    return s ? { id: s.id, subLink: s.subLink, username: s.username } : null;
  });
  handle('login', login);
  handle('logout', logout);
  handle('accounts', () => store.accounts());
  handle('switchAccount', switchAccount);
  handle('removeAccount', removeAccount);
  handle('profile', (force: boolean) => refreshProfile(force));
  handle('refresh', fetchProfile);
  handle('settings', () => store.settings());
  handle('saveSettings', saveSettings);
  handle('connect', connect);
  handle('disconnect', () => connector.disconnect());
  handle('diagnose', runDiagnostics);
  handle('update', updateCheck);
  handle('status', () => vpn.status());
  handle('ping', ping);
  handle('activity', () => store.activity());
  handle('pickApp', pickApp);
  handle('appIcon', appIcon);
  handle('openExternal', async (url: string) => {
    if (/^https?:\/\//.test(url) || url.startsWith('tg://')) await shell.openExternal(url);
  });
  handle('liveHistory', () => liveHistory);
  handle('lockSkip', (minutes: number) => guard.skip(Number(minutes) || 15));
  handle('pickLockApp', pickApp);
  handle('logText', logText);
  handle('sendReport', sendReport);
  handle('saveLog', saveLog);
  ipcMain.on('log', (_event, text: unknown) => log('window', String(text).slice(0, 4000)));

  guard = new Guard({
    os: system,
    log,
    async applySites(sites, address) {
      if (vpn instanceof RemoteVpn) return vpn.lockSites(sites, address);
      const ok = applyHostsLock(sites, address);
      await run('ipconfig.exe', ['/flushdns']);
      return ok;
    },
    onHit: onLockHit,
  });
  guard.update(store.settings());
  connector = new Connector({
    vpn,
    profile: () => refreshProfile(true).catch(() => profileCache ?? store.profile()),
    settings: () => store.settings(),
    saveLocation: (locationId) => void store.saveSettings({ locationId }),
    latency: latencyForFastest,
    network: () => networkWatcher.current(),
    knownGood: (network, locationId, links) => {
      const id = store.session()?.id;
      return id ? store.knownGood(id, network, locationId, links) : null;
    },
    saveKnownGood: (network, locationId, link) => {
      const id = store.session()?.id;
      if (id) store.saveKnownGood(id, network, locationId, link);
    },
    tunnelWorks: async () => (await pageAnswers(3)) !== null,
    record: recordAttempt,
    log,
  });
  connector.on('status', onStatus);
  vpn.on('status', onStatus);
  networkWatcher = new NetworkWatcher();
  networkWatcher.on('change', (now: NetworkInfo) => void connector.onNetworkChange(now));
  networkWatcher.start();
  stats = new StatsQueue(sendStats);
  setInterval(() => void stats.flush(), 5 * 60_000);
  setTimeout(() => void updateCheck(), 20_000);
  setInterval(() => void updateCheck(), 6 * 60 * 60_000);
  vpn.on('live', (sample: LiveSample) => {
    liveHistory.push(sample);
    if (liveHistory.length > 120) liveHistory = liveHistory.slice(-120);
    window?.webContents.send('live', sample);
  });
  // A failed WireGuard try still reached the server: the panel frees the account's seat at once.
  vpn.on('attemptFailed', (left: { protocol: string; locationId: number | null }) => {
    panelTold = tellPanelLeft(left);
  });
  setInterval(() => bookActivity(), 60_000);
  // A clock check rather than one long timer, so a computer that slept catches up when it wakes.
  setInterval(() => {
    if (refreshDue()) void backgroundRefresh();
  }, 30_000);
  powerMonitor.on('resume', () => {
    setTimeout(() => void backgroundRefresh(), 15_000);
    // The network may be another one after a sleep; the watcher's next look decides.
    networkWatcher.check();
  });
  powerMonitor.on('unlock-screen', () => {
    if (Date.now() - fetchedAt > 60_000) void backgroundRefresh();
  });
  nativeTheme.on('updated', () => {
    paintWindowFrame();
    tray?.setImage(trayImage());
  });
  if (!app.isDefaultProtocolClient(signInScheme)) app.setAsDefaultProtocolClient(signInScheme);

  tray = new Tray(trayImage());
  tray.on('click', showWindow);
  updateTray(vpn.status());
  createWindow(!(process.argv.includes('--hidden') || store.settings().launchMinimized) || pendingSignIn !== null);

  if (store.session() && store.settings().connectOnStart) void connect(store.settings().locationId);
});

// The tunnel, the timezone and the browser policy are put back before the app goes.
app.on('before-quit', (event) => {
  if (quitting || !ready) return;
  event.preventDefault();
  quitting = true;
  bookActivity();
  networkWatcher?.stop();
  void connector
    .disconnect()
    .then(() => Promise.all([guard.close().catch(() => undefined), stats.flush().catch(() => undefined), Promise.race([panelTold, new Promise((r) => setTimeout(r, 5000))])]))
    .finally(() => app.exit(0));
});

app.on('window-all-closed', () => {
  // Stays in the tray.
});
