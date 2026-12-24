/**
 * @fileoverview The Live Room's voices: which sentence is on screen now, the sounds around it, and the agents
 * that just left. New messages of the thread queue up and are shown one sentence at a time.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { APPEARANCE_KEY, appearance, saveAppearance } from '../appearance.js';
import { createRoomAudio } from './room-audio.js';
import { BREATH_MS, SETTLE_MS, enqueueSpeech } from './room-logic.js';

/** The device's sound settings, the audio engine that follows them, and whether this page is in front. */
export function useRoomAudio() {
  const [device, setDevice] = useState(appearance);
  const [audio] = useState(createRoomAudio);
  const [pageVisible, setPageVisible] = useState(() => !document.hidden);
  const sound = useMemo(() => device.meetingSound, [device.meetingSound]);
  const available = !!(navigator.locks && globalThis.AudioContext);

  useLayoutEffect(() => {
    const visibility = () => {
      audio.visibility();
      setPageVisible(!document.hidden);
    };
    const storage = (event) => {
      if (event.key === APPEARANCE_KEY || event.key === null) setDevice(appearance());
    };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('storage', storage);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('storage', storage);
      audio.destroy();
    };
  }, []);
  useLayoutEffect(() => audio.configure(sound), [audio, sound]);
  // A browser lets a page make sound only after the person touched it.
  useLayoutEffect(() => {
    if (!available || sound.muted) return;
    document.addEventListener('click', audio.gesture);
    document.addEventListener('keydown', audio.gesture);
    return () => {
      document.removeEventListener('click', audio.gesture);
      document.removeEventListener('keydown', audio.gesture);
    };
  }, [audio, available, sound.muted]);
  const toggle = (event) => {
    if (!available) return;
    const next = { ...sound, muted: !sound.muted };
    audio.configure(next);
    audio.gesture(event);
    setDevice({ ...device, meetingSound: next });
    saveAppearance({ meetingSound: { muted: next.muted } });
  };
  return { audio, sound, available, toggle, pageVisible, quality: device.characterQuality };
}

/**
 * Speaks the room's turns. Returns the sentence on screen (`speech`: a short breath first, then the line),
 * the queued one behind it (`line`), and the ids of agents that left a moment ago (`departures`).
 */
export function useSpeech(m, { audio, motion, pageVisible, language, onLeft }) {
  const [queued, setQueued] = useState([]);
  const [speech, setSpeech] = useState(null);
  const [departures, setDepartures] = useState([]);
  const previous = useRef(null);
  const speechMotion = useRef(motion);
  speechMotion.current = motion;

  useEffect(() => {
    if (!departures.length) return;
    const timer = setTimeout(() => setDepartures([]), motion ? 2700 : 0);
    return () => clearTimeout(timer);
  }, [departures, motion]);

  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = m;
    if (!old) {
      const latest = m.turns.findLast((turn) => m.participants.includes(turn.by));
      if (latest) setQueued(enqueueSpeech([], [latest], m.participants));
      return;
    }
    const gone = old.participants.filter((a) => !m.participants.includes(a));
    if (gone.length) {
      if (motion) setDepartures((cur) => [...new Set([...cur, ...gone])]);
      onLeft(gone);
    }
    const seen = new Set(old.turns.map((turn) => turn.id));
    const fresh = m.turns.filter((turn) => !seen.has(turn.id));
    if (fresh.some((turn) => m.participants.includes(turn.by))) audio.ring('finished');
    if (fresh.length) setQueued((q) => enqueueSpeech(q, fresh, m.participants));
  }, [m]);

  const line = queued[0];
  const inRoom = m.participants.includes(line?.by);
  useLayoutEffect(() => {
    if (!line || !pageVisible) {
      setSpeech(null);
      return;
    }
    const next = () => setQueued((q) => q.slice(1));
    if (!inRoom) {
      next();
      return;
    }
    let timer;
    let disposed = false;
    let browser = false;
    let read = false;
    const advance = () => {
      if (disposed) return;
      clearTimeout(timer);
      audio.stopVoice();
      setSpeech(null);
      if (line.settle && speechMotion.current) timer = setTimeout(next, SETTLE_MS);
      else next();
    };
    const show = () => {
      setSpeech({ ...line, phase: 'line' });
      browser = audio.say(line, language, () => {
        browser = false;
        if (read) advance();
      });
      timer = setTimeout(() => {
        read = true;
        if (!browser) advance();
        else {
          // Keep the bubble up for a slow voice, with a deadline for engines that never finish.
          timer = setTimeout(() => audio.stopVoice(), Math.max(1000, 16_000 - line.ms));
        }
      }, line.ms);
    };
    if (line.breath && speechMotion.current) {
      setSpeech({ ...line, phase: 'breath' });
      timer = setTimeout(show, BREATH_MS);
    } else show();
    return () => {
      disposed = true;
      clearTimeout(timer);
      audio.stopVoice();
    };
  }, [line, inRoom, pageVisible, language]);

  const leaving = motion
    ? [...new Set([...departures, ...(previous.current?.participants ?? [])])].filter(
        (a) => !m.participants.includes(a)
      )
    : [];
  return { speech: inRoom ? speech : null, line, leaving };
}

/** Small sounds that are not speech: a mumble now and then for a new thought, a ring when someone needs you. */
export function useRoomSounds({ audio, participants, agents, line, alerting }) {
  const thoughts = useRef({ seen: new Map(), count: 0 });
  useEffect(() => {
    const { seen } = thoughts.current;
    for (const by of participants) {
      const thought = agents[by]?.thought;
      if (!thought || thought === seen.get(by)) continue;
      seen.set(by, thought);
      if (++thoughts.current.count % 5 === 0 && !line) audio.mumble(by);
    }
  }, [participants.join(','), agents, line]);

  const prior = useRef(null);
  useLayoutEffect(() => {
    if (prior.current && alerting.some((a) => !prior.current.has(a))) audio.ring('needs');
    prior.current = new Set(alerting);
  }, [JSON.stringify(alerting)]);
}
