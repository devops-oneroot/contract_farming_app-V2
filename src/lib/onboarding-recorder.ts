import AsyncStorage from '@react-native-async-storage/async-storage';
import { AudioModule, RecordingPresets, setAudioModeAsync, type AudioMode, type AudioRecorder } from 'expo-audio';
import { Directory, File, Paths } from 'expo-file-system';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';

import { api } from './api';
import { requestBatteryExemption } from './background-health';

/**
 * Speech, in a format a browser can actually play.
 *
 * NOT `RecordingPresets.LOW_QUALITY`: on Android that yields .3gp/amr_nb, which
 * Cloudinary refuses and no browser can play — the dashboard needs to open these
 * in an <audio> tag. HIGH_QUALITY is .m4a/AAC everywhere; mono at 64 kbps keeps
 * it to roughly half a megabyte per minute, which a field connection can carry.
 */
export const SPEECH_PRESET = {
  ...RecordingPresets.HIGH_QUALITY,
  numberOfChannels: 1,
  bitRate: 64000,
};

/** The stored file keeps the upload's extension, so send the real one. */
export function fileMeta(uri: string, base = 'onboarding') {
  const ext = (uri.split('.').pop() || 'm4a').split('?')[0].toLowerCase();
  const mime: Record<string, string> = {
    m4a: 'audio/m4a',
    mp4: 'audio/mp4',
    aac: 'audio/aac',
    '3gp': 'audio/3gpp',
    caf: 'audio/x-caf',
    wav: 'audio/wav',
    webm: 'audio/webm',
  };
  return { name: `${base}.${ext}`, type: mime[ext] ?? 'audio/m4a' };
}

/**
 * The onboarding recording.
 *
 * Starts when the onboarding screen opens. Saving the farmer does NOT stop it:
 * it carries on for ONBOARDING_TAIL_MINUTES more - the agent has usually not
 * left the farmer yet - then stops by itself and is uploaded to that farmer.
 * Leaving the screen without saving discards it, as before.
 *
 * Because it has to outlive the screen, the recorder lives here, not in a
 * component. It records with expo-audio's own notification ("Recording"),
 * and keeps going with the phone locked or the app in the background. The stop
 * is a native timer on Android (`record({ forDuration })`), which runs with the
 * screen off, where a JS timer would not; a JS timer and a check on returning
 * to the app back it up.
 *
 * Only one recording can hold the microphone. During those minutes the other
 * recorders (voice notes, Quick actions > Recording) are disabled and say a
 * recording is running in the background (useOnboardingRecordingInBackground).
 * Opening the next onboarding is the one exception: that farmer needs their
 * own recording, so this one is stopped there and uploaded as it is.
 *
 * Surviving the app being killed: the recording runs as a foreground service
 * (its notification), which Android very rarely kills, and the battery
 * exemption is asked for. If it is killed anyway, the microphone cannot be
 * restarted from the background - but on Android the file is AAC in an ADTS
 * stream, which needs no finishing, so everything recorded up to the kill is
 * kept and uploaded to the farmer the next time the app runs.
 *
 * Uploads are queued on disk and retried each time the app comes to the
 * front, so no signal at the moment it stops does not lose the file.
 */
export const ONBOARDING_TAIL_MINUTES = 10;
const TAIL_MS = ONBOARDING_TAIL_MINUTES * 60 * 1000;

/** Records in the background, and is not paused when the app leaves the screen. */
const RECORDING_MODE: Partial<AudioMode> = {
  allowsRecording: true,
  playsInSilentMode: true,
  allowsBackgroundRecording: true,
  shouldPlayInBackground: true,
};
/** Back to playback through the speaker once nothing is recording. */
const IDLE_MODE: Partial<AudioMode> = { allowsRecording: false, playsInSilentMode: true };

const QUEUE_KEY = 'oneroot.onboardingAudio.queue';
/** The recording in progress - found on the next launch if the app was killed mid-recording. */
const CURRENT_KEY = 'oneroot.onboardingAudio.current';
/** 64 kbps: how long a file cut short ran, from its size. */
const BYTES_PER_SECOND = 64000 / 8;
/** A file the server keeps refusing (e.g. the farmer was deleted) is dropped after this many tries. */
const MAX_ATTEMPTS = 30;

type Pending = { farmerId: string; uri: string; seconds: number; attempts: number };

