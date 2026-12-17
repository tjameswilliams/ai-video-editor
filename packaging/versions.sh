# What the app for the Mac is made of and what it needs.

# The oldest macOS that it runs on, and the version of Darwin in it.
MACOS=14.0
DARWIN=23

FFMPEG=9.1
FFMPEG_FROM="https://ffmpeg.org/releases/ffmpeg-$FFMPEG.tar.xz"
FFMPEG_SUM=1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433

VPX_FROM=https://github.com/webmproject/libvpx/archive/refs/tags/v1.17.0.tar.gz
VPX_SUM=1020f184046187baa2985dbde38e0691f49c44088bca7a1842b0236c6081dc0a

OPUS_FROM=https://ftp.osuosl.org/pub/xiph/releases/opus/opus-1.6.1.tar.gz
OPUS_SUM=6ffcb593207be92584df15b32466ed64bbec99109f007c82205f0194572411a1

DAV1D_FROM=https://code.videolan.org/videolan/dav1d/-/archive/1.5.5/dav1d-1.5.5.tar.bz2
DAV1D_SUM=afc5378daba30eafd11d7b4f0ec863270d7b175f38393a2e1e0ff76f3a45c8b9

# Only builds dav1d, and is not shipped.
MESON_FROM=https://github.com/mesonbuild/meson/releases/download/1.12.1/meson-1.12.1.tar.gz
MESON_SUM=ab0a6ca09f8ef70c564c8241fb5a23957886a0b53fb58412b5e07eaf07dba743
