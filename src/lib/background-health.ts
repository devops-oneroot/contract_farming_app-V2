import AsyncStorage from '@react-native-async-storage/async-storage';
import { requireOptionalNativeModule } from 'expo';
import * as Application from 'expo-application';
import * as Device from 'expo-device';
import { Linking, Platform } from 'react-native';

type IntentLauncherModule = typeof import('expo-intent-launcher');

/**
 * expo-intent-launcher, loaded on first use - or null where the installed
 * build has no such native module.
 *
 * It was added after the APK the field staff have (24 Nov), and OTA updates
 * still reach that APK. Imported at the top of this file, its native lookup
 * threw at start-up, so every update crashed on launch and expo-updates
 * rolled the phone back to the previous update - it looked as if the OTA had
 * never arrived. On such builds the settings shortcuts below simply do
 * nothing until the phone gets a newer APK.
 */
function intentLauncher(): IntentLauncherModule | null {
  if (Platform.OS !== 'android') return null;
  if (!requireOptionalNativeModule('ExpoIntentLauncher')) return null;
  try {
    return require('expo-intent-launcher') as IntentLauncherModule;
  } catch {
    return null;
  }
}

/**
 * Keeping the day alive for its whole length.
 *
 * Tracking and recording run in foreground services, which survive the app
 * being backgrounded or the phone locked. What ends them early is the OS
 * KILLING the app - and that is almost always a battery optimiser, not a bug:
 *
 *   - Stock Android "optimises" an app it thinks is idle (Doze). Asking the
 *     user to exempt us (REQUEST_IGNORE_BATTERY_OPTIMIZATIONS) stops that.
 *   - Xiaomi/Redmi (MIUI), Oppo/Realme (ColorOS), Vivo (FuntouchOS) and some
 *     Samsungs kill background apps far harder, and also need "Autostart"
 *     turned on - a per-maker setting no Android API can set for us. We can
 *     only open the right screen and tell the agent what to tap.
 *
 * None of this touches iOS, where the foreground service model does not exist
 * and the OS manages background audio/location itself.
 */

/** Asked for the battery exemption once already (the system only shows it once anyway). */
const ASKED_BATTERY_KEY = 'oneroot.bg.askedBatteryExemption';
/** Shown the maker-specific autostart help once. */
const SHOWN_OEM_KEY = 'oneroot.bg.shownOemHelp';

const pkg = Application.applicationId ?? 'com.oneroot.app';

/** Makers whose extra "Autostart" permission the agent must turn on by hand. */
const AGGRESSIVE = ['xiaomi', 'redmi', 'poco', 'oppo', 'realme', 'vivo', 'iqoo', 'honor', 'huawei', 'samsung', 'oneplus'];

export function isAggressiveOem() {
  const maker = (Device.manufacturer || Device.brand || '').toLowerCase();
  return AGGRESSIVE.some((m) => maker.includes(m));
}

/**
 * Ask the OS to stop battery-optimising OneRoot, so it is not killed mid-day.
 * Best effort: on anything but Android, or if asked before, it does nothing.
 * The system dialog is a one-time "Allow / Deny"; we never nag past the first.
 */
export async function requestBatteryExemption(force = false) {
  if (Platform.OS !== 'android') return;
  // Not on this build: leave it un-asked, so a newer APK still asks once.
  const IntentLauncher = intentLauncher();
  if (!IntentLauncher) return;
  if (!force) {
    const asked = await AsyncStorage.getItem(ASKED_BATTERY_KEY).catch(() => null);
    if (asked) return;
  }
  await AsyncStorage.setItem(ASKED_BATTERY_KEY, '1').catch(() => {});
  try {
    await IntentLauncher.startActivityAsync(IntentLauncher.ActivityAction.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, {
      data: `package:${pkg}`,
    });
  } catch {
    // Some makers hide the direct request: fall back to the exemption list.
    try {
      await IntentLauncher.startActivityAsync(IntentLauncher.ActivityAction.IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
    } catch {}
  }
}

/** Open this app's system settings page - where battery and autostart live on most makers. */
export async function openAppSettings() {
  const IntentLauncher = intentLauncher();
  if (IntentLauncher) {
    try {
      await IntentLauncher.startActivityAsync(IntentLauncher.ActivityAction.APPLICATION_DETAILS_SETTINGS, {
        data: `package:${pkg}`,
      });
      return;
    } catch {}
  }
  Linking.openSettings().catch(() => {});
}

/** Have we already shown this phone's maker-specific autostart help? */
export async function shouldShowOemHelp() {
  if (Platform.OS !== 'android' || !isAggressiveOem()) return false;
  const shown = await AsyncStorage.getItem(SHOWN_OEM_KEY).catch(() => null);
  return !shown;
}

export async function markOemHelpShown() {
  await AsyncStorage.setItem(SHOWN_OEM_KEY, '1').catch(() => {});
}

/** Short, maker-specific steps for the autostart / background setting the agent must enable. */
export function oemAutostartSteps(): string[] {
  const maker = (Device.manufacturer || Device.brand || '').toLowerCase();
  if (/xiaomi|redmi|poco/.test(maker))
    return [
      'Open Settings > Apps > Manage apps > OneRoot',
      'Turn ON "Autostart"',
      'Open "Battery saver" for OneRoot and set it to "No restrictions"',
    ];
  if (/oppo|realme/.test(maker))
    return [
      'Open Settings > Battery > OneRoot',
      'Turn ON "Allow background activity" and "Allow auto launch"',
      'In Settings > Apps > OneRoot, set battery usage to "Allow background activity"',
    ];
  if (/vivo|iqoo/.test(maker))
    return [
      'Open Settings > Battery > Background power consumption',
      'Allow OneRoot to run in the background',
      'In Settings > Apps > Autostart, turn ON OneRoot',
    ];
  if (/samsung/.test(maker))
    return [
      'Open Settings > Apps > OneRoot > Battery',
      'Set it to "Unrestricted"',
      'In Settings > Battery > Background usage limits, make sure OneRoot is NOT in "Sleeping/Deep sleeping apps"',
    ];
  if (/honor|huawei/.test(maker))
    return [
      'Open Settings > Apps > OneRoot > Battery',
      'Turn OFF "Manage automatically", then turn ON Auto-launch, Secondary launch and Run in background',
    ];
  if (/oneplus/.test(maker))
    return [
      'Open Settings > Apps > OneRoot > Battery',
      'Set it to "Don\'t optimize" / "Unrestricted"',
      'In Settings > Battery > More settings, turn OFF "Deep optimization" / "Sleep standby optimization"',
    ];
  return ['Open Settings > Apps > OneRoot > Battery', 'Set it to "Unrestricted" and allow background activity'];
}