type Entry = {
  recorder: AudioRecorder;
  sub: { remove: () => void };
  /** Set when the farmer is saved - from then on the file belongs to them. */
  farmerId: string | null;
  /** When the extra minutes are up. */
  deadline: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** The finished file, once the recorder has stopped (by itself, from its notification, or early). */
  done: { uri: string | null; seconds: number } | null;
};

/** The onboarding recording now running, or still running after its Save. */
let active: Entry | null = null;

/** Screens showing "recording in the background" - told when that changes. */
const watchers = new Set<() => void>();
const notify = () => watchers.forEach((w) => w());

/** Is a saved farmer's recording still running its extra minutes? Other recorders wait for it. */
export function isOnboardingRecordingInBackground() {
  return !!active?.farmerId && !active.done;
}

/** `isOnboardingRecordingInBackground`, kept up to date for a screen. */
export function useOnboardingRecordingInBackground() {
  const [on, setOn] = useState(isOnboardingRecordingInBackground);
  useEffect(() => {
    const w = () => setOn(isOnboardingRecordingInBackground());
    watchers.add(w);
    w();
    return () => {
      watchers.delete(w);
    };
  }, []);
  return on;
}

/** One start / stop at a time: they all swap `active`. */
let chain: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
};

// ------------------------------------------------------------------ helpers

/** What `useAudioRecorder` does to a preset: the common options plus this platform's. */
function platformOptions() {
  if (Platform.OS === 'android') {
    // ADTS, not .m4a: an .m4a cut short (the app killed mid-recording) has no
    // index and will not play; ADTS needs none. Browsers play both.
    return {
      extension: '.aac',
      sampleRate: 44100,
      numberOfChannels: 1,
      bitRate: SPEECH_PRESET.bitRate,
      isMeteringEnabled: false,
      outputFormat: 'aac_adts',
      audioEncoder: 'aac',
    };
  }
  const { android: _android, ios, web, ...common } = SPEECH_PRESET as any;
  return { ...common, ...(Platform.OS === 'ios' ? ios : web) };
}

function lengthOf(r: AudioRecorder) {
  try {
    const s = r.getStatus();
    return Math.round((s.durationMillis ?? r.currentTime * 1000) / 1000);
  } catch {
    return 0;
  }
}

function uriOf(r: AudioRecorder) {
  try {
    return r.uri ?? null;
  } catch {
    return null;
  }
}

/** Out of the cache (which Android may clear) into the app's own files. */
function keep(uri: string) {
  try {
    const dir = new Directory(Paths.document, 'onboarding-audio');
    dir.create({ intermediates: true, idempotent: true });
    const f = new File(uri);
    if (!f.exists) return uri;
    f.move(dir);
    return f.uri;
  } catch {
    return uri;
  }
}

function deleteFile(uri: string) {
  try {
    const f = new File(uri);
    if (f.exists) f.delete();
  } catch {}
}

function sizeOf(uri: string) {
  try {
    const f = new File(uri);
    return f.exists ? f.size ?? 0 : -1;
  } catch {
    return -1;
  }
}

function fileExists(uri: string) {
  try {
    return new File(uri).exists;
  } catch {
    return false;
  }
}

async function readQueue(): Promise<Pending[]> {
  try {
    const raw = await AsyncStorage.getItem(QUEUE_KEY);
    return raw ? (JSON.parse(raw) as Pending[]) : [];
  } catch {
    return [];
  }
}
const writeQueue = (q: Pending[]) => AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(q)).catch(() => {});

type Current = { uri: string | null; farmerId: string | null; startedAt: string };
const saveCurrent = (c: Current) => AsyncStorage.setItem(CURRENT_KEY, JSON.stringify(c)).catch(() => {});
const clearCurrent = () => AsyncStorage.removeItem(CURRENT_KEY).catch(() => {});

/**
 * A recording the app was killed in the middle of. Its file is still on disk
 * and plays as far as it got: a saved farmer's is uploaded to them; one from
 * an onboarding that was never saved is deleted, as leaving the screen would.
 */
async function recoverKilledRecording() {
  if (active) return; // this run is recording it
  let cur: Current | null = null;
  try {
    const raw = await AsyncStorage.getItem(CURRENT_KEY);
    cur = raw ? (JSON.parse(raw) as Current) : null;
  } catch {}
  if (!cur) return;
  await clearCurrent();
  if (!cur.uri) return;
  if (!cur.farmerId) {
    deleteFile(cur.uri);
    return;
  }
  const size = sizeOf(cur.uri);
  if (size <= 0) return;
  const q = await readQueue();
  q.push({ farmerId: cur.farmerId, uri: keep(cur.uri), seconds: Math.round(size / BYTES_PER_SECOND), attempts: 0 });
  await writeQueue(q);
}

