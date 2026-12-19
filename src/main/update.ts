import type { Os } from '../shared/platform';
import type { UpdateInfo } from '../shared/types';

// The public download page every release is published to (README with every system's file).
export const downloadRepo = 'DataCraft-Team/DT-Connect';
export const downloadPage = `https://github.com/${downloadRepo}`;

function parts(version: string): number[] {
  return version.replace(/^v/i, '').split(/[.-]/).slice(0, 3).map((p) => Number.parseInt(p, 10) || 0);
}

export function isNewer(latest: string, current: string): boolean {
  const a = parts(latest);
  const b = parts(current);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

// Windows takes the installer straight away; macOS and Linux have more than one file, so the download
// page with its steps (macOS's Terminal command, a package per distribution).
export function updateUrl(os: Os): string {
  return os === 'windows' ? `${downloadPage}/releases/latest/download/DT-Connect-Setup.exe` : downloadPage;
}

// The newest release on the download page, when it is newer than this version.
export async function checkUpdate(current: string, os: Os, userAgent: string, fetchImpl: typeof fetch = fetch): Promise<UpdateInfo | null> {
  const res = await fetchImpl(`https://api.github.com/repos/${downloadRepo}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': userAgent },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { tag_name?: unknown; draft?: unknown; prerelease?: unknown };
  if (typeof body.tag_name !== 'string' || body.draft === true || body.prerelease === true) return null;
  const version = body.tag_name.replace(/^v/i, '');
  return isNewer(version, current) ? { version, url: updateUrl(os) } : null;
}
