import type { StateCreator } from "zustand";
import type { AppState } from "./index";

let clockInterval: ReturnType<typeof setInterval> | null = null;
let clockLastTs = 0;

export interface TransportSlice {
  isPlaying: boolean;
  currentTime: number;
  playbackRate: number;
  seekVersion: number;
  setIsPlaying: (v: boolean) => void;
  setCurrentTime: (t: number) => void;
  setPlaybackRate: (rate: number) => void;
}

export const createTransportSlice: StateCreator<AppState, [], [], TransportSlice> = (set, get) => ({
  isPlaying: false,
  currentTime: 0,
  playbackRate: 1,
  seekVersion: 0,
  setIsPlaying: (v) => {
    set({ isPlaying: v });
    if (v) {
      clockLastTs = performance.now();
      if (clockInterval) clearInterval(clockInterval);
      clockInterval = setInterval(() => {
        const now = performance.now();
        const dt = ((now - clockLastTs) / 1000) * get().playbackRate;
        clockLastTs = now;
        const newTime = get().currentTime + dt;
        const tracks = get().tracks;
        const maxEnd = Math.max(0, ...tracks.flatMap((t) =>
          (t.clips && t.clips.length > 0)
            ? t.clips.map((c) => {
                const off = c.offset || 0;
                const ts = c.trimStart || 0;
                const te = c.trimEnd || c.duration || 0;
                const rawDur = te - ts;
                const speed = c.speed || 1;
                if (speed === 1) return off + rawDur;
                const ri = c.speedRampIn || 0;
                const ro = c.speedRampOut || 0;
                if (ri === 0 && ro === 0) return off + rawDur / speed;
                let eri = ri, ero = ro;
                if (eri + ero > rawDur) { const s = rawDur / (eri + ero); eri *= s; ero *= s; }
                const rampDur = (d: number, s1: number, s2: number) => {
                  if (d <= 0) return 0;
                  if (Math.abs(s2 - s1) < 0.001) return d / s1;
                  return d * Math.log(s2 / s1) / (s2 - s1);
                };
                return off + rampDur(eri, 1, speed) + (rawDur - eri - ero) / speed + rampDur(ero, speed, 1);
              })
            : [0]
        ));

        if (maxEnd > 0 && newTime >= maxEnd) {
          set({ isPlaying: false, currentTime: maxEnd });
          if (clockInterval) { clearInterval(clockInterval); clockInterval = null; }
        } else {
          set({ currentTime: newTime });
        }
      }, 50);
    } else {
      if (clockInterval) { clearInterval(clockInterval); clockInterval = null; }
    }
  },
  setCurrentTime: (t) => set((s) => ({ currentTime: t, seekVersion: s.seekVersion + 1 })),
  setPlaybackRate: (rate) => set({ playbackRate: rate }),
});