// ------------------------------------------------------------------ recording

/** The recorder has stopped. A saved farmer's file goes to the upload queue at once. */
async function settle(entry: Entry, uri: string | null, seconds: number) {
  if (entry.done) return;
  entry.done = { uri, seconds };
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
  try {
    entry.sub.remove();
  } catch {}
  await clearCurrent();
  notify();
  if (entry.farmerId) await deliver(entry);
  // Not saved yet: the file waits for Save (keepRecordingAfterSave) or is
  // thrown away when the screen is left (discard).
}

/** Release the recorder and queue its file for the saved farmer. */
async function deliver(entry: Entry) {
  if (active === entry) active = null;
  try {
    entry.recorder.release();
  } catch {}
  await setAudioModeAsync(IDLE_MODE).catch(() => {});
  const uri = entry.done?.uri;
  if (uri && entry.farmerId) {
    const q = await readQueue();
    q.push({ farmerId: entry.farmerId, uri: keep(uri), seconds: entry.done?.seconds ?? 0, attempts: 0 });
    await writeQueue(q);
  }
  flushOnboardingAudio();
}

/** Stop the recorder now. The file then goes where `settle` sends it. */
async function stopEntry(entry: Entry) {
  if (entry.done) return;
  const seconds = lengthOf(entry.recorder);
  try {
    await entry.recorder.stop();
  } catch {}
  // Usually already settled by the recorder's own "finished" event.
  await settle(entry, uriOf(entry.recorder), seconds);
}

/** Leaving the screen without saving: stop, and throw the file away. */
async function discard(entry: Entry) {
  if (entry.farmerId) return; // saved: it belongs to the farmer now
  await stopEntry(entry);
  if (active === entry) active = null;
  try {
    entry.recorder.release();
  } catch {}
  if (entry.done?.uri) deleteFile(entry.done.uri);
  await clearCurrent();
  await setAudioModeAsync(IDLE_MODE).catch(() => {});
  notify();
}

/** Start a new onboarding recording, ending whatever recording is still running first. */
function startRecording() {
  return serial(async () => {
    // A recording killed with the app last time goes to its farmer first.
    await recoverKilledRecording();
    if (active) {
      const prev = active;
      if (prev.farmerId) await stopEntry(prev);
      else await discard(prev);
    }
    await setAudioModeAsync(RECORDING_MODE);
    const recorder = new AudioModule.AudioRecorder(platformOptions());
    try {
      await recorder.prepareToRecordAsync();
      recorder.record();
    } catch (e) {
      try {
        recorder.release();
      } catch {}
      throw e;
    }
    const entry: Entry = { recorder, sub: { remove: () => {} }, farmerId: null, deadline: null, timer: null, done: null };
    // Stopped by its own timer, from its notification, or by the OS.
    entry.sub = recorder.addListener('recordingStatusUpdate', (s: any) => {
      if (!s?.isFinished) return;
      const secs = Math.round((s.durationMillis ?? 0) / 1000);
      serial(() => settle(entry, s.url ?? uriOf(recorder), secs || lengthOf(recorder)));
    });
    active = entry;
    await saveCurrent({ uri: uriOf(recorder), farmerId: null, startedAt: new Date().toISOString() });
    notify();
    return entry;
  });
}

/** The farmer is saved: keep recording for the extra minutes, then stop and upload to them. */
function keepRecordingAfterSave(entry: Entry, farmerId: string) {
  entry.farmerId = farmerId;
  // Stopped already (e.g. Stop on its notification): send what there is.
  if (entry.done) {
    serial(() => deliver(entry));
    return;
  }
  // From now on a kill leaves the file to this farmer, not to the bin.
  saveCurrent({ uri: uriOf(entry.recorder), farmerId, startedAt: new Date().toISOString() });
  notify();
  entry.deadline = Date.now() + TAIL_MS;
  if (Platform.OS === 'android') {
    try {
      // record({ forDuration }) on a running recorder would start it twice:
      // pause first, and record() then resumes with the native stop timer.
      entry.recorder.pause();
      entry.recorder.record({ forDuration: TAIL_MS / 1000 });
    } catch {
      // No timer could be set: stop now rather than record without an end.
      serial(() => stopEntry(entry));
      return;
    }
  }
  // Backup (and iOS's timer). JS timers can pause in the background; the
  // check when the app comes back covers that.
  entry.timer = setTimeout(() => serial(() => stopEntry(entry)), TAIL_MS);
}

