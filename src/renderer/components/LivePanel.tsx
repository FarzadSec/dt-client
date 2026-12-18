import { useMemo, useRef, useState, type PointerEvent } from 'react';

import type { LiveSample } from '../../shared/types';
import { bytes } from '../format';
import type { Translate } from '../i18n';
import { ArrowDownIcon, ArrowUpIcon, PulseIcon } from './Icons';

// Bytes per second as a short rate: "1.4 MB/s".
export function rate(n: number): string {
  if (n < 1024) return `${Math.round(n)} B/s`;
  const units = ['KB/s', 'MB/s', 'GB/s'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

export type Quality = 'excellent' | 'good' | 'fair' | 'poor' | 'none';

export interface LiveStats {
  ping: number | null;
  avg: number | null;
  jitter: number | null;
  // Share of test pages that did not come back, 0-100; null before the first one was asked.
  loss: number | null;
  rx: number;
  tx: number;
  received: number;
  sent: number;
  quality: Quality;
}

// The figures above the chart, from the last minute's samples (a sample a second; a test page every
// few seconds, null where it timed out) and the whole connection's for the totals.
export function liveStats(samples: LiveSample[], windowSize = 60): LiveStats {
  const recent = samples.slice(-windowSize);
  const probed = recent.filter((s) => s.ms !== undefined);
  const answered = probed.map((s) => s.ms).filter((ms): ms is number => typeof ms === 'number');
  const last = [...recent].reverse().find((s) => s.ms !== undefined);
  const avg = answered.length > 0 ? Math.round(answered.reduce((a, b) => a + b, 0) / answered.length) : null;
  let jitter: number | null = null;
  if (answered.length > 1) {
    let sum = 0;
    for (let i = 1; i < answered.length; i++) sum += Math.abs(answered[i] - answered[i - 1]);
    jitter = Math.round(sum / (answered.length - 1));
  }
  const loss = probed.length > 0 ? Math.round(((probed.length - answered.length) / probed.length) * 100) : null;
  let quality: Quality = 'none';
  if (avg !== null && loss !== null) {
    if (avg < 150 && loss < 2) quality = 'excellent';
    else if (avg < 300 && loss < 6) quality = 'good';
    else if (avg < 600 && loss < 15) quality = 'fair';
    else quality = 'poor';
  } else if (loss === 100) quality = 'poor';
  const latest = recent[recent.length - 1];
  return {
    ping: last?.ms ?? null,
    avg,
    jitter,
    loss,
    rx: latest?.rx ?? 0,
    tx: latest?.tx ?? 0,
    received: samples.reduce((a, s) => a + s.rx, 0),
    sent: samples.reduce((a, s) => a + s.tx, 0),
    quality,
  };
}

// A smooth line through the points that never overshoots them (monotone cubic), so a spike stays a
// spike and the curve never dips below zero between two low points.
export function smoothPath(points: { x: number; y: number }[]): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M${points[0].x.toFixed(1)},${points[0].y.toFixed(1)}`;
  const n = points.length;
  const d: number[] = [];
  for (let i = 0; i < n - 1; i++) d.push((points[i + 1].y - points[i].y) / (points[i + 1].x - points[i].x || 1));
  const m: number[] = [d[0]];
  for (let i = 1; i < n - 1; i++) m.push(d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2);
  m.push(d[n - 2]);
  let path = `M${points[0].x.toFixed(1)},${points[0].y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const p = points[i];
    const q = points[i + 1];
    const h = (q.x - p.x) / 3;
    path += ` C${(p.x + h).toFixed(1)},${(p.y + m[i] * h).toFixed(1)} ${(q.x - h).toFixed(1)},${(q.y - m[i + 1] * h).toFixed(1)} ${q.x.toFixed(1)},${q.y.toFixed(1)}`;
  }
  return path;
}

const W = 600;
const PING_H = 132;
const NET_H = 52;
const SPAN = 90;

function niceMax(v: number): number {
  for (const step of [100, 200, 300, 500, 800, 1000, 1500, 2000, 3000, 5000]) if (v <= step) return step;
  return Math.ceil(v / 1000) * 1000;
}

// The connection while it is up: the ping and its quality, jitter and loss, the speed each way, and
// the last minute and a half drawn as a ping curve over a band of traffic, with the value under the pointer.
export function LivePanel({ t, samples, protocol }: { t: Translate; samples: LiveSample[]; protocol: string }) {
  const stats = useMemo(() => liveStats(samples), [samples]);
  const shown = samples.slice(-SPAN);
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<HTMLDivElement | null>(null);

  const chart = useMemo(() => {
    const x = (i: number) => ((i + (SPAN - shown.length)) / (SPAN - 1)) * W;
    const pings = shown.map((s, i) => ({ i, ms: s.ms })).filter((p) => p.ms !== undefined);
    const ok = pings.filter((p): p is { i: number; ms: number } => typeof p.ms === 'number');
    const top = niceMax(Math.max(150, ...ok.map((p) => p.ms)) * 1.15);
    const py = (ms: number) => 10 + (1 - Math.min(1, ms / top)) * (PING_H - 22);
    const pts = ok.map((p) => ({ x: x(p.i), y: py(p.ms) }));
    const line = smoothPath(pts);
    const area = pts.length > 1 ? `${line} L${pts[pts.length - 1].x.toFixed(1)},${PING_H} L${pts[0].x.toFixed(1)},${PING_H} Z` : '';
    const peak = Math.max(32 * 1024, ...shown.map((s) => Math.max(s.rx, s.tx)));
    const ny = (v: number) => NET_H - 2 - (v / peak) * (NET_H - 8);
    const netPts = (key: 'rx' | 'tx') => shown.map((s, i) => ({ x: x(i), y: ny(s[key]) }));
    const down = netPts('rx');
    const downLine = smoothPath(down);
    const downArea = down.length > 1 ? `${downLine} L${down[down.length - 1].x.toFixed(1)},${NET_H} L${down[0].x.toFixed(1)},${NET_H} Z` : '';
    return {
      x,
      top,
      guides: [top / 3, (top * 2) / 3].map((v) => ({ y: py(v), label: Math.round(v) })),
      line,
      area,
      misses: pings.filter((p) => p.ms === null).map((p) => x(p.i)),
      last: pts[pts.length - 1],
      downArea,
      downLine,
      upLine: smoothPath(netPts('tx')),
    };
  }, [shown]);

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const rect = box.current?.getBoundingClientRect();
    if (!rect || shown.length === 0) return;
    const fx = ((e.clientX - rect.left) / rect.width) * W;
    let best = 0;
    for (let i = 0; i < shown.length; i++) if (Math.abs(chart.x(i) - fx) < Math.abs(chart.x(best) - fx)) best = i;
    setHover(best);
  };
  const at = hover !== null ? shown[hover] : null;
  const fmt = (ms: number | null, unit = 'ms') => (ms === null ? '—' : `${ms} ${unit}`);

  return (
    <section className={`live-panel q-${stats.quality}`}>
      <div className="live-figures">
        <div className="live-ping-figure">
          <span className="live-label">
            <PulseIcon /> {t('livePing')}
          </span>
          <div className="live-big" dir="ltr">
            {stats.ping === null ? (stats.loss === 100 ? t('timeout') : '…') : stats.ping}
            {stats.ping !== null && <small>ms</small>}
          </div>
          <span className={`quality-chip q-${stats.quality}`}>{t(`quality.${stats.quality}`)}</span>
        </div>
        <div className="live-metrics">
          <div className="metric">
            <span>{t('avgPing')}</span>
            <b dir="ltr">{fmt(stats.avg)}</b>
          </div>
          <div className="metric">
            <span>{t('jitter')}</span>
            <b dir="ltr">{fmt(stats.jitter)}</b>
          </div>
          <div className="metric">
            <span>{t('packetLoss')}</span>
            <b dir="ltr" className={stats.loss !== null && stats.loss >= 10 ? 'bad' : ''}>
              {stats.loss === null ? '—' : `${stats.loss}%`}
            </b>
          </div>
          <div className="metric">
            <span>{t('protocol')}</span>
            <b dir="ltr">{protocol || '—'}</b>
          </div>
        </div>
        <div className="live-speeds">
          <div className="speed down">
            <ArrowDownIcon />
            <div>
              <b dir="ltr">{rate(stats.rx)}</b>
              <small dir="ltr">{bytes(stats.received)}</small>
            </div>
          </div>
          <div className="speed up">
            <ArrowUpIcon />
            <div>
              <b dir="ltr">{rate(stats.tx)}</b>
              <small dir="ltr">{bytes(stats.sent)}</small>
            </div>
          </div>
        </div>
      </div>
      <div className="live-plot" dir="ltr" ref={box} onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
        <div className="plot-ping-wrap">
          <svg className="plot-ping" viewBox={`0 0 ${W} ${PING_H}`} preserveAspectRatio="none" aria-hidden>
            <defs>
              <linearGradient id="pingFill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" style={{ stopColor: 'var(--q-color)', stopOpacity: 0.42 }} />
                <stop offset="100%" style={{ stopColor: 'var(--q-color)', stopOpacity: 0 }} />
              </linearGradient>
            </defs>
            {chart.guides.map((g) => (
              <line key={g.label} className="guide" x1={0} x2={W} y1={g.y} y2={g.y} />
            ))}
            {chart.area && <path className="ping-area" d={chart.area} fill="url(#pingFill)" />}
            {chart.line && <path className="ping-line" d={chart.line} vectorEffect="non-scaling-stroke" />}
            {chart.misses.map((mx, i) => (
              <rect key={`m${i}`} className="miss" x={mx - 1.5} y={PING_H - 10} width={3} height={8} rx={1.5} />
            ))}
            {hover !== null && <line className="cursor" x1={chart.x(hover)} x2={chart.x(hover)} y1={0} y2={PING_H} vectorEffect="non-scaling-stroke" />}
          </svg>
          {chart.guides.map((g) => (
            <span key={g.label} className="guide-label" style={{ top: `${(g.y / PING_H) * 100}%` }}>
              {g.label} ms
            </span>
          ))}
          {chart.last && <span className="ping-dot" style={{ left: `${(chart.last.x / W) * 100}%`, top: `${(chart.last.y / PING_H) * 100}%` }} />}
        </div>
        <svg className="plot-net" viewBox={`0 0 ${W} ${NET_H}`} preserveAspectRatio="none" aria-hidden>
          {chart.downArea && <path className="net-down" d={chart.downArea} />}
          {chart.upLine && <path className="net-up" d={chart.upLine} vectorEffect="non-scaling-stroke" />}
          {hover !== null && <line className="cursor" x1={chart.x(hover)} x2={chart.x(hover)} y1={0} y2={NET_H} vectorEffect="non-scaling-stroke" />}
        </svg>
        <div className="plot-axis">
          <bdi>{t('secondsAgo', { n: SPAN })}</bdi>
          <bdi>{t('now')}</bdi>
        </div>
        {at && hover !== null && (
          <div className="plot-tip" style={{ left: `${(chart.x(hover) / W) * 100}%` }}>
            <b>
              <bdi>{at.ms === undefined ? '' : at.ms === null ? t('timeout') : `${at.ms} ms`}</bdi>
            </b>
            <span>
              ↓ {rate(at.rx)} · ↑ {rate(at.tx)}
            </span>
            <small>
              <bdi>{t('secondsAgo', { n: shown.length - 1 - hover })}</bdi>
            </small>
          </div>
        )}
      </div>
    </section>
  );
}
