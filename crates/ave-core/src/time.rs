//! Mapping between source-file time and timeline time.

use crate::easing::fit_ramps;

/// Playback speed over a trimmed span: ramps 1x to `speed`, holds, ramps back.
/// "Source" is seconds into the trimmed span; "output" is seconds on the timeline.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SpeedProfile {
    source_duration: f64,
    speed: f64,
    ramp_in: f64,
    ramp_out: f64,
}

impl SpeedProfile {
    pub fn new(source_duration: f64, speed: f64, ramp_in: f64, ramp_out: f64) -> Self {
        let source_duration = source_duration.max(0.0);
        // Speeds that cannot play are treated as normal speed.
        let speed = if speed.is_finite() && speed > 0.0 {
            speed
        } else {
            1.0
        };
        let (ramp_in, ramp_out) = fit_ramps(source_duration, ramp_in, ramp_out);
        Self {
            source_duration,
            speed,
            ramp_in,
            ramp_out,
        }
    }

    pub fn source_duration(&self) -> f64 {
        self.source_duration
    }

    /// Length on the timeline.
    pub fn output_duration(&self) -> f64 {
        self.to_output(self.source_duration)
    }

    /// Source seconds each ramp really covers, after fitting them to the clip.
    pub fn ramps(&self) -> (f64, f64) {
        (self.ramp_in, self.ramp_out)
    }

    /// The stretch of constant speed between the ramps, in output time.
    pub fn steady_span(&self) -> (f64, f64) {
        if self.speed == 1.0 {
            return (0.0, self.source_duration);
        }
        (
            self.to_output(self.ramp_in),
            self.to_output(self.source_duration - self.ramp_out),
        )
    }

    pub fn to_output(&self, source: f64) -> f64 {
        let t = source.clamp(0.0, self.source_duration);
        if self.speed == 1.0 {
            return t;
        }
        let ramp_out_start = self.source_duration - self.ramp_out;
        let mut out = ramp_to_output(t.min(self.ramp_in), self.ramp_in, 1.0, self.speed);
        if t > self.ramp_in {
            out += (t.min(ramp_out_start) - self.ramp_in).max(0.0) / self.speed;
        }
        if t > ramp_out_start {
            out += ramp_to_output(t - ramp_out_start, self.ramp_out, self.speed, 1.0);
        }
        out
    }

    pub fn to_source(&self, output: f64) -> f64 {
        if self.speed == 1.0 {
            return output.clamp(0.0, self.source_duration);
        }
        let output = output.max(0.0);
        let ramp_out_start = self.source_duration - self.ramp_out;
        let ramp_in_end = self.to_output(self.ramp_in);
        let hold_end = self.to_output(ramp_out_start);
        let source = if output < ramp_in_end {
            ramp_to_source(output, self.ramp_in, 1.0, self.speed)
        } else if output < hold_end || self.ramp_out <= 0.0 {
            self.ramp_in + (output - ramp_in_end) * self.speed
        } else {
            ramp_out_start + ramp_to_source(output - hold_end, self.ramp_out, self.speed, 1.0)
        };
        source.clamp(0.0, self.source_duration)
    }

    /// Instantaneous speed at a timeline position, for audio resampling.
    pub fn speed_at(&self, output: f64) -> f64 {
        let t = self.to_source(output);
        let ramp_out_start = self.source_duration - self.ramp_out;
        if self.ramp_in > 0.0 && t < self.ramp_in {
            1.0 + (self.speed - 1.0) * t / self.ramp_in
        } else if self.ramp_out > 0.0 && t > ramp_out_start {
            self.speed + (1.0 - self.speed) * (t - ramp_out_start) / self.ramp_out
        } else {
            self.speed
        }
    }
}

/// Below this speed change a ramp is treated as constant: the exact formula
/// divides by the difference.
const FLAT_RAMP: f64 = 1e-3;

/// Timeline time spent crossing the first `d` source seconds of a linear ramp
/// from `from` to `to` that lasts `len` source seconds (the integral of 1/speed).
fn ramp_to_output(d: f64, len: f64, from: f64, to: f64) -> f64 {
    if d <= 0.0 || len <= 0.0 {
        0.0
    } else if (to - from).abs() < FLAT_RAMP {
        d / from
    } else {
        len / (to - from) * (1.0 + (to - from) * d / (from * len)).ln()
    }
}

/// Inverse of [`ramp_to_output`].
fn ramp_to_source(out: f64, len: f64, from: f64, to: f64) -> f64 {
    if out <= 0.0 || len <= 0.0 {
        0.0
    } else if (to - from).abs() < FLAT_RAMP {
        out * from
    } else {
        from * len / (to - from) * ((out * (to - from) / len).exp() - 1.0)
    }
}

/// Frames per so many seconds: the exact fraction video files store. Rates
/// such as 29.97 are really 30000/1001.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameRate {
    pub frames: i32,
    pub seconds: i32,
}

impl FrameRate {
    pub fn new(rate: f64) -> Self {
        let whole = rate.round();
        let broadcast = (rate * 1.001).round();
        let (frames, seconds) = if (rate - whole).abs() < 0.001 {
            (whole.max(1.0) as i32, 1)
        } else if (rate - broadcast / 1.001).abs() < 0.005 {
            (broadcast as i32 * 1000, 1001)
        } else {
            ((rate * 1000.0).round().max(1.0) as i32, 1000)
        };
        Self { frames, seconds }
    }

    /// How many frames start before `duration` is over. Rounding errors in the
    /// duration must not add one.
    pub fn frames_in(self, duration: f64) -> u64 {
        (duration / self.time_of(1) - 1e-6).ceil().max(0.0) as u64
    }

    pub fn per_second(self) -> f64 {
        f64::from(self.frames) / f64::from(self.seconds)
    }

    /// When a frame starts, in seconds.
    pub fn time_of(self, frame: u64) -> f64 {
        frame as f64 * f64::from(self.seconds) / f64::from(self.frames)
    }

    /// The frame on screen at `time`.
    pub fn frame_at(self, time: f64) -> u64 {
        // Seconds turned into frames and back must give the same frame.
        (time / self.time_of(1) + 1e-6).floor().max(0.0) as u64
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_rates_become_exact_fractions() {
        let fraction = |rate| {
            let rate = FrameRate::new(rate);
            (rate.frames, rate.seconds)
        };
        assert_eq!(fraction(30.0), (30, 1));
        assert_eq!(fraction(29.97), (30000, 1001));
        assert_eq!(fraction(30000.0 / 1001.0), (30000, 1001));
        assert_eq!(fraction(23.976), (24000, 1001));
        assert_eq!(fraction(59.94), (60000, 1001));
        assert_eq!(fraction(12.5), (12500, 1000));
    }

    #[test]
    fn rounding_adds_no_frames() {
        let rate = FrameRate::new(30.0);
        assert_eq!(rate.frames_in(0.1 + 0.2), 9);
        assert_eq!(rate.frames_in(0.31), 10);
        assert_eq!(rate.frames_in(0.0), 0);
    }

    #[test]
    fn every_frame_is_found_at_its_own_start() {
        for per_second in [23.976, 25.0, 29.97, 30.0, 59.94, 60.0] {
            let rate = FrameRate::new(per_second);
            for frame in 0..20_000 {
                assert_eq!(rate.frame_at(rate.time_of(frame)), frame);
            }
        }
    }
}
