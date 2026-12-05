import * as Application from 'expo-application';
import Constants from 'expo-constants';
import * as Updates from 'expo-updates';

/** The app's version, from app.json ("1.0.1") - never typed by hand on a screen. */
export const appVersion: string = Constants.expoConfig?.version ?? Application.nativeApplicationVersion ?? '';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * "4 Dec 11:12 AM". Built by hand rather than with toLocaleString: what Hermes
 * prints for a locale varies by device (am / a.m. / 24-hour), and this line
 * should read the same on every phone.
 */
export function dateTimeLabel(at: Date): string {
  const h = at.getHours();
  const hour = h % 12 || 12;
  const mins = String(at.getMinutes()).padStart(2, '0');
  return `${at.getDate()} ${MONTHS[at.getMonth()]} ${hour}:${mins} ${h < 12 ? 'AM' : 'PM'}`;
}

/**
 * When the code now running was made: the over-the-air update's date and time,
 * or the build's own when no update has been applied yet. "4 Dec 11:12 AM".
 */
export function lastUpdatedDate(): string | null {
  const at = Updates.createdAt;
  if (!at) return null;
  return dateTimeLabel(at);
}

/** "v1.0.1 · 4 Dec 11:12 AM" - the version with the last update's date and time next to it. */
export function versionWithDate(): string {
  const date = __DEV__ ? 'dev' : lastUpdatedDate();
  return [`v${appVersion}`, date].filter(Boolean).join(' · ');
}
