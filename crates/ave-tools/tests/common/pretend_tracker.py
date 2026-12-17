#!/usr/bin/env python3
import json, sys
if "find_spec" in sys.argv[2]:
    sys.exit(0)
wish = json.loads(sys.stdin.buffer.readline())
if wish["model"] == "broken":
    sys.exit("No such model")
print(json.dumps({"ready": "cpu"}), flush=True)
w, h = wish["width"], wish["height"]
while len(data := sys.stdin.buffer.read(w * h * 3)) == w * h * 3:
    bright = [i for i in range(0, w * h) if data[i * 3] > 180]
    if not bright:
        print(json.dumps({"gone": True}), flush=True)
        continue
    xs, ys = [i % w for i in bright], [i // w for i in bright]
    x, y = sum(xs) / len(xs) + 0.5, sum(ys) / len(ys) + 0.5
    size = (max(xs) + 1 - min(xs)) / w * 100, (max(ys) + 1 - min(ys)) / h * 100
    print(json.dumps({"x": x / w * 100, "y": y / h * 100, "width": size[0], "height": size[1]}), flush=True)
