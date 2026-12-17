# Follows an object through the frames of a video with SAM 2.
#
# Gets one line of JSON with the width and height of the frames, the model, and
# a point [x, y] or box [left, top, right, bottom] in pixels. Then come the
# frames, the first being the one that the point or box is on: three bytes a
# pixel, and nothing between them. Answers every frame with a line of JSON.
import json
import sys

answers = sys.stdout
# Whatever the libraries print must not end up among the answers.
sys.stdout = sys.stderr


def answer(**what):
    print(json.dumps(what), file=answers, flush=True)


wish = json.loads(sys.stdin.buffer.readline())
try:
    import numpy as np
    import torch
    from transformers import Sam2VideoModel, Sam2VideoProcessor
except Exception as e:
    answer(missing=str(e))
    sys.exit(0)

w, h = wish["width"], wish["height"]
device = "cuda" if torch.cuda.is_available() else "mps" if torch.backends.mps.is_available() else "cpu"
model = Sam2VideoModel.from_pretrained(wish["model"]).to(device).eval()
processor = Sam2VideoProcessor.from_pretrained(wish["model"])
session = processor.init_video_session(inference_device=device)
answer(ready=device)

# The model looks back on this many frames.
MEMORY = 20
number = 0
with torch.inference_mode():
    while len(data := sys.stdin.buffer.read(w * h * 3)) == w * h * 3:
        # It is copied, as the bytes themselves cannot be written to.
        frame = np.frombuffer(data, dtype=np.uint8).reshape(h, w, 3).copy()
        inputs = processor(images=frame, return_tensors="pt")
        if number == 0:
            if wish.get("box"):
                start = {"input_boxes": [[wish["box"]]]}
            else:
                start = {"input_points": [[[wish["point"]]]], "input_labels": [[[1]]]}
            processor.add_inputs_to_inference_session(
                inference_session=session, frame_idx=0, obj_ids=1, original_size=(h, w), **start
            )
        out = model(inference_session=session, frame=inputs.pixel_values[0], frame_idx=number)
        masks = processor.post_process_masks([out.pred_masks], original_sizes=[[h, w]], binarize=True)[0]
        ys, xs = np.nonzero(masks.reshape(-1, h, w)[0].cpu().numpy())
        if len(xs) < 4:
            answer(gone=True)
        else:
            left, right, top, bottom = xs.min(), xs.max() + 1, ys.min(), ys.max() + 1
            answer(
                x=float(xs.mean() + 0.5) / w * 100,
                y=float(ys.mean() + 0.5) / h * 100,
                width=float(right - left) / w * 100,
                height=float(bottom - top) / h * 100,
            )
        # A long video would fill the memory of the computer otherwise.
        session.processed_frames.pop(number, None)
        for seen in session.output_dict_per_obj.values():
            seen["non_cond_frame_outputs"].pop(number - MEMORY, None)
        number += 1
