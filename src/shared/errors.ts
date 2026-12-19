import type { AppAccount } from './types';

// What a user can do about an error, offered as buttons beside it.
export type ErrorAction = 'retry' | 'auto' | 'location' | 'diagnose' | 'report' | 'renew' | 'refresh' | 'signIn' | 'support';

export interface ErrorInfo {
  // The number support asks for: DT-1xx the plan or account, DT-2xx connecting, DT-3xx the panel or the
  // network, DT-4xx this device's VPN components, DT-9xx anything else.
  code: string;
  actions: ErrorAction[];
}

const catalog: Record<string, [number, ErrorAction[]]> = {
  plan_expired: [101, ['renew', 'refresh', 'support']],
  plan_traffic: [102, ['renew', 'refresh', 'support']],
  plan_disabled: [103, ['refresh', 'support']],
  device_limit: [104, ['support']],
  bad_login: [105, ['support']],
  bad_session: [106, ['signIn']],
  app_disabled: [107, ['support']],
  no_account: [108, ['support']],
  auth_failed: [109, ['retry', 'refresh', 'support']],
  no_config: [201, ['auto', 'location', 'refresh']],
  all_failed: [202, ['retry', 'location', 'diagnose', 'report']],
  protocol_failed: [203, ['auto', 'location', 'report']],
  connection_lost: [204, ['retry', 'diagnose', 'report']],
  no_traffic: [205, ['auto', 'location', 'diagnose', 'report']],
  stalled: [206, ['auto', 'location', 'report']],
  network: [301, ['diagnose', 'retry']],
  not_found: [302, ['support']],
  bad_response: [303, ['diagnose', 'report']],
  too_many_attempts: [304, []],
  bad_link: [305, []],
  offline: [306, ['diagnose', 'retry']],
  helper_unreachable: [401, ['report']],
  helper_unreachable_macos: [401, ['report']],
  helper_error: [402, ['retry', 'report']],
  helper_unauthorized: [407, ['report']],
  engine_missing: [403, ['report']],
  openvpn_missing: [404, ['auto']],
  openvpn_missing_mac: [404, ['auto']],
  l2tp_plugin_missing: [405, ['auto']],
  reboot_for_l2tp: [406, ['auto']],
};

export function errorInfo(error: string): ErrorInfo {
  const [num, actions] = catalog[error] ?? [900, ['retry', 'report']];
  return { code: `DT-${num}`, actions };
}

// Why the plan cannot connect at all, from the profile alone: the panel turns an account off when
// its time or traffic runs out, so the reason is read from what is left of them.
export function planBlock(account: AppAccount, now = Date.now()): 'plan_expired' | 'plan_traffic' | 'plan_disabled' | null {
  if (account.expiryTime > 0 && account.expiryTime <= now) return 'plan_expired';
  if (account.total > 0 && account.upload + account.download >= account.total) return 'plan_traffic';
  return account.enabled ? null : 'plan_disabled';
}
