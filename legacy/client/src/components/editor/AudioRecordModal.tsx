import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../ui/Icon";
import { useBackdropDismiss } from "../../lib/useBackdropDismiss";
import { loadPrefs, savePrefs } from "./RecordModal";

/**
 * Microphone-only recorder: the audio counterpart of RecordModal. Captures
 * from a user-selected input via getUserMedia + MediaRecorder and hands the
 * take back as a File, which the existing upload pipeline turns into an audio
 * track + clip (the server repairs the container's missing duration on upload).
 *
 * The microphone choice is shared with the camera recorder's remembered setup,
 * so picking a mic in either place sticks for both.
 */
export function AudioRecordModal({
  onClose,
  onSave,
}: {
  onClose: () => void;
  onSave: (file: File) => Promise<void>;
}) {
  // Read once at mount so the picker opens on the last-used microphone.
  const [initialPrefs] = useState(loadPrefs);
  const [phase, setPhase] = useState<"setup" | "recording" | "review">("setup");
  const [audioDevices, setAudioDevices] = useState<MediaDeviceInfo[]>([]);
  const [audioId, setAudioId] = useState<string>(initialPrefs.audioId);
  const [error, setError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [saving, setSaving] = useState(false);
  const [ready, setReady] = useState(false);
  const [recordedUrl, setRecordedUrl] = useState<string | null>(null);
  // True when the open mic is delivering exact digital silence. macOS hands an
  // app zeros (not an error) when it lacks microphone permission, and some
  // virtual/camera inputs do the same while idle, so without this a dead input
  // looks identical to a quiet room until the take is played back.
  const [noSignal, setNoSignal] = useState(false);

  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const mimeRef = useRef<string>("");
  const blobRef = useRef<Blob | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Set on unmount so an in-flight getUserMedia doesn't strand a live stream
  // (mic indicator stuck on) after the modal is gone.
  const cancelledRef = useRef(false);
  // Bumped on every open so a slower, superseded getUserMedia call (a quick
  // device switch, or a dev StrictMode remount) releases its own stream.
  const openGenRef = useRef(0);
  // Mirror of recordedUrl so the []-dep unmount cleanup revokes the CURRENT
  // blob URL rather than the null it captured at mount time.
  const recordedUrlRef = useRef<string | null>(null);
  // Input level meter. With no picture to look at, this is the only way to
  // confirm the selected mic is actually the one picking you up. The bar is
  // driven straight from a rAF loop (no React state) to avoid 60 renders/sec.
  const audioCtxRef = useRef<AudioContext | null>(null);
  const meterRafRef = useRef(0);
  const meterBarRef = useRef<HTMLDivElement>(null);

  const stopMeter = useCallback(() => {
    cancelAnimationFrame(meterRafRef.current);
    audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
    if (meterBarRef.current) meterBarRef.current.style.width = "0%";
    setNoSignal(false);
  }, []);

  const startMeter = useCallback((stream: MediaStream) => {
    stopMeter();
    try {
      const ctx = new AudioContext();
      ctx.resume().catch(() => {});
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(analyser);
      audioCtxRef.current = ctx;
      const buf = new Float32Array(analyser.fftSize);
      let shown = 0;
      let deadSince = 0;
      let flagged = false;
      const tick = () => {
        analyser.getFloatTimeDomainData(buf);
        let peak = 0;
        for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i]));
        // A real input always carries some noise floor; two seconds of exact
        // zeros means nothing is arriving at all. Only judged while the
        // context is running (a suspended one reads zeros regardless).
        const now = performance.now();
        const dead = ctx.state === "running" && peak === 0;
        if (!dead) deadSince = 0;
        else if (!deadSince) deadSince = now;
        const shouldFlag = dead && now - deadSince > 2000;
        if (shouldFlag !== flagged) { flagged = shouldFlag; setNoSignal(shouldFlag); }
        // Map -60dB..0dB onto the bar, with a slow release so it reads steadily.
        const db = 20 * Math.log10(peak || 1e-6);
        const target = Math.min(1, Math.max(0, (db + 60) / 60));
        shown = target > shown ? target : shown * 0.92;
        const bar = meterBarRef.current;
        if (bar) {
          bar.style.width = `${(shown * 100).toFixed(1)}%`;
          bar.style.backgroundColor = db > -3 ? "#ef4444" : db > -12 ? "#f59e0b" : "#10b981";
        }
        meterRafRef.current = requestAnimationFrame(tick);
      };
      meterRafRef.current = requestAnimationFrame(tick);
    } catch {
      /* No meter is not fatal: recording still works without it. */
    }
  }, [stopMeter]);

  const stopStream = useCallback(() => {
    stopMeter();
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setReady(false);
  }, [stopMeter]);

  // Enumerate independently of a live stream so the picker stays populated
  // even when the selected mic fails to open. Labels only fill in once
  // permission has been granted.
  const refreshDevices = useCallback(async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setAudioDevices(devices.filter((d) => d.kind === "audioinput"));
    } catch {
      /* Enumeration can fail transiently mid-hotplug; keep the last known list. */
    }
  }, []);

  // Open (or re-open) the selected microphone. Resolves true when a stream is
  // live, false when it failed (the caller can then retry the system default).
  const openStream = useCallback(async (aId: string): Promise<boolean> => {
    setError(null);
    const gen = ++openGenRef.current;
    try {
      if (window.electronAPI?.requestMediaAccess) {
        const granted = await window.electronAPI.requestMediaAccess("microphone");
        // Without OS permission getUserMedia still "succeeds" and records
        // silence, so stop here with something actionable instead.
        if (!granted) {
          stopStream();
          await refreshDevices();
          setError(
            "macOS has not granted this app microphone access, so a recording would be silent. " +
            "Allow it in System Settings > Privacy & Security > Microphone (for this app, or the app that launched it), then reopen this dialog.",
          );
          return false;
        }
      }
      stopStream();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: aId ? { deviceId: { exact: aId } } : true,
      });
      // The modal may have unmounted (or another open superseded this one)
      // while getUserMedia was resolving; stop this stream ourselves and bail.
      if (cancelledRef.current || gen !== openGenRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return false;
      }
      streamRef.current = stream;
      setReady(true);
      startMeter(stream);

      await refreshDevices();
      const activeA = stream.getAudioTracks()[0]?.getSettings().deviceId;
      if (activeA) {
        setAudioId(activeA);
        savePrefs({ audioId: activeA });
      }
      return true;
    } catch (e) {
      stopStream();
      await refreshDevices();
      setError(
        e instanceof DOMException && e.name === "NotAllowedError"
          ? "Microphone access was denied. Grant permission in your system settings and try again."
          : e instanceof DOMException && (e.name === "OverconstrainedError" || e.name === "NotFoundError")
            ? "That microphone is no longer available (it may have been unplugged). Pick one from the list to try again."
            : `Could not start capture: ${e instanceof Error ? e.message : String(e)}`,
      );
      return false;
    }
  }, [stopStream, startMeter, refreshDevices]);

  useEffect(() => { recordedUrlRef.current = recordedUrl; }, [recordedUrl]);

  // Refresh the list whenever hardware is plugged/unplugged while open.
  useEffect(() => {
    const md = navigator.mediaDevices;
    if (!md?.addEventListener) return;
    md.addEventListener("devicechange", refreshDevices);
    return () => md.removeEventListener("devicechange", refreshDevices);
  }, [refreshDevices]);

  // Open the remembered mic on mount; tear everything down on unmount.
  useEffect(() => {
    const aId = initialPrefs.audioId;
    cancelledRef.current = false;
    void (async () => {
      const ok = await openStream(aId);
      // A remembered mic may be gone since last time (USB mic unplugged).
      // Rather than opening on an error, fall back to the system default.
      if (!ok && !cancelledRef.current && aId) {
        setAudioId("");
        await openStream("");
      }
    })();
    return () => {
      cancelledRef.current = true;
      openGenRef.current++;
      if (timerRef.current) clearInterval(timerRef.current);
      try { recorderRef.current?.state !== "inactive" && recorderRef.current?.stop(); } catch {}
      stopStream();
      if (recordedUrlRef.current) URL.revokeObjectURL(recordedUrlRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const switchDevice = (id: string) => {
    if (phase !== "setup") return;
    setAudioId(id);
    savePrefs({ audioId: id });
    openStream(id);
  };

  const startRecording = () => {
    const stream = streamRef.current;
    if (!stream) return;
    const mime = pickAudioMimeType();
    mimeRef.current = mime;
    chunksRef.current = [];
    try {
      const recorder = new MediaRecorder(stream, {
        ...(mime ? { mimeType: mime } : {}),
        audioBitsPerSecond: 192_000,
      });
      recorder.ondataavailable = (ev) => { if (ev.data.size > 0) chunksRef.current.push(ev.data); };
      recorder.onstop = () => {
        // Force an audio/* type: the upload path uses it to route the take to
        // an audio track (a bare ".webm" would otherwise be read as video).
        const blob = new Blob(chunksRef.current, { type: (mime || "audio/webm").split(";")[0] });
        blobRef.current = blob;
        setRecordedUrl(URL.createObjectURL(blob));
        setPhase("review");
      };
      recorder.start();
      recorderRef.current = recorder;
      setElapsed(0);
      setPhase("recording");
      timerRef.current = setInterval(() => setElapsed((s) => s + 1), 1000);
    } catch (e) {
      setError(`Recording failed to start: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const stopRecording = () => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    try { recorderRef.current?.stop(); } catch {}
  };

  const reRecord = () => {
    if (recordedUrl) { URL.revokeObjectURL(recordedUrl); setRecordedUrl(null); }
    blobRef.current = null;
    setElapsed(0);
    setPhase("setup");
    // The mic stream is still live; nothing to re-open.
  };

  const save = async () => {
    const blob = blobRef.current;
    if (!blob) return;
    setSaving(true);
    try {
      const ext = blob.type.includes("mp4") ? "m4a" : "webm";
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const file = new File([blob], `audio-recording-${stamp}.${ext}`, { type: blob.type });
      await onSave(file);
      onClose();
    } catch (e) {
      setError(`Could not add recording: ${e instanceof Error ? e.message : String(e)}`);
      setSaving(false);
    }
  };

  // Click-outside is only honoured while setting up: once recording has
  // started, or a take is sitting in review unsaved, closing has to be
  // deliberate.
  const backdrop = useBackdropDismiss(onClose, phase !== "setup");

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" {...backdrop}>
      <div
        className="bg-zinc-900 border border-zinc-700 rounded-lg shadow-2xl w-[460px] max-w-[92vw] text-zinc-200"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Icon name="mic" size={14} />
            Record audio
          </div>
          <button onClick={onClose} className="text-zinc-500 hover:text-zinc-200" title="Close">
            <Icon name="x" size={14} />
          </button>
        </div>

        <div className="p-4 space-y-3">
          {phase === "review" ? (
            <audio src={recordedUrl ?? undefined} controls className="w-full" />
          ) : (
            <div className="rounded bg-black/60 border border-zinc-800 px-3 py-3 space-y-2">
              <div className="flex items-center justify-between text-[11px] text-zinc-400">
                {phase === "recording" ? (
                  <span className="flex items-center gap-1.5 text-zinc-200">
                    <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" />
                    REC {formatTime(elapsed)}
                  </span>
                ) : (
                  <span>Input level</span>
                )}
                {!ready && !error && <span className="text-zinc-500">Opening microphone…</span>}
              </div>
              <div className="h-2 rounded-full bg-zinc-800 overflow-hidden">
                <div ref={meterBarRef} className="h-full rounded-full" style={{ width: "0%" }} />
              </div>
            </div>
          )}

          {error && (
            <div className="text-[12px] text-red-400 bg-red-500/10 border border-red-500/30 rounded px-3 py-2">
              {error}
            </div>
          )}

          {noSignal && phase !== "review" && (
            <div className="text-[12px] text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded px-3 py-2">
              No signal from this microphone: it is sending pure silence. Check that it is not muted or idle, try another input, and confirm this app is allowed under System Settings &gt; Privacy &amp; Security &gt; Microphone.
            </div>
          )}

          {phase === "setup" && (
            <label className="block text-[11px] text-zinc-400 space-y-1">
              <span className="flex items-center gap-1"><Icon name="mic" size={11} /> Microphone</span>
              <select
                value={audioId}
                onChange={(e) => switchDevice(e.target.value)}
                className="w-full bg-zinc-800 border border-zinc-700 rounded px-2 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-blue-500"
              >
                {audioDevices.length === 0 && <option value="">No microphone found</option>}
                {audioDevices.map((d, i) => (
                  <option key={d.deviceId} value={d.deviceId}>{d.label || `Microphone ${i + 1}`}</option>
                ))}
              </select>
              <span className="block text-[10px] text-zinc-500">
                Speak to check the level before you start. The take is added to the timeline as an audio clip.
              </span>
            </label>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-zinc-800">
          {phase === "setup" && (
            <>
              <button onClick={onClose} className="text-xs px-3 py-1.5 rounded text-zinc-400 hover:text-zinc-200">
                Cancel
              </button>
              <button
                onClick={startRecording}
                disabled={!ready}
                className="text-xs px-3 py-1.5 rounded bg-red-600 hover:bg-red-500 disabled:opacity-40 text-white flex items-center gap-1.5"
              >
                <span className="w-2 h-2 rounded-full bg-white" /> Start recording
              </button>
            </>
          )}
          {phase === "recording" && (
            <button
              onClick={stopRecording}
              className="text-xs px-3 py-1.5 rounded bg-zinc-700 hover:bg-zinc-600 text-white flex items-center gap-1.5"
            >
              <Icon name="stop" size={12} /> Stop
            </button>
          )}
          {phase === "review" && (
            <>
              <button onClick={reRecord} disabled={saving} className="text-xs px-3 py-1.5 rounded text-zinc-400 hover:text-zinc-200 disabled:opacity-40">
                Re-record
              </button>
              <button
                onClick={save}
                disabled={saving}
                className="text-xs px-3 py-1.5 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white"
              >
                {saving ? "Adding…" : "Add to timeline"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** WebM/Opus first: it is what Chromium's MediaRecorder writes most reliably,
 *  and the server's upload remux restores its duration and seek index. */
function pickAudioMimeType(): string {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  for (const c of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(c)) return c;
  }
  return "";
}

function formatTime(s: number): string {
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${sec.toString().padStart(2, "0")}`;
}
