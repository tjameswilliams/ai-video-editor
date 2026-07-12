import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../ui/Icon";

/**
 * Webcam/microphone recorder. Captures from a user-selected camera (including
 * Continuity Camera / linked iPhones, which appear as ordinary video inputs)
 * and microphone via getUserMedia + MediaRecorder, then hands the finished
 * recording back as a File for the existing upload pipeline to turn into a
 * track + clip.
 *
 * Quality: we request 1080p/30 and a high bitrate, and prefer H.264/MP4 when
 * the platform's MediaRecorder supports it (falling back to VP9/VP8 WebM). The
 * server repairs WebM's missing container duration on upload (remux, lossless).
 */
type CaptureMode = "match" | "native" | "portrait" | "landscape";

export function RecordModal({
  onClose,
  onSave,
  targetResolution,
}: {
  onClose: () => void;
  onSave: (file: File) => Promise<void>;
  /** Project resolution (e.g. "1080x1920"); the recorder matches its orientation by default. */
  targetResolution?: string;
}) {
  const [phase, setPhase] = useState<"setup" | "recording" | "review">("setup");
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [audioDevices, setAudioDevices] = useState<MediaDeviceInfo[]>([]);
  const [videoId, setVideoId] = useState<string>("");
  const [audioId, setAudioId] = useState<string>("");
  const [captureMode, setCaptureMode] = useState<CaptureMode>("match");
  const [actualRes, setActualRes] = useState<string>("");
  // Software rotation, baked into the recording via a canvas (below). A
  // DSLR/mirrorless (e.g. Canon EOS R50) always outputs a landscape frame with
  // no orientation metadata, so shooting vertical arrives sideways — rotating
  // 90°/270° turns it upright. 0 leaves the native feed untouched.
  const [rotation, setRotation] = useState<0 | 90 | 180 | 270>(0);
  // Optical/digital zoom — the only web-standard control that maps to "use a
  // different lens" on cameras (incl. iPhone Continuity Camera, which exposes
  // its lenses as one device + a zoom range rather than separate devices).
  // Null when the active camera reports no zoom capability.
  const [zoomCap, setZoomCap] = useState<{ min: number; max: number; step: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [saving, setSaving] = useState(false);
  const [ready, setReady] = useState(false);
  const [recordedUrl, setRecordedUrl] = useState<string | null>(null);

  const liveVideoRef = useRef<HTMLVideoElement>(null);
  const reviewVideoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // The rotated canvas.captureStream() used as the recording source when a
  // rotation is applied; kept so its track can be stopped when recording ends.
  const canvasStreamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const mimeRef = useRef<string>("");
  const blobRef = useRef<Blob | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Set on unmount so an in-flight getUserMedia doesn't strand a live stream
  // (camera light stuck on) after the modal is gone.
  const cancelledRef = useRef(false);
  // Mirror of recordedUrl so the []-dep unmount cleanup revokes the CURRENT
  // blob URL rather than the null it captured at mount time.
  const recordedUrlRef = useRef<string | null>(null);

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setReady(false);
    setZoomCap(null);
  }, []);

  // Enumerate cameras/mics independently of a live preview so the pickers stay
  // populated even when the stream fails to open — e.g. a just-replugged DSLR
  // (Canon EOS R50 via EOS Webcam Utility) that briefly becomes the system
  // default before its virtual device is frame-ready. Without this, a failed
  // getUserMedia leaves the list empty ("No camera found") and the user can't
  // even pick the working camera. Labels only fill in once permission has been
  // granted / a stream has opened at least once this session.
  const refreshDevices = useCallback(async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setVideoDevices(devices.filter((d) => d.kind === "videoinput"));
      setAudioDevices(devices.filter((d) => d.kind === "audioinput"));
    } catch {
      /* Enumeration can fail transiently mid-hotplug; keep the last known list. */
    }
  }, []);

  // Open (or re-open) a preview stream for the selected devices + capture mode.
  const openStream = useCallback(async (vId: string, aId: string, mode: CaptureMode) => {
    setError(null);
    try {
      if (window.electronAPI?.requestMediaAccess) {
        await window.electronAPI.requestMediaAccess("camera");
        await window.electronAPI.requestMediaAccess("microphone");
      }
      stopStream();
      const stream = await navigator.mediaDevices.getUserMedia({
        video: buildVideoConstraints(vId, mode, targetResolution),
        audio: aId ? { deviceId: { exact: aId } } : true,
      });
      // The modal may have unmounted while getUserMedia was resolving. If so,
      // the unmount cleanup already ran (and saw a null streamRef), so we must
      // stop this freshly-acquired stream ourselves and bail before touching
      // state — otherwise the camera stays live with no way to turn it off.
      if (cancelledRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      setReady(true);
      if (liveVideoRef.current) liveVideoRef.current.srcObject = stream;

      // Labels are only populated once a stream is open; (re)enumerate now.
      await refreshDevices();
      const vTrack = stream.getVideoTracks()[0];
      const vSettings = vTrack?.getSettings();
      if (vSettings?.deviceId) setVideoId(vSettings.deviceId);
      if (vSettings?.width && vSettings?.height) setActualRes(`${vSettings.width}×${vSettings.height}`);
      const activeA = stream.getAudioTracks()[0]?.getSettings().deviceId;
      if (activeA) setAudioId(activeA);

      // Expose zoom/lens controls only when the camera actually advertises a
      // zoom range. On macOS, Continuity Camera (and most webcams) report none —
      // the OS doesn't surface lens/zoom to web APIs — so we show an honest note
      // instead of a control that can't work. `zoom` is non-standard, so it's
      // typed loosely here.
      const caps = (vTrack?.getCapabilities?.() ?? {}) as { zoom?: { min: number; max: number; step?: number } };
      if (caps.zoom && typeof caps.zoom.min === "number" && caps.zoom.max > caps.zoom.min) {
        setZoomCap({ min: caps.zoom.min, max: caps.zoom.max, step: caps.zoom.step || 0.1 });
        const cur = (vSettings as { zoom?: number } | undefined)?.zoom;
        setZoom(typeof cur === "number" ? cur : caps.zoom.min);
      } else {
        setZoomCap(null);
      }
    } catch (e) {
      stopStream();
      // Populate the pickers even though the preview failed, so the user can
      // still select a working camera instead of being stuck on "No camera
      // found" (labels appear if permission was already granted this session).
      await refreshDevices();
      setError(
        e instanceof DOMException && e.name === "NotAllowedError"
          ? "Camera/microphone access was denied. Grant permission in your system settings and try again."
          : e instanceof DOMException && (e.name === "OverconstrainedError" || e.name === "NotFoundError")
            ? "That camera is no longer available (it may have been unplugged). Pick a camera from the list to try again."
            : `Could not start capture: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }, [stopStream, targetResolution, refreshDevices]);

  // Keep the ref in sync so the unmount cleanup can revoke the live blob URL.
  useEffect(() => { recordedUrlRef.current = recordedUrl; }, [recordedUrl]);

  // Refresh the device lists whenever hardware is plugged/unplugged while the
  // modal is open. Without this the app holds a stale list with a dead deviceId
  // after a camera is unplugged and replugged (e.g. a Canon EOS R50 over a
  // capture card), and the camera never reappears until the app is restarted.
  useEffect(() => {
    const md = navigator.mediaDevices;
    if (!md?.addEventListener) return;
    md.addEventListener("devicechange", refreshDevices);
    return () => md.removeEventListener("devicechange", refreshDevices);
  }, [refreshDevices]);

  // Start the initial preview on mount; tear everything down on unmount.
  useEffect(() => {
    openStream("", "", "match");
    return () => {
      cancelledRef.current = true;
      if (timerRef.current) clearInterval(timerRef.current);
      try { recorderRef.current?.state !== "inactive" && recorderRef.current?.stop(); } catch {}
      canvasStreamRef.current?.getTracks().forEach((t) => t.stop());
      stopStream();
      if (recordedUrlRef.current) URL.revokeObjectURL(recordedUrlRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // While rotating in software we always want the full, uncropped sensor feed
  // to rotate — a pre-cropped portrait frame rotated 90° would just be a
  // sideways portrait. So the effective capture mode is "native" when rotated.
  const effectiveMode = (mode: CaptureMode): CaptureMode => (rotation !== 0 ? "native" : mode);

  const switchDevice = (kind: "video" | "audio", id: string) => {
    if (phase !== "setup") return;
    if (kind === "video") { setVideoId(id); openStream(id, audioId, effectiveMode(captureMode)); }
    else { setAudioId(id); openStream(videoId, id, effectiveMode(captureMode)); }
  };

  const changeMode = (mode: CaptureMode) => {
    if (phase !== "setup") return;
    setCaptureMode(mode);
    openStream(videoId, audioId, effectiveMode(mode));
  };

  const changeRotation = (deg: 0 | 90 | 180 | 270) => {
    if (phase !== "setup") return;
    const crossingZero = (rotation === 0) !== (deg === 0);
    setRotation(deg);
    // Only re-open the stream when we cross between upright and rotated: rotated
    // needs the full native feed; upright restores the chosen capture format.
    if (crossingZero) openStream(videoId, audioId, deg !== 0 ? "native" : captureMode);
  };

  // Apply zoom live on the active track — no stream restart needed. Works while
  // recording too, so it's allowed in any phase.
  const changeZoom = (value: number) => {
    setZoom(value);
    const track = streamRef.current?.getVideoTracks()[0];
    // `zoom` isn't in the standard MediaTrackConstraintSet type.
    track?.applyConstraints({ advanced: [{ zoom: value } as unknown as MediaTrackConstraintSet] })
      .catch((e) => console.warn("[record] zoom applyConstraints failed", e));
  };

  const startRecording = () => {
    const stream = streamRef.current;
    if (!stream) return;
    const mime = pickMimeType();
    mimeRef.current = mime;
    chunksRef.current = [];
    try {
      // With a rotation applied, record the rotated canvas (video) plus the
      // camera's original audio, so the saved file is baked in the correct
      // orientation. Upright, record the camera stream directly at full quality.
      let recordStream: MediaStream = stream;
      if (rotation !== 0 && canvasRef.current) {
        const canvasStream = canvasRef.current.captureStream(30);
        canvasStreamRef.current = canvasStream;
        recordStream = new MediaStream([
          ...canvasStream.getVideoTracks(),
          ...stream.getAudioTracks(),
        ]);
      }
      const recorder = new MediaRecorder(recordStream, {
        ...(mime ? { mimeType: mime } : {}),
        videoBitsPerSecond: 8_000_000,
      });
      recorder.ondataavailable = (ev) => { if (ev.data.size > 0) chunksRef.current.push(ev.data); };
      recorder.onstop = () => {
        canvasStreamRef.current?.getTracks().forEach((t) => t.stop());
        canvasStreamRef.current = null;
        const blob = new Blob(chunksRef.current, { type: mime || "video/webm" });
        blobRef.current = blob;
        const url = URL.createObjectURL(blob);
        setRecordedUrl(url);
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
    // Preview stream is still live; nothing to re-open.
  };

  const save = async () => {
    const blob = blobRef.current;
    if (!blob) return;
    setSaving(true);
    try {
      const ext = mimeRef.current.includes("mp4") ? "mp4" : "webm";
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const file = new File([blob], `recording-${stamp}.${ext}`, { type: blob.type });
      await onSave(file);
      onClose();
    } catch (e) {
      setError(`Could not add recording: ${e instanceof Error ? e.message : String(e)}`);
      setSaving(false);
    }
  };

  // Bind the recorded blob to the review <video>.
  useEffect(() => {
    if (phase === "review" && reviewVideoRef.current && recordedUrl) {
      reviewVideoRef.current.src = recordedUrl;
    }
  }, [phase, recordedUrl]);

  // Re-attach the live stream to the preview element across phase changes
  // (the live <video> unmounts during review and remounts on re-record).
  useEffect(() => {
    if ((phase === "setup" || phase === "recording") && liveVideoRef.current && streamRef.current) {
      liveVideoRef.current.srcObject = streamRef.current;
    }
  }, [phase]);

  // When a rotation is applied, continuously mirror the live feed onto a canvas
  // rotated to match. This canvas is both the preview (so it's WYSIWYG) and the
  // recording source (see startRecording) — a CSS transform on the <video>
  // would rotate the preview but NOT the MediaRecorder output. Runs during
  // setup and recording; idle in review and when upright (rotation 0).
  useEffect(() => {
    if (rotation === 0 || phase === "review") return;
    let raf = 0;
    const draw = () => {
      const v = liveVideoRef.current;
      const c = canvasRef.current;
      if (v && c && v.videoWidth && v.videoHeight) {
        const swap = rotation === 90 || rotation === 270;
        const cw = swap ? v.videoHeight : v.videoWidth;
        const ch = swap ? v.videoWidth : v.videoHeight;
        if (c.width !== cw) c.width = cw;
        if (c.height !== ch) c.height = ch;
        const ctx = c.getContext("2d");
        if (ctx) {
          ctx.save();
          ctx.translate(cw / 2, ch / 2);
          ctx.rotate((rotation * Math.PI) / 180);
          ctx.drawImage(v, -v.videoWidth / 2, -v.videoHeight / 2, v.videoWidth, v.videoHeight);
          ctx.restore();
        }
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [rotation, phase, ready]);

  // Lens quick-picks derived from the camera's zoom range. iPhone Continuity
  // Camera exposes its lenses only through this zoom capability (never as
  // separate devices), so these buttons are how the user actually reaches the
  // ultra-wide / wide / tele framings.
  const zoomPresets = zoomCap ? computeZoomPresets(zoomCap.min, zoomCap.max) : [];
  const activePreset = zoomPresets.reduce(
    (best, p) => (Math.abs(p - zoom) < Math.abs(best - zoom) ? p : best),
    zoomPresets[0] ?? zoom,
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onMouseDown={onClose}>
      <div
        className="bg-zinc-900 border border-zinc-700 rounded-lg shadow-2xl w-[640px] max-w-[92vw] text-zinc-200"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Icon name="film" size={14} />
            Record from camera
          </div>
          <button onClick={onClose} className="text-zinc-500 hover:text-zinc-200" title="Close">
            <Icon name="x" size={14} />
          </button>
        </div>

        <div className="p-4 space-y-3">
          {/* Preview area */}
          <div className="relative aspect-video w-full bg-black rounded overflow-hidden flex items-center justify-center">
            {phase === "review" ? (
              <video ref={reviewVideoRef} controls className="w-full h-full object-contain" />
            ) : (
              <>
                {/* Source video. Kept decoding (opacity-0, not display:none) so
                    the canvas has live frames to draw when rotated. */}
                <video
                  ref={liveVideoRef}
                  autoPlay
                  muted
                  playsInline
                  className="w-full h-full object-contain"
                  style={rotation !== 0 ? { opacity: 0 } : undefined}
                />
                {rotation !== 0 && (
                  <canvas ref={canvasRef} className="absolute inset-0 w-full h-full object-contain" />
                )}
              </>
            )}
            {phase === "recording" && (
              <div className="absolute top-2 left-2 flex items-center gap-1.5 px-2 py-1 rounded bg-black/60 text-[11px]">
                <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" />
                REC {formatTime(elapsed)}
              </div>
            )}
            {phase !== "review" && actualRes && (
              <div className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded bg-black/60 text-[10px] text-zinc-300 font-mono">
                {/* When rotated 90°/270° the recorded frame is portrait, so show
                    the swapped (output) dimensions rather than the sensor's. */}
                {rotation === 90 || rotation === 270
                  ? actualRes.split("×").reverse().join("×")
                  : actualRes}
              </div>
            )}
          </div>

          {error && (
            <div className="text-[12px] text-red-400 bg-red-500/10 border border-red-500/30 rounded px-3 py-2">
              {error}
            </div>
          )}

          {/* Device pickers (setup only) */}
          {phase === "setup" && (
            <div className="grid grid-cols-2 gap-3">
              <label className="text-[11px] text-zinc-400 space-y-1">
                <span className="flex items-center gap-1"><Icon name="film" size={11} /> Camera</span>
                <select
                  value={videoId}
                  onChange={(e) => switchDevice("video", e.target.value)}
                  className="w-full bg-zinc-800 border border-zinc-700 rounded px-2 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-blue-500"
                >
                  {videoDevices.length === 0 && <option value="">No camera found</option>}
                  {videoDevices.map((d, i) => (
                    <option key={d.deviceId} value={d.deviceId}>{d.label || `Camera ${i + 1}`}</option>
                  ))}
                </select>
              </label>
              <label className="text-[11px] text-zinc-400 space-y-1">
                <span className="flex items-center gap-1"><Icon name="mic" size={11} /> Microphone</span>
                <select
                  value={audioId}
                  onChange={(e) => switchDevice("audio", e.target.value)}
                  className="w-full bg-zinc-800 border border-zinc-700 rounded px-2 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-blue-500"
                >
                  {audioDevices.length === 0 && <option value="">No microphone found</option>}
                  {audioDevices.map((d, i) => (
                    <option key={d.deviceId} value={d.deviceId}>{d.label || `Microphone ${i + 1}`}</option>
                  ))}
                </select>
              </label>
              <label className="text-[11px] text-zinc-400 space-y-1 col-span-2">
                <span className="flex items-center gap-1"><Icon name="sliders" size={11} /> Capture format</span>
                <select
                  value={rotation !== 0 ? "native" : captureMode}
                  disabled={rotation !== 0}
                  onChange={(e) => changeMode(e.target.value as CaptureMode)}
                  className="w-full bg-zinc-800 border border-zinc-700 rounded px-2 py-1.5 text-xs text-zinc-200 focus:outline-none focus:border-blue-500 disabled:opacity-50"
                >
                  <option value="match">Match project{targetResolution ? ` (${targetResolution})` : ""}</option>
                  <option value="portrait">Portrait (1080×1920)</option>
                  <option value="landscape">Landscape (1920×1080)</option>
                  <option value="native">Camera default (full native feed)</option>
                </select>
                <span className="block text-[10px] text-zinc-500">
                  {rotation !== 0
                    ? "Rotation is on — capturing the full native feed and rotating it into the frame."
                    : "If your camera only offers landscape, pick “Camera default” to capture the full feed, then right-click the track → “Crop to fill frame”."}
                </span>
              </label>

              <label className="text-[11px] text-zinc-400 space-y-1 col-span-2">
                <span className="flex items-center gap-1"><Icon name="layers" size={11} /> Rotation</span>
                <div className="flex items-center gap-1">
                  {([0, 90, 180, 270] as const).map((deg) => (
                    <button
                      key={deg}
                      type="button"
                      onClick={() => changeRotation(deg)}
                      className={`px-2.5 py-0.5 rounded text-[10px] font-mono border transition-colors ${
                        rotation === deg
                          ? "bg-blue-600 border-blue-500 text-white"
                          : "bg-zinc-800 border-zinc-700 text-zinc-300 hover:bg-zinc-700"
                      }`}
                      title={deg === 0 ? "No rotation" : `Rotate ${deg}°`}
                    >
                      {deg}°
                    </button>
                  ))}
                </div>
                <span className="block text-[10px] text-zinc-500">
                  A DSLR/mirrorless (e.g. Canon EOS R50) always outputs landscape with no orientation flag, so shooting vertical arrives sideways. Pick 90° or 270° to record upright — it’s baked into the file.
                </span>
              </label>

              {zoomCap && (
                <div className="text-[11px] text-zinc-400 space-y-1.5 col-span-2">
                  <span className="flex items-center gap-1">
                    <Icon name="zoom_in" size={11} /> Lens / Zoom
                    <span className="ml-auto text-[10px] text-zinc-500 font-mono">{formatZoom(zoom)}</span>
                  </span>
                  {zoomPresets.length > 1 && (
                    <div className="flex items-center gap-1">
                      {zoomPresets.map((p) => {
                        const active = Math.abs(p - activePreset) < 0.001;
                        return (
                          <button
                            key={p}
                            type="button"
                            onClick={() => changeZoom(p)}
                            className={`px-2 py-0.5 rounded text-[10px] font-mono border transition-colors ${
                              active
                                ? "bg-blue-600 border-blue-500 text-white"
                                : "bg-zinc-800 border-zinc-700 text-zinc-300 hover:bg-zinc-700"
                            }`}
                            title={`Zoom to ${formatZoom(p)}`}
                          >
                            {formatZoom(p)}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <input
                    type="range"
                    min={zoomCap.min}
                    max={zoomCap.max}
                    step={zoomCap.step}
                    value={zoom}
                    onChange={(e) => changeZoom(Number(e.target.value))}
                    className="w-full accent-blue-500"
                  />
                  <span className="block text-[10px] text-zinc-500">
                    iPhone (Continuity Camera) lenses aren’t separate devices — tap a preset (0.5× ultra-wide, 1× wide, 2–3× tele) or drag to reach each framing.
                  </span>
                </div>
              )}

              {ready && !zoomCap && (
                <div className="col-span-2 text-[10px] text-zinc-500 leading-relaxed flex items-start gap-1.5">
                  <span aria-hidden className="mt-px">ⓘ</span>
                  <span>
                    This camera exposes no zoom or lens control on macOS — the
                    system doesn’t offer it to the app. For an iPhone, pick
                    “Camera default” above to capture the full native feed, then
                    reframe on the timeline (right-click a clip → “Crop to fill
                    frame”, or add a zoom).
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Actions */}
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

/**
 * Build getUserMedia video constraints for a capture mode. We use `ideal`
 * (not `exact`) so the browser picks the nearest *native* camera mode rather
 * than cropping — asking for portrait dimensions nudges a camera that supports
 * a portrait mode (e.g. an iPhone held upright via Continuity Camera) to
 * deliver its full portrait feed instead of defaulting to 16:9 landscape.
 */
function buildVideoConstraints(
  vId: string,
  mode: CaptureMode,
  target?: string,
): MediaTrackConstraints {
  const base: MediaTrackConstraints = {
    ...(vId ? { deviceId: { exact: vId } } : {}),
    frameRate: { ideal: 30 },
    // Request pan/tilt/zoom. Chromium only surfaces a camera's zoom range in
    // getCapabilities() (and grants the PTZ permission) when zoom is asked for
    // here — without it an iPhone's lenses, which are reachable ONLY via zoom,
    // show no control at all. `zoom` isn't in the standard constraint type, and
    // a plain boolean in the basic set is advisory (ignored on cameras that
    // don't support it), so this is safe for regular webcams too.
    ...({ zoom: true } as unknown as MediaTrackConstraints),
  };
  if (mode === "native") return base; // no size hint → camera's own default

  let w = 1920, h = 1080;
  if (mode === "portrait") { w = 1080; h = 1920; }
  else if (mode === "landscape") { w = 1920; h = 1080; }
  else {
    // "match": follow the project's resolution/orientation.
    const [pw, ph] = (target || "1080x1920").split("x").map(Number);
    if (pw && ph) { w = pw; h = ph; }
  }
  return { ...base, width: { ideal: w }, height: { ideal: h } };
}

/**
 * Derive lens quick-pick zoom levels from a camera's advertised zoom range.
 * Keeps the common lens focal-length multipliers (0.5× ultra-wide, 1× wide,
 * 2×/3×/5× tele) that fall inside [min, max], and always includes the true
 * endpoints so the full range stays reachable. Adapts to whatever the specific
 * iPhone/webcam reports rather than assuming a fixed set of lenses.
 */
export function computeZoomPresets(min: number, max: number): number[] {
  const eps = 0.01;
  if (!(max > min)) return [];
  const candidates = [0.5, 1, 2, 3, 5, 10];
  const within = candidates.filter((p) => p >= min - eps && p <= max + eps);
  const withEndpoints = [min, ...within, max];
  // Round to 0.01, dedupe (collapsing an endpoint that coincides with a
  // candidate), and sort ascending.
  const seen = new Set<number>();
  const out: number[] = [];
  for (const raw of withEndpoints.sort((a, b) => a - b)) {
    const p = Math.round(raw * 100) / 100;
    if (out.some((q) => Math.abs(q - p) < 0.05)) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/** Format a zoom multiplier: `1×`, `0.5×`, `2.9×`. */
export function formatZoom(v: number): string {
  return `${Number.isInteger(v) ? v : v.toFixed(1)}×`;
}

function pickMimeType(): string {
  const candidates = [
    "video/mp4;codecs=h264,aac",
    "video/mp4",
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ];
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
