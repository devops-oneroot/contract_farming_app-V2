import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  AudioModule,
  AudioQuality,
  IOSOutputFormat,
  setAudioModeAsync,
  type AudioMode,
  type AudioRecorder,
} from 'expo-audio';
import { Directory, File, Paths } from 'expo-file-system';
import { AppState, Platform } from 'react-native';

import { api } from './api';
import { claimMicForTracking } from './tracking-service';

/**
 * The audio of a whole tracked day, START to END.
 *
 * Recorded in SEGMENTS rather than one file:
 *   - a new segment every SEGMENT_MS (rotated from the location task, which
 *     keeps firing with the phone locked), at every pause and at END;
 *   - each finished segment is moved out of the cache, queued, and uploaded on
 *     its own (POST /api/tracking/:id/recordings), retried until it lands - a
 *     dead zone or a killed app costs one segment, never the day.
 *
 * On Android the file is AAC in an ADTS stream (.aac): it has no index written
 * at the end, so a segment cut short by the app being killed is still playable
 * and is recovered on the next launch. 16 kHz mono at 24 kbps is ~11 MB an hour
 * - plenty for speech, and a field connection can carry it.
 *
 * On Android the day's audio has NO notification of its own. It records under
 * the tracking service ("OneRoot is tracking your day"), which holds the
 * microphone as well as location (patches/expo-location, tracking-service.ts),
 * so it keeps recording with the phone locked or the app closed, exactly as
 * long as tracking does. The recorders are made `withoutForegroundService`
 * (patches/expo-audio): no "Recording" notification, and never paused when the
 * app leaves the screen. Farmer onboarding still records with its own
 * notification - only this all-day recording is folded into tracking's.
 *
 * Android 14 lets the tracking service take the microphone only while the app
 * is on screen, so it is claimed at START / RESUME and each time the app comes
 * back. If the OS kills the app, tracking restarts on its own but the
 * microphone cannot: the recording picks up the next time the app is opened.
 * Rotation starts the next recorder before the old one stops.
 *
 * Lives outside React (like tracking.ts) because the location task, which has
 * no React state, is what rotates and uploads.
 */

/** How long one segment runs before a new file is started. */
const SEGMENT_MS = 15 * 60 * 1000;
const BIT_RATE = 24000;

/** The session that should be recording now: set at START / RESUME, cleared at PAUSE / END. */
const WANTED_KEY = 'oneroot.sessionAudio.wanted';
/** The segment being recorded right now - found on the next launch if the app was killed. */
const CURRENT_KEY = 'oneroot.sessionAudio.current';
/** Finished segments not yet uploaded. */
const QUEUE_KEY = 'oneroot.sessionAudio.queue';
/** The next segment number, per session. */
const SEQ_KEY = 'oneroot.sessionAudio.seq';

export type SegmentEndReason = 'rotate' | 'pause' | 'end' | 'interrupted' | 'recovered';

type Current = { sessionId: string; seq: number; clientId: string; startedAt: string; uri: string | null };
type Segment = Current & { uri: string; endedAt: string | null; seconds: number; endReason: SegmentEndReason };
type Live = Current & { recorder: AudioRecorder; stopping: boolean; sub: { remove: () => void } };

const OPTIONS =
  Platform.OS === 'ios'
    ? {
        extension: '.m4a',
        sampleRate: 16000,
        numberOfChannels: 1,
        bitRate: BIT_RATE,
        isMeteringEnabled: false,
        outputFormat: IOSOutputFormat.MPEG4AAC,
        audioQuality: AudioQuality.LOW,
        linearPCMBitDepth: 16,
        linearPCMIsBigEndian: false,
        linearPCMIsFloat: false,
      }
    : {
        extension: '.aac',
        sampleRate: 16000,
        numberOfChannels: 1,
        bitRate: BIT_RATE,
        isMeteringEnabled: false,
        outputFormat: 'aac_adts',
        audioEncoder: 'aac',
        // Patched option: no "Recording" notification - see the note above.
        withoutForegroundService: true,
      };

const RECORD_MODE: Partial<AudioMode> = {
  allowsRecording: true,
  playsInSilentMode: true,
  allowsBackgroundRecording: true,
};

let live: Live | null = null;
/** One start / rotate / stop at a time: they all swap `live`. */
let chain: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
};

// ------------------------------------------------------------------ helpers

