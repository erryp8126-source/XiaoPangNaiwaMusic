const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9a-z-]+(?:\.[0-9a-z-]+)*))?(?:\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)?$/i;

export function compareSemver(remote: string, local: string): number {
  const a = SEMVER.exec(remote.trim());
  const b = SEMVER.exec(local.trim());
  if (!a || !b) return 0;
  const compare = (x: string, y: string) => x === y ? 0 : x > y ? 1 : -1;
  const compareNumeric = (x: string, y: string) => Math.sign(x.length - y.length) || compare(x, y);
  const pre = [a, b].map((version) => version[4]?.split('.') ?? []);
  if (pre.some((parts) => parts.some((part) => /^0\d+$/.test(part)))) return 0;
  for (let i = 1; i <= 3; i++) {
    const order = compareNumeric(a[i], b[i]);
    if (order) return order;
  }
  const [left, right] = pre;
  if (!left.length || !right.length) return Number(!left.length) - Number(!right.length);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const x = left[i], y = right[i];
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    const order = xn && yn ? compareNumeric(x, y) : xn !== yn ? (xn ? -1 : 1) : compare(x, y);
    if (order) return order;
  }
  return Math.sign(left.length - right.length);
}

export const UPDATE_CHECK_INTERVAL = 12 * 60 * 60 * 1000;
export const UPDATE_SNOOZE_INTERVAL = 24 * 60 * 60 * 1000;

export function canCheckAutomatically(state: {
  home: boolean;
  disclaimerAgreed: boolean;
  onboarding: boolean;
  announcement: boolean;
  lastCheck: number;
  now: number;
}): boolean {
  return state.home && state.disclaimerAgreed && !state.onboarding && !state.announcement &&
    (!state.lastCheck || state.now - state.lastCheck >= UPDATE_CHECK_INTERVAL);
}

export function shouldPromptUpdate(state: {
  remote: string;
  local: string;
  ignoredThrough: string;
  remindAt: number;
  now: number;
  manual?: boolean;
}): boolean {
  return compareSemver(state.remote, state.local) > 0 && (state.manual ||
    ((!state.ignoredThrough || compareSemver(state.remote, state.ignoredThrough) > 0) &&
      state.now >= state.remindAt));
}
