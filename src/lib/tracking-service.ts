import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';

/**
 * The day's audio (session-audio.ts) has no notification of its own on
 * Android: it records under the tracking service and its one notification,
 * "OneRoot is tracking your day". For that, the tracking service has to hold
 * the microphone as well as location - patched in
 * patches/expo-location+19.0.8.patch.
 *
 * Android only lets the service take the microphone while the app is on
 * screen and the permission is granted, so this is called then: at START /
 * RESUME, and whenever the app comes back while the day is recording.
 */
type PatchedLocation = { oneRootClaimMicrophoneAsync?: () => Promise<boolean> };

const location =
  Platform.OS === 'android' ? requireOptionalNativeModule<PatchedLocation>('ExpoLocation') : null;

/**
 * Let the running tracking service hold the microphone. True when it does,
 * and always true where there is nothing to claim (iOS, which records the day
 * under its background audio mode instead).
 */
export async function claimMicForTracking(): Promise<boolean> {
  if (Platform.OS !== 'android') return true;
  try {
    return !!(await location?.oneRootClaimMicrophoneAsync?.());
  } catch {
    return false;
  }
}
