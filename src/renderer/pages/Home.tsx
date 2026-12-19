import { useEffect, useMemo, useState } from 'react';

import { lastDays } from '../../shared/activity';
import { engineOf, usableLocationIds } from '../../shared/engines';
import { errorInfo, type ErrorAction } from '../../shared/errors';
import type { Activity, AppLocation, AppProfile, ConnectStage, Language, LiveSample, PingResult, ProtocolChoice, Settings, Status } from '../../shared/types';
import { usageOf } from '../../shared/usage';
import { Flag } from '../components/Flag';
import { AlertIcon, ArrowDownIcon, ArrowUpIcon, ChartIcon, ChevronIcon, NextIcon, PowerIcon, ShieldIcon } from '../components/Icons';
import { LivePanel } from '../components/LivePanel';
import { WorldMap, type MapMarker } from '../components/WorldMap';
import { bytes, clock, daysLeft, spent } from '../format';
import { countryPoint } from '../geo/geo';
import { errorText, type Translate } from '../i18n';
import { groupLocations, locationLabel } from '../locations';
import type { Section } from './Settings';

interface Props {
  t: Translate;
  lang: Language;
  profile: AppProfile;
  status: Status;
  settings: Settings;
  pings: PingResult[];
  activity: Activity;
  live: LiveSample[];
  fetchedAt: number;
  onConnect: (locationId: number | null) => void;
  onDisconnect: () => void;
  onProtocol: (protocol: ProtocolChoice) => void;
  onAllLocations: () => void;
  onOpenSettings: (section: Section) => void;
  onRefresh: () => void;
  onShareStats: (yes: boolean) => void;
}

const protocolNames: Record<string, string> = { xray: 'V2Ray', wireguard: 'WireGuard', openvpn: 'OpenVPN', l2tp: 'L2TP' };

// The protocols this account has that run on this system, in the order Auto tries them.
export function protocolChoices(profile: AppProfile): ProtocolChoice[] {
  const have = new Set<ProtocolChoice>();
  for (const c of profile.configs) {
    const engine = engineOf(c);
    if (!engine) continue;
    if (c.protocol === 'wireguard') have.add('wireguard');
    else if (engine === 'xray') have.add('xray');
    else have.add(engine);
  }
  return (['xray', 'wireguard', 'openvpn', 'l2tp'] as ProtocolChoice[]).filter((p) => have.has(p));
}

export function protocolName(protocol: string | undefined): string {
  if (!protocol) return '';
  return protocolNames[protocol] ?? protocol.toUpperCase();
}

