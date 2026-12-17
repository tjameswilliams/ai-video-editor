#!/bin/zsh
# Recreates the reference frames for the renderer's picture tests, using the
# same FFmpeg filters the original app exports with. Needs ffmpeg on the path.
set -e
out=${0:A:h}/../crates/ave-render/tests/fixtures
cd $(mktemp -d)
tags=(-pix_fmt yuv420p -colorspace bt709 -color_range tv -color_primaries bt709 -color_trc bt709)

# Two unlike pictures with detail everywhere, so a shift of one pixel shows.
ffmpeg -nostdin -y -v error -f lavfi -i "testsrc2=s=64x36:r=10:d=1" -vf "trim=end_frame=1" $tags -c:v ffv1 a.mkv
ffmpeg -nostdin -y -v error -f lavfi -i "mandelbrot=s=64x36:r=10" -vf "trim=end_frame=1,negate" $tags -c:v ffv1 b.mkv

# In the order of TransitionKind. Frames at 10%, 30%, 60% and 90%.
for kind in fade fadeblack wipeleft wiperight wipeup wipedown \
            slideleft slideright slideup slidedown circlecrop squeezeh; do
  ffmpeg -nostdin -y -v error -i a.mkv -i b.mkv -filter_complex \
    "[0]loop=9:1,setpts=N/10/TB,settb=1/10,fps=10[a];[1]loop=9:1,setpts=N/10/TB,settb=1/10,fps=10[b];
     [a][b]xfade=transition=$kind:duration=1:offset=0,format=yuv420p,select='eq(n,1)+eq(n,3)+eq(n,6)+eq(n,9)'" \
    -fps_mode passthrough -f rawvideo $kind.yuv
  [[ $(stat -f %z $kind.yuv) == $((64 * 36 * 3 / 2 * 4)) ]] || { echo "$kind: wrong size"; exit 1 }
  cat $kind.yuv >> transitions.yuv
done

# Brightness of both pictures at half size, then of their middle enlarged twice.
for size in "scale=32:18" "crop=32:18,scale=64:36"; do
  for picture in a b; do
    ffmpeg -nostdin -y -v error -i $picture.mkv -vf "format=yuv420p,extractplanes=y,$size,format=gray" -f rawvideo scaled.gray
    cat scaled.gray >> scaled-all.gray
  done
done
cp a.mkv b.mkv transitions.yuv $out/
cp scaled-all.gray $out/scaled.gray