// ------------------------------------------------------------------ uploads

let flushing = false;

/** Upload every queued recording, oldest first. Stops at the first failure and tries again later. */
export async function flushOnboardingAudio() {
  if (flushing) return;
  flushing = true;
  try {
    for (;;) {
      const q = await readQueue();
      const item = q[0];
      if (!item) return;
      let drop = !fileExists(item.uri);
      if (!drop) {
        try {
          await api.saveOnboardingAudio(item.farmerId, { uri: item.uri, ...fileMeta(item.uri) }, item.seconds);
          drop = true;
        } catch {
          const attempts = item.attempts + 1;
          if (attempts >= MAX_ATTEMPTS) drop = true;
          else {
            const now = await readQueue();
            await writeQueue(now.map((p) => (p.uri === item.uri ? { ...p, attempts } : p)));
            return;
          }
        }
      }
      if (drop) {
        deleteFile(item.uri);
        const now = await readQueue();
        await writeQueue(now.filter((p) => p.uri !== item.uri));
      }
    }
  } finally {
    flushing = false;
  }
}

// Back in the app: stop a recording whose minutes are up (its JS timer may not
// have fired in the background), and retry uploads.
AppState.addEventListener('change', (state) => {
  if (state !== 'active') return;
  const entry = active;
  if (entry?.deadline && Date.now() >= entry.deadline) serial(() => stopEntry(entry));
  flushOnboardingAudio();
});
// Anything left from before the app was last closed (or killed).
serial(recoverKilledRecording)
  .catch(() => {})
  .finally(() => flushOnboardingAudio());

// ------------------------------------------------------------------ the screen

/**
 * The onboarding screen's handle on the recording: `begin` when it opens,
 * `handOff(farmerId)` when the farmer is saved. Leaving the screen before a
 * save discards the recording.
 */
export function useOnboardingRecorder() {
  const entryRef = useRef<Entry | null>(null);
  const [entry, setEntry] = useState<Entry | null>(null);
  const mounted = useRef(true);
  const saved = useRef(false);
  const [permitted, setPermitted] = useState<boolean | null>(null);
  // Surfaced to the screen: a swallowed failure is indistinguishable from
  // "recording was never on", which makes this impossible to diagnose.
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState({ recording: false, durationMillis: 0 });

  // Leaving the screen: a cancelled onboarding must not leave the microphone
  // open. A saved one keeps recording - that is the point.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const e = entryRef.current;
      if (e && !saved.current) serial(() => discard(e)).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!entry) return;
    const tick = () => {
      try {
        const s = entry.recorder.getStatus();
        setStatus({ recording: !!s.isRecording, durationMillis: s.durationMillis ?? 0 });
      } catch {
        setStatus({ recording: false, durationMillis: 0 });
      }
    };
    tick();
    const id = setInterval(tick, 500);
    return () => clearInterval(id);
  }, [entry]);

  const begin = useCallback(async () => {
    if (entryRef.current) return;
    try {
      const granted = await AudioModule.requestRecordingPermissionsAsync();
      setPermitted(granted.granted);
      if (!granted.granted) return;
      // So Android does not kill the app mid-recording. Asked once, ever.
      requestBatteryExemption().catch(() => {});
      const e = await startRecording();
      // The screen was closed while the recorder was starting.
      if (!mounted.current) {
        serial(() => discard(e)).catch(() => {});
        return;
      }
      entryRef.current = e;
      setEntry(e);
      setError(null);
    } catch (e: any) {
      // Recording is evidence, not the job — never block onboarding over it,
      // but say why it is not running rather than looking like it is.
      setPermitted(false);
      setError(e?.message || 'Recorder could not start');
    }
  }, []);

  /**
   * The farmer is saved: the recording carries on for ONBOARDING_TAIL_MINUTES
   * and is then uploaded to them. False when nothing is being recorded.
   */
  const handOff = useCallback((farmerId: string) => {
    const e = entryRef.current;
    if (!e || !farmerId) return false;
    saved.current = true;
    keepRecordingAfterSave(e, farmerId);
    return true;
  }, []);

  return {
    begin,
    handOff,
    /** True once audio is actually being captured. */
    recording: status.recording,
    /** Null until asked, false when the agent declined the microphone. */
    permitted,
    /** Why recording failed, when it did. */
    error,
    durationMillis: status.durationMillis,
  };
}