function ProtocolSwitch({ t, profile, value, onChange }: { t: Translate; profile: AppProfile; value: ProtocolChoice; onChange: (p: ProtocolChoice) => void }) {
  const choices = protocolChoices(profile);
  if (choices.length === 0) return null;
  const all: ProtocolChoice[] = ['auto', ...choices];
  return (
    <div className="proto-switch" role="radiogroup" aria-label={t('protocol')}>
      {all.map((p) => (
        <button key={p} type="button" role="radio" aria-checked={value === p} className={value === p ? 'on' : ''} onClick={() => onChange(p)}>
          {p === 'auto' ? t('autoShort') : protocolNames[p]}
        </button>
      ))}
    </div>
  );
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

const stageOrder: ConnectStage[] = ['preparing', 'starting', 'testing', 'securing'];

// The connect button: a ring when off, a ring that runs while connecting, filled and glowing when on.
function PowerOrb({ t, state, blocking, onClick }: { t: Translate; state: Status['state']; blocking?: boolean; onClick: () => void }) {
  const label = state === 'connected' || blocking ? t('disconnect') : state === 'connecting' ? t('cancel') : t('quickConnect');
  return (
    <button type="button" className={`orb orb-${blocking ? 'blocking' : state}`} onClick={onClick} disabled={state === 'disconnecting'} aria-label={label} title={label}>
      <svg className="orb-ring" viewBox="0 0 120 120" aria-hidden>
        <circle className="orb-track" cx="60" cy="60" r="54" />
        <circle className="orb-arc" cx="60" cy="60" r="54" />
      </svg>
      <span className="orb-core">
        <PowerIcon />
      </span>
    </button>
  );
}

function ConnectSteps({ t, status }: { t: Translate; status: Status }) {
  const at = stageOrder.indexOf(status.stage ?? 'preparing');
  return (
    <div className="steps" aria-live="polite">
      <ol>
        {stageOrder.map((stage, i) => (
          <li key={stage} className={i < at ? 'done' : i === at ? 'now' : ''}>
            <span />
          </li>
        ))}
      </ol>
      <div className="steps-text">
        {t(`stage.${status.stage ?? 'preparing'}`)}
        {status.attempts && status.attempts > 1 && status.attempt ? <small> · {t('attemptOf', { n: status.attempt, m: status.attempts })}</small> : null}
      </div>
    </div>
  );
}

export function Home(props: Props) {
  const { t, lang, profile, status, settings, activity } = props;
  const connected = status.state === 'connected';
  const busy = status.state === 'connecting' || status.state === 'disconnecting';
  const now = useNow(connected);

  const usable = useMemo(() => new Set(usableLocationIds(profile)), [profile]);
  const byId = useMemo(() => new Map(profile.locations.map((l) => [l.id, l])), [profile]);
  const shownId = status.state === 'disconnected' && !status.blocking ? settings.locationId : (status.serverId ?? status.locationId ?? null);
  const shown: AppLocation | undefined = shownId === null ? undefined : byId.get(shownId);

  const markers = useMemo(() => {
    const out: MapMarker[] = [];
    for (const l of profile.locations) {
      if (!usable.has(l.id)) continue;
      const p = countryPoint(l.countryCode);
      if (!p) continue;
      const kind = connected && l.id === shownId ? 'connected' : l.id === shownId ? 'selected' : 'server';
      out.push({ key: String(l.id), x: p.x, y: p.y, kind });
    }
    return out;
  }, [profile, usable, connected, shownId]);

  const focus = useMemo(() => {
    const own = shown ? countryPoint(shown.countryCode) : null;
    if (own) return own;
    if (markers.length === 0) return { x: 0.55, y: 0.42 };
    return { x: markers.reduce((s, m) => s + m.x, 0) / markers.length, y: markers.reduce((s, m) => s + m.y, 0) / markers.length };
  }, [shown, markers]);

  const title = shown ? locationLabel(shown, lang) : t('fastest');
  const stateText = status.blocking ? t('blockingShort') : connected ? t('connected') : status.state === 'connecting' ? t('connecting') : status.state === 'disconnecting' ? t('disconnecting') : t('notConnected');
  const tone = connected ? 'ok' : busy ? 'busy' : status.blocking ? 'warn' : 'bad';
  const target: AppLocation | undefined = settings.locationId === null ? undefined : byId.get(settings.locationId);
  const usedProtocol = protocolName(status.protocol);
  const press = () => (connected || status.blocking || status.state === 'connecting' ? props.onDisconnect() : props.onConnect(settings.locationId));
  const problem = !status.blocking && (status.error ?? (status.notice === 'stalled' || status.notice === 'no_traffic' ? status.notice : undefined));
  const renewUrl = profile.renewUrl || profile.supportUrl;

  return (
    <div className="home">
      {profile.stats && settings.shareStats === null && <StatsConsent t={t} onAnswer={props.onShareStats} />}
      <div className="home-top">
        <section className={`control card-glass tone-${tone}`}>
          <div className="control-head">
            <span className={`state-chip ${tone}`}>
              <i />
              {stateText}
            </span>
            {connected && status.since ? (
              <span className="timer" dir="ltr">
                {clock(now - status.since)}
              </span>
            ) : null}
          </div>
          <PowerOrb t={t} state={status.state} blocking={status.blocking} onClick={press} />
          {status.state === 'connecting' ? (
            <ConnectSteps t={t} status={status} />
          ) : (
            <div className="control-sub">
              {connected ? (
                <span dir="ltr">
                  {usedProtocol} · {status.configName}
                </span>
              ) : (
                <span className="muted">{status.blocking ? t('blocking') : t('tapToConnect')}</span>
              )}
            </div>
          )}
          <button type="button" className="location-pick wide" onClick={props.onAllLocations} title={t('changeLocation')}>
            <Flag code={target ? target.countryCode : null} size={30} />
            <span className="pick-text">
              <b>{target ? locationLabel(target, lang) : t('fastest')}</b>
              <small>{target?.city || t('changeLocation')}</small>
            </span>
            <ChevronIcon />
          </button>
          <ProtocolSwitch t={t} profile={profile} value={settings.protocol} onChange={props.onProtocol} />
        </section>

        <section className={connected ? 'map-card live-on' : 'map-card'}>
          <WorldMap markers={markers} focus={focus} rtl={lang === 'fa'} />
          <div className="map-caption">
            <Flag code={shown ? shown.countryCode : null} size={44} />
            <div>
              <h1>{title}</h1>
              <span className="muted">{shown?.city || (shown ? '' : t('fastestHint'))}</span>
            </div>
          </div>
          <div className="map-badges">
            <span className={settings.killSwitch ? 'badge-on' : ''}>
              <ShieldIcon off={!settings.killSwitch} /> {t('killSwitch')}
            </span>
            {settings.iranDirect && <span className="badge-on">{t('iranDirectShort')}</span>}
          </div>
        </section>
      </div>

      {problem && <ErrorCard {...props} error={problem} protocol={usedProtocol} renewUrl={renewUrl} supportUrl={profile.supportUrl} />}
      {status.notice === 'switched' && <div className="banner info">{t('notice.switched', { protocol: usedProtocol })}</div>}
      {status.notice && !['stalled', 'switched', 'no_traffic'].includes(status.notice) && <div className="banner warn">{t(`notice.${status.notice}`)}</div>}

      {connected && <LivePanel t={t} samples={props.live} protocol={usedProtocol} />}

      <Recents {...props} byId={byId} usable={usable} />

      <div className="home-grid">
        <PlanCard t={t} profile={profile} fetchedAt={props.fetchedAt} renewUrl={renewUrl} onOpen={() => props.onOpenSettings('account')} />
        <Statistics t={t} lang={lang} activity={activity} />
        <Protection t={t} settings={settings} onOpen={props.onOpenSettings} />
      </div>
    </div>
  );
}

// An error with its support number, in words, with what can be done about it right there.
function ErrorCard({ t, error, protocol, settings, renewUrl, supportUrl, onConnect, onProtocol, onAllLocations, onOpenSettings, onRefresh }: Props & { error: string; protocol: string; renewUrl?: string; supportUrl?: string }) {
  const info = errorInfo(error);
  const text = error === 'stalled' ? t('notice.stalled', { protocol }) : error === 'no_traffic' ? t('notice.no_traffic') : errorText(t, error);
  const actions: Record<ErrorAction, (() => void) | null> = {
    retry: () => onConnect(settings.locationId),
    auto: settings.protocol !== 'auto' ? () => onProtocol('auto') : null,
    location: onAllLocations,
    diagnose: () => onOpenSettings('support'),
    report: () => onOpenSettings('support'),
    renew: renewUrl ? () => void window.dt.openExternal(renewUrl) : null,
    refresh: onRefresh,
    signIn: null,
    support: supportUrl ? () => void window.dt.openExternal(supportUrl) : null,
  };
  const shown = info.actions.filter((a) => actions[a]);
  return (
    <section className={`error-card ${error.startsWith('plan_') ? 'plan' : ''}`} role="alert">
      <div className="error-icon">
        <AlertIcon />
      </div>
      <div className="error-body">
        <div className="error-title">
          <b>{t(`errorTitle.${errorGroup(info.code)}`)}</b>
          <code dir="ltr">{info.code}</code>
        </div>
        <p>{text}</p>
      </div>
      {shown.length > 0 && (
        <div className="error-actions">
          {shown.map((a, i) => (
            <button key={a} type="button" className={i === 0 ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'} onClick={() => actions[a]?.()}>
              {t(`action.${a}`)}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

function errorGroup(code: string): string {
  return ({ '1': 'plan', '2': 'connect', '3': 'network', '4': 'device' } as Record<string, string>)[code.charAt(3)] ?? 'other';
}

function StatsConsent({ t, onAnswer }: { t: Translate; onAnswer: (yes: boolean) => void }) {
  return (
    <section className="consent card-glass">
      <div className="consent-icon">
        <ChartIcon />
      </div>
      <div className="consent-text">
        <b>{t('statsAskTitle')}</b>
        <p className="muted">{t('statsAskText')}</p>
      </div>
      <div className="consent-actions">
        <button type="button" className="btn btn-primary btn-sm" onClick={() => onAnswer(true)}>
          {t('statsYes')}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onAnswer(false)}>
          {t('statsNo')}
        </button>
      </div>
    </section>
  );
}

function Recents({ t, lang, profile, pings, activity, onConnect, onAllLocations, byId, usable }: Props & { byId: Map<number, AppLocation>; usable: Set<number> }) {
  const recent = activity.recents.filter((id): id is number => id !== null && usable.has(id) && byId.has(id));
  const suggested = groupLocations(profile, pings, 'all', '', lang).flatMap((g) => g.items.map((i) => i.location.id));
  const ids = [...new Set([...recent, ...suggested])].slice(0, 6);
  if (ids.length === 0) return null;
  return (
    <section>
      <div className="section-head">
        <h3>{recent.length > 0 ? t('recents') : t('suggested')}</h3>
        <button type="button" className="link-btn" onClick={onAllLocations}>
          {t('allLocations')} <NextIcon />
        </button>
      </div>
      <div className="recents">
        <button type="button" className="recent-card" onClick={() => onConnect(null)}>
          <Flag code={null} size={34} />
          <strong>{t('fastestShort')}</strong>
          <small>{t('fastest')}</small>
        </button>
        {ids.map((id) => {
          const l = byId.get(id) as AppLocation;
          return (
            <button key={id} type="button" className="recent-card" onClick={() => onConnect(id)}>
              <Flag code={l.countryCode} size={34} />
              <strong>{locationLabel(l, lang)}</strong>
              <small>{l.city || ' '}</small>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function Statistics({ t, lang, activity }: { t: Translate; lang: Language; activity: Activity }) {
  const days = lastDays(activity, 7);
  const max = Math.max(3600, ...days.map((d) => d.seconds));
  const total = days.reduce((s, d) => s + d.seconds, 0);
  const weekday = new Intl.DateTimeFormat(lang === 'fa' ? 'fa-IR' : 'en-US', { weekday: 'short' });
  return (
    <section className="card card-glass stats">
      <div className="card-head">
        <h3>{t('timeConnected')}</h3>
        <span className="muted">
          {t('thisWeek')}: <b>{spent(t, total)}</b>
        </span>
      </div>
      <div className="bars">
        {days.map((d, i) => (
          <div key={d.key} className={i === days.length - 1 ? 'bar today' : 'bar'} title={spent(t, d.seconds)}>
            <div className="bar-track">
              <div className="bar-fill" style={{ height: `${Math.max(2, (d.seconds / max) * 100)}%` }} />
            </div>
            <span>{weekday.format(new Date(`${d.key}T12:00:00`))}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

// "just now", "5 min ago": when the subscription was last fetched.
export function ago(t: Translate, at: number, now = Date.now()): string {
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return t('justNow');
  if (min < 60) return t('minutesAgo', { n: min });
  return t('hoursAgo', { n: Math.floor(min / 60) });
}

// The plan at a glance: a ring of the traffic used (amber from 80%, red from 95%), the days left and
// the Renew button when the panel gives one.
function PlanCard({ t, profile, fetchedAt, renewUrl, onOpen }: { t: Translate; profile: AppProfile; fetchedAt: number; renewUrl?: string; onOpen: () => void }) {
  const a = profile.account;
  const u = usageOf(a);
  const r = 46;
  const c = 2 * Math.PI * r;
  const days = a.expiryTime > 0 ? daysLeft(a.expiryTime) : null;
  const ending = (days !== null && days <= 3) || u.level !== 'ok';
  return (
    <section className={`card card-glass plan-card ${u.level}`}>
      <div className="card-head">
        <h3>{t('yourAccount')}</h3>
        <span className={a.enabled ? 'pill ok' : 'pill bad'}>{a.enabled ? t('active') : t('inactive')}</span>
      </div>
      <div className="plan-body">
        <div className="ring" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={u.percent ?? undefined}>
          <svg viewBox="0 0 110 110" aria-hidden>
            <circle className="ring-track" cx="55" cy="55" r={r} />
            <circle className="ring-fill" cx="55" cy="55" r={r} strokeDasharray={`${((u.percent ?? 100) / 100) * c} ${c}`} />
          </svg>
          <div className="ring-text">
            <b dir="ltr">{u.percent === null ? '∞' : `${u.percent}%`}</b>
            <small>{t('traffic')}</small>
          </div>
        </div>
        <div className="plan-facts">
          <div>
            <small className="muted">{t('trafficUsed')}</small>
            <b dir="ltr">
              {bytes(u.used)}
              {u.total > 0 ? ` / ${bytes(u.total)}` : ''}
            </b>
          </div>
          <div>
            <small className="muted">{t('timeLeft')}</small>
            <b>{days !== null ? t('daysLeft', { n: days }) : a.expiryTime < 0 ? t('firstUse') : t('never')}</b>
          </div>
          <div className="plan-split muted">
            <span>
              <ArrowUpIcon /> <span dir="ltr">{bytes(a.upload)}</span>
            </span>
            <span>
              <ArrowDownIcon /> <span dir="ltr">{bytes(a.download)}</span>
            </span>
          </div>
        </div>
      </div>
      <div className="plan-actions">
        {renewUrl && (
          <button type="button" className={ending ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'} onClick={() => void window.dt.openExternal(renewUrl)}>
            {t('renew')}
          </button>
        )}
        <button type="button" className="btn btn-ghost btn-sm" onClick={onOpen}>
          {t('account')}
        </button>
        {fetchedAt > 0 && <small className="muted updated">{t('updatedAgo', { when: ago(t, fetchedAt) })}</small>}
      </div>
    </section>
  );
}

function Protection({ t, settings, onOpen }: { t: Translate; settings: Settings; onOpen: (s: Section) => void }) {
  const items: [string, boolean, Section][] = [
    [t('killSwitch'), settings.killSwitch, 'killswitch'],
    [t('adBlock'), settings.adBlock, 'connection'],
    [t('webrtc'), settings.webrtcProtection, 'privacy'],
    [t('splitTunneling'), settings.splitTunneling || settings.iranDirect, 'split'],
  ];
  return (
    <div className="card card-glass list-card">
      {items.map(([label, on, section]) => (
        <button key={label} type="button" className="list-item" onClick={() => onOpen(section)}>
          <span>{label}</span>
          <span className={on ? 'pill ok' : 'pill bad'}>{on ? t('on') : t('off')}</span>
          <NextIcon />
        </button>
      ))}
    </div>
  );
}
