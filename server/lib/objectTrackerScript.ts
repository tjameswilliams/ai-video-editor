/**
 * Python source for the SAM 2 object tracker, kept as a string so it ships
 * inside the server bundle and needs no extra packaging step. objectTracker.ts
 * writes it to a temp file and runs it with the user's Python.
 *
 * Protocol: one JSON request on stdin, progress lines `{"progress": 0..1}` on
 * stderr, one JSON result on stdout.
 */
export const OBJECT_TRACKER_SCRIPT = String.raw`
import json, subprocess, sys

req = json.load(sys.stdin)

try:
    import numpy as np
    import torch
    from transformers import Sam2VideoModel, Sam2VideoProcessor
except Exception as e:  # reported to the user as a setup problem
    print(json.dumps({"error": "missing_dependency", "detail": str(e)}))
    sys.exit(0)

MAX_SIDE = 1024          # SAM 2 works at 1024 px internally; larger frames only cost memory
LOST_SECONDS = 0.5       # stop once the object has been gone this long

start, end, fps = float(req["start"]), float(req["end"]), float(req["fps"])
src_w, src_h = int(req["width"]), int(req["height"])
k = min(1.0, MAX_SIDE / max(src_w, src_h))
w, h = max(2, int(round(src_w * k / 2)) * 2), max(2, int(round(src_h * k / 2)) * 2)

# Decode with ffmpeg at a fixed rate, so frame n is exactly start + n / fps.
cmd = [req["ffmpeg"], "-v", "error", "-ss", f"{start:.6f}", "-t", f"{max(end - start, 1.0 / fps):.6f}",
       "-i", req["video"], "-an", "-vf", f"fps={fps},scale={w}:{h}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
raw = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
if raw.returncode != 0 or len(raw.stdout) < w * h * 3:
    print(json.dumps({"error": "decode_failed", "detail": raw.stderr.decode("utf-8", "replace")[-500:]}))
    sys.exit(0)
count = len(raw.stdout) // (w * h * 3)
frames = list(np.frombuffer(raw.stdout[: count * w * h * 3], dtype=np.uint8).reshape(count, h, w, 3))

reverse = bool(req.get("reverse"))
seed_idx = min(count - 1, max(0, int(round((float(req["seed"]) - start) * fps))))

device = "cuda" if torch.cuda.is_available() else ("mps" if torch.backends.mps.is_available() else "cpu")
model = Sam2VideoModel.from_pretrained(req["model"]).to(device).eval()
processor = Sam2VideoProcessor.from_pretrained(req["model"])
session = processor.init_video_session(video=frames, inference_device=device)

prompt = {}
if req.get("box"):
    b = req["box"]  # x, y, w, h in % of the source frame
    prompt["input_boxes"] = [[[b["x"] / 100 * w, b["y"] / 100 * h, (b["x"] + b["w"]) / 100 * w, (b["y"] + b["h"]) / 100 * h]]]
else:
    p = req["point"]
    prompt["input_points"] = [[[[p["x"] / 100 * w, p["y"] / 100 * h]]]]
    prompt["input_labels"] = [[[1]]]
processor.add_inputs_to_inference_session(inference_session=session, frame_idx=seed_idx, obj_ids=1, **prompt)

total = (seed_idx + 1) if reverse else (count - seed_idx)
lost_limit = max(1, int(round(LOST_SECONDS * fps)))
points, lost_run, done, stopped_early = [], 0, 0, False
with torch.inference_mode():
    model(inference_session=session, frame_idx=seed_idx)
    for out in model.propagate_in_video_iterator(session, start_frame_idx=seed_idx, reverse=reverse):
        mask = processor.post_process_masks([out.pred_masks], original_sizes=[[h, w]], binarize=True)[0]
        mask = mask.reshape(-1, h, w)[0].cpu().numpy().astype(bool)
        ys, xs = np.nonzero(mask)
        if len(xs) >= 4:
            lost_run = 0
            points.append([
                round(start + out.frame_idx / fps, 4),
                round(float(xs.mean()) / w * 100, 3), round(float(ys.mean()) / h * 100, 3),
                round(float(xs.max() + 1 - xs.min()) / w * 100, 3), round(float(ys.max() + 1 - ys.min()) / h * 100, 3),
            ])
        else:
            lost_run += 1
            if lost_run >= lost_limit:
                stopped_early = True
                break
        done += 1
        if done % 5 == 0:
            print(json.dumps({"progress": round(done / total, 3)}), file=sys.stderr, flush=True)

points.sort(key=lambda p: p[0])
print(json.dumps({"points": points, "frames": done, "lost": stopped_early, "device": device}))
`;
