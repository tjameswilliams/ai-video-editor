//! Pictures as cameras give them, made ready to show and to write.

use ave_core::model::Rotation;
use ffmpeg::color;
use ffmpeg::util::frame::Video as RawFrame;

use crate::writer::nv12_frame;

/// Memory with a picture in `NV12`: brightness, then both colors interleaved at
/// half size. Each plane has its bytes and how many bytes apart its rows are.
pub struct CameraPicture<'a> {
    pub size: (u32, u32),
    pub luma: (&'a [u8], usize),
    pub chroma: (&'a [u8], usize),
    /// Many cameras use the colors of older video, others those of HD.
    pub bt601: bool,
}

/// A copy of the picture that is turned as asked, in the colors that
/// [`MediaWriter`](crate::MediaWriter) needs. The last row or column is left out
/// when their number is odd.
pub fn upright(picture: &CameraPicture, turn: Rotation) -> RawFrame {
    let (width, height) = ((picture.size.0 & !1).max(2), (picture.size.1 & !1).max(2));
    let mut frame = nv12_frame(width, height);
    for (plane, (bytes, stride), rows) in [
        (0, picture.luma, height as usize),
        (1, picture.chroma, height as usize / 2),
    ] {
        let to = frame.stride(plane);
        let out = frame.data_mut(plane).chunks_mut(to);
        for (out, row) in out.zip(bytes.chunks(stride)).take(rows) {
            out[..width as usize].copy_from_slice(&row[..width as usize]);
        }
    }
    if picture.bt601 {
        to_bt709(&mut frame);
    }
    let mut frame = match turn {
        Rotation::None => frame,
        _ => turned(&frame, turn),
    };
    frame.set_color_space(color::Space::BT709);
    frame.set_color_range(color::Range::MPEG);
    frame
}

/// How much of both colors goes into each of the new values.
struct Mix {
    luma: [f32; 2],
    blue: [f32; 2],
    red: [f32; 2],
}

/// From the share of red and blue in brightness for both kinds of video.
const fn mix((red, blue): (f32, f32), (new_red, new_blue): (f32, f32)) -> Mix {
    let green = 1.0 - red - blue;
    let new_green = 1.0 - new_red - new_blue;
    // What one step of blue and red color adds to red, green and blue light.
    let from_blue = [0.0, -2.0 * (1.0 - blue) * blue / green, 2.0 * (1.0 - blue)];
    let from_red = [2.0 * (1.0 - red), -2.0 * (1.0 - red) * red / green, 0.0];
    const fn luma(light: [f32; 3], share: [f32; 3]) -> f32 {
        light[0] * share[0] + light[1] * share[1] + light[2] * share[2]
    }
    let share = [new_red, new_green, new_blue];
    let luma = [luma(from_blue, share), luma(from_red, share)];
    let (blue_scale, red_scale) = (2.0 * (1.0 - new_blue), 2.0 * (1.0 - new_red));
    Mix {
        luma,
        blue: [
            (from_blue[2] - luma[0]) / blue_scale,
            (from_red[2] - luma[1]) / blue_scale,
        ],
        red: [
            (from_blue[0] - luma[0]) / red_scale,
            (from_red[0] - luma[1]) / red_scale,
        ],
    }
}

const MIX: Mix = mix((0.299, 0.114), (0.2126, 0.0722));
/// Brightness has fewer steps than color.
const LUMA_STEPS: f32 = 219.0 / 224.0;

fn to_bt709(frame: &mut RawFrame) {
    let (width, height) = (frame.width() as usize, frame.height() as usize);
    let (luma_stride, chroma_stride) = (frame.stride(0), frame.stride(1));
    let mut shifts = vec![0.0; width / 2];
    for row in 0..height / 2 {
        let chroma = &mut frame.data_mut(1)[row * chroma_stride..][..width];
        for (shift, pair) in shifts.iter_mut().zip(chroma.as_chunks_mut::<2>().0) {
            let (blue, red) = (f32::from(pair[0]) - 128.0, f32::from(pair[1]) - 128.0);
            let mixed = |part: [f32; 2]| blue * part[0] + red * part[1];
            *shift = mixed(MIX.luma) * LUMA_STEPS + 0.5;
            // Turning a number into a byte keeps it between 0 and 255.
            *pair = [
                (mixed(MIX.blue) + 128.5) as u8,
                (mixed(MIX.red) + 128.5) as u8,
            ];
        }
        for line in 0..2 {
            let luma = &mut frame.data_mut(0)[(row * 2 + line) * luma_stride..][..width];
            for (pair, shift) in luma.as_chunks_mut::<2>().0.iter_mut().zip(&shifts) {
                *pair = pair.map(|value| (f32::from(value) + shift) as u8);
            }
        }
    }
}

fn turned(frame: &RawFrame, turn: Rotation) -> RawFrame {
    let (width, height) = turn.turn((frame.width(), frame.height()));
    let mut out = nv12_frame(width, height);
    turn_plane::<1>(frame, &mut out, 0, turn);
    turn_plane::<2>(frame, &mut out, 1, turn);
    out
}

/// Turns a plane in which `N` bytes belong together.
fn turn_plane<const N: usize>(from: &RawFrame, to: &mut RawFrame, plane: usize, turn: Rotation) {
    let scale = plane + 1;
    let (columns, rows) = (
        from.width() as usize / scale,
        from.height() as usize / scale,
    );
    let (stride, out_stride) = (from.stride(plane), to.stride(plane));
    let bytes = from.data(plane);
    let out = to.data_mut(plane);
    // In blocks, so that neither picture jumps around in memory too much.
    const BLOCK: usize = 32;
    for top in (0..rows).step_by(BLOCK) {
        for left in (0..columns).step_by(BLOCK) {
            for row in top..rows.min(top + BLOCK) {
                let line = bytes[row * stride..][..columns * N].as_chunks::<N>().0;
                for (column, value) in line.iter().enumerate().skip(left).take(BLOCK) {
                    let (x, y) = match turn {
                        Rotation::None => (column, row),
                        Rotation::Clockwise90 => (rows - 1 - row, column),
                        Rotation::Half => (columns - 1 - column, rows - 1 - row),
                        Rotation::Clockwise270 => (row, columns - 1 - column),
                    };
                    out[y * out_stride + x * N..][..N].copy_from_slice(value);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A picture in which every value is different, with rows further apart
    /// than they are long.
    fn picture(chroma: &[u8], luma: &[u8], turn: Rotation, bt601: bool) -> RawFrame {
        let picture = CameraPicture {
            size: (4, 2),
            luma: (luma, 6),
            chroma: (chroma, 6),
            bt601,
        };
        upright(&picture, turn)
    }

    fn rows(frame: &RawFrame, plane: usize) -> Vec<Vec<u8>> {
        let rows = frame.data(plane).chunks(frame.stride(plane));
        rows.take(frame.height() as usize / (plane + 1))
            .map(|row| row[..frame.width() as usize].to_vec())
            .collect()
    }

    const LUMA: [u8; 12] = [1, 2, 3, 4, 99, 99, 5, 6, 7, 8, 99, 99];
    const CHROMA: [u8; 6] = [10, 11, 20, 21, 99, 99];

    #[test]
    fn pictures_are_turned() {
        let turned = |turn| {
            let frame = picture(&CHROMA, &LUMA, turn, false);
            (rows(&frame, 0), rows(&frame, 1))
        };
        assert_eq!(
            turned(Rotation::None),
            (
                vec![vec![1, 2, 3, 4], vec![5, 6, 7, 8]],
                vec![vec![10, 11, 20, 21]]
            )
        );
        assert_eq!(
            turned(Rotation::Clockwise90),
            (
                vec![vec![5, 1], vec![6, 2], vec![7, 3], vec![8, 4]],
                vec![vec![10, 11], vec![20, 21]]
            )
        );
        assert_eq!(
            turned(Rotation::Half),
            (
                vec![vec![8, 7, 6, 5], vec![4, 3, 2, 1]],
                vec![vec![20, 21, 10, 11]]
            )
        );
        assert_eq!(
            turned(Rotation::Clockwise270),
            (
                vec![vec![4, 8], vec![3, 7], vec![2, 6], vec![1, 5]],
                vec![vec![20, 21], vec![10, 11]]
            )
        );
    }

    #[test]
    fn older_colors_become_those_of_hd() {
        // Pure red, green and blue light in both kinds of video.
        for (old, new) in [
            ([81u8, 90, 240], [63u8, 102, 240]),
            ([145, 54, 34], [173, 42, 26]),
            ([41, 240, 110], [32, 240, 118]),
            ([180, 128, 128], [180, 128, 128]),
        ] {
            let chroma = [old[1], old[2], old[1], old[2], 0, 0];
            let frame = picture(&chroma, &[old[0]; 12], Rotation::None, true);
            let got = [
                rows(&frame, 0)[0][0],
                rows(&frame, 1)[0][0],
                rows(&frame, 1)[0][1],
            ];
            for (got, new) in got.into_iter().zip(new) {
                assert!(
                    got.abs_diff(new) <= 1,
                    "{old:?} became {got:?}, not {new:?}"
                );
            }
        }
    }
}