async function readJson<T>(key: string, fallback: T): Promise<T> {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
const writeJson = (key: string, v: unknown) => AsyncStorage.setItem(key, JSON.stringify(v)).catch(() => {});

async function nextSeq(sessionId: string) {
  const s = await readJson<{ sessionId: string; next: number } | null>(SEQ_KEY, null);
  const seq = s?.sessionId === sessionId ? s.next : 0;
  await writeJson(SEQ_KEY, { sessionId, next: seq + 1 });
  return seq;
}

/** Out of the cache (which Android may clear) into the app's own files. */
function keep(uri: string) {
  try {
    const dir = new Directory(Paths.document, 'session-audio');
    dir.create({ intermediates: true, idempotent: true });
    const f = new File(uri);
    if (!f.exists) return uri;
    f.move(dir);
    return f.uri;
  } catch {
    return uri;
  }
}

function sizeOf(uri: string) {
  try {
    const f = new File(uri);
    return f.exists ? f.size ?? 0 : -1;
  } catch {
    return -1;
  }
}

function deleteFile(uri: string) {
  try {
    const f = new File(uri);
    if (f.exists) f.delete();
  } catch {}
}

const durationMs = (r: AudioRecorder) => {
  try {
    return r.getStatus().durationMillis ?? Math.round((r.currentTime || 0) * 1000);
  } catch {
    return 0;
  }
};

async function enqueue(seg: Segment) {
  const q = await readJson<Segment[]>(QUEUE_KEY, []);
  if (!q.some((s) => s.clientId === seg.clientId)) q.push(seg);
  await writeJson(QUEUE_KEY, q);
}

/**
 * Any setAudioModeAsync in the app goes through this. The mode is global: a
 * voice note switching background recording off, or iOS `allowsRecording:
 * false` after a playback, would otherwise cut the day's recording.
 */
export function audioModeKeepingSession(mode: Partial<AudioMode>): Partial<AudioMode> {
  return live ? { ...mode, ...RECORD_MODE } : mode;
}

/** Is the day's audio being recorded right now? */
export function isSessionAudioLive() {
  return !!live;
}

// ------------------------------------------------------------------ segments

/** Create and start a recorder for the next segment of `sessionId`. */
async function openRecorder(sessionId: string): Promise<Live> {
  const recorder = new AudioModule.AudioRecorder(OPTIONS as any);
  try {
    await recorder.prepareToRecordAsync();
    recorder.record();
  } catch (e) {
    try {
      recorder.release();
    } catch {}
    throw e;
  }
  const seq = await nextSeq(sessionId);
  const seg: Live = {
    sessionId,
    seq,
    clientId: `${sessionId}-${seq}-${Date.now()}`,
    startedAt: new Date().toISOString(),
    uri: recorder.uri ?? null,
    recorder,
    stopping: false,
    sub: { remove: () => {} },
  };
  // Stopped from outside (the OS, an error). Keep what was recorded; it is
  // restarted the next time the app is opened.
  seg.sub = recorder.addListener('recordingStatusUpdate', (s: any) => {
    if (!s?.isFinished || seg.stopping) return;
    seg.stopping = true;
    if (live === seg) live = null;
    serial(() => finishFile(seg, s.url ?? seg.uri, Math.round((s.durationMillis ?? 0) / 1000), 'interrupted'));
  });
  const { recorder: _r, sub: _s, stopping: _st, ...current } = seg;
  await writeJson(CURRENT_KEY, current);
  return seg;
}

/** Queue a finished file and forget the recorder. */
async function finishFile(seg: Live, uri: string | null, seconds: number, endReason: SegmentEndReason) {
  try {
    seg.sub.remove();
  } catch {}
  try {
    seg.recorder.release();
  } catch {}
  const current = await readJson<Current | null>(CURRENT_KEY, null);
  if (current?.clientId === seg.clientId) await AsyncStorage.removeItem(CURRENT_KEY).catch(() => {});
  if (!uri) return;
  await enqueue({
    sessionId: seg.sessionId,
    seq: seg.seq,
    clientId: seg.clientId,
    startedAt: seg.startedAt,
    endedAt: new Date().toISOString(),
    seconds,
    uri: keep(uri),
    endReason,
  });
}

/** Stop a segment's recorder and queue its file. */
async function closeRecorder(seg: Live, endReason: SegmentEndReason) {
  if (seg.stopping) return;
  seg.stopping = true;
  const seconds = Math.round(durationMs(seg.recorder) / 1000);
  let uri = seg.recorder.uri ?? seg.uri;
  try {
    await seg.recorder.stop();
    uri = seg.recorder.uri ?? uri;
  } catch {}
  await finishFile(seg, uri, seconds, endReason);
}

/** Start recording the session now, if it is not already. Foreground only. */
async function begin(sessionId: string) {
  if (live?.sessionId === sessionId) return;
  if (live) {
    const old = live;
    live = null;
    await closeRecorder(old, 'end');
  }
  const perm = await AudioModule.getRecordingPermissionsAsync().catch(() => null);
  if (!perm?.granted) return;
  // The tracking service takes the microphone now, while the app is on screen,
  // so the recording carries on once it is not.
  await claimMicForTracking();
  await setAudioModeAsync(RECORD_MODE).catch(() => {});
  live = await openRecorder(sessionId);
}

/**
 * A segment the app was killed in the middle of: its file is still on disk
 * (ADTS needs no finishing), so it is queued like any other.
 */
async function recoverOrphan() {
  const current = await readJson<Current | null>(CURRENT_KEY, null);
  if (!current || live?.clientId === current.clientId) return;
  await AsyncStorage.removeItem(CURRENT_KEY).catch(() => {});
  if (!current.uri) return;
  const size = sizeOf(current.uri);
  if (size <= 0) return;
  // No recorder to ask how long it ran; the bit rate says it closely enough.
  const seconds = Math.round(size / (BIT_RATE / 8));
  await enqueue({
    ...current,
    uri: keep(current.uri),
    endedAt: new Date(new Date(current.startedAt).getTime() + seconds * 1000).toISOString(),
    seconds,
    endReason: 'recovered',
  });
}

// ------------------------------------------------------------------ public

/** START / RESUME pressed: record this session from now. */
export function startSessionAudio(sessionId: string) {
  return serial(async () => {
    await AsyncStorage.setItem(WANTED_KEY, sessionId).catch(() => {});
    await recoverOrphan();
    const perm = await AudioModule.requestRecordingPermissionsAsync().catch(() => null);
    if (!perm?.granted) return 'denied' as const;
    await begin(sessionId);
    return 'ok' as const;
  }).catch(() => 'failed' as const);
}

/** PAUSE / END / sign-out: stop recording and queue the last segment. */
export function stopSessionAudio(reason: SegmentEndReason) {
  return serial(async () => {
    await AsyncStorage.removeItem(WANTED_KEY).catch(() => {});
    if (live) {
      const seg = live;
      live = null;
      await closeRecorder(seg, reason);
    }
  })
    .catch(() => {})
    .finally(() => flushSessionAudio().catch(() => {}));
}

/**
 * The app is open (launch, back from the background, location back on): pick
 * up a killed segment and restart recording if the day should be recording.
 * Also resumes a recorder paused from its notification.
 */
export function ensureSessionAudio() {
  return serial(async () => {
    await recoverOrphan();
    const wanted = await AsyncStorage.getItem(WANTED_KEY).catch(() => null);
    if (!wanted) return;
    if (live && live.sessionId === wanted) {
      // Back on screen: the moment the tracking service may take the
      // microphone again (e.g. after the OS restarted it in the background).
      if (AppState.currentState === 'active') await claimMicForTracking();
      if (!live.recorder.isRecording) {
        try {
          await setAudioModeAsync(RECORD_MODE).catch(() => {});
          live.recorder.record();
        } catch {}
      }
      return;
    }
    // Starting the microphone service needs the app in the foreground.
    if (AppState.currentState !== 'active') return;
    await begin(wanted);
  })
    .catch(() => {})
    .finally(() => flushSessionAudio().catch(() => {}));
}

/**
 * From the location task, every fix: start a new segment when this one is
 * long enough, then upload what is queued. The new recorder starts BEFORE the
 * old one stops, so the foreground service never drops (a stopped service
 * cannot be started again from the background).
 */
export function tickSessionAudio() {
  return serial(async () => {
    if (!live) return;
    if (Date.now() - new Date(live.startedAt).getTime() < SEGMENT_MS) return;
    const old = live;
    let next: Live | null = null;
    try {
      next = await openRecorder(old.sessionId);
    } catch {
      // Some phones give the microphone to one recorder only (Android 9 and
      // older): stop first, then start - the service is not restricted there.
      await closeRecorder(old, 'rotate');
      live = null;
      live = await openRecorder(old.sessionId).catch(() => null);
      return;
    }
    live = next;
    await closeRecorder(old, 'rotate');
  })
    .catch(() => {})
    .finally(() => flushSessionAudio().catch(() => {}));
}

let flushing = false;

/** Upload every queued segment, oldest first. Stops at the first network failure. */
export async function flushSessionAudio() {
  if (flushing) return;
  flushing = true;
  try {
    for (;;) {
      const q = await readJson<Segment[]>(QUEUE_KEY, []);
      const seg = q[0];
      if (!seg) return;
      let drop = sizeOf(seg.uri) <= 0; // file gone: nothing to send
      if (!drop) {
        try {
          await api.addSessionRecording(seg.sessionId, seg);
          drop = true;
        } catch (e: any) {
          const status = Number(e?.status);
          // Refused for good (session gone, not this user's): retrying won't help.
          if (status >= 400 && status < 500 && status !== 408 && status !== 429) drop = true;
          else return;
        }
      }
      if (drop) {
        deleteFile(seg.uri);
        const now = await readJson<Segment[]>(QUEUE_KEY, []);
        await writeJson(
          QUEUE_KEY,
          now.filter((s) => s.clientId !== seg.clientId)
        );
      }
    }
  } finally {
    flushing = false;
  }
}

/** How many segments are still waiting to upload - for the tracking screen. */
export async function pendingSessionAudio() {
  return (await readJson<Segment[]>(QUEUE_KEY, [])).length;
}

// Back in the app: the one moment a dead recorder may be started again.
AppState.addEventListener('change', (state) => {
  if (state === 'active') ensureSessionAudio();
});
