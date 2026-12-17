use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Easing {
    Linear,
    EaseIn,
    EaseOut,
    #[default]
    EaseInOut,
}

impl Easing {
    /// Eased progress for `t`, clamped to 0..1.
    pub fn apply(self, t: f64) -> f64 {
        let x = t.clamp(0.0, 1.0);
        match self {
            Easing::Linear => x,
            Easing::EaseIn => x.powi(3),
            Easing::EaseOut => 1.0 - (1.0 - x).powi(3),
            Easing::EaseInOut if x < 0.5 => 4.0 * x.powi(3),
            Easing::EaseInOut => 1.0 - (-2.0 * x + 2.0).powi(3) / 2.0,
        }
    }
}

/// How far "on" something is at `t` when it ramps in from `start`, holds, and
/// ramps out to `end`. Zero outside the range. If the two ramps do not fit,
/// both shrink in proportion.
pub fn ramp_envelope(
    t: f64,
    start: f64,
    end: f64,
    ramp_in: f64,
    ramp_out: f64,
    easing: Easing,
) -> f64 {
    let duration = end - start;
    if duration <= 0.0 || t < start || t > end {
        return 0.0;
    }
    let (ramp_in, ramp_out) = fit_ramps(duration, ramp_in, ramp_out);
    let local = t - start;
    if ramp_in > 0.0 && local < ramp_in {
        easing.apply(local / ramp_in)
    } else if ramp_out > 0.0 && local > duration - ramp_out {
        easing.apply((duration - local) / ramp_out)
    } else {
        1.0
    }
}

/// Scales two ramps down together so they fit inside `duration`.
pub(crate) fn fit_ramps(duration: f64, ramp_in: f64, ramp_out: f64) -> (f64, f64) {
    let (ramp_in, ramp_out) = (ramp_in.max(0.0), ramp_out.max(0.0));
    let total = ramp_in + ramp_out;
    if total > duration && total > 0.0 {
        let k = duration / total;
        (ramp_in * k, ramp_out * k)
    } else {
        (ramp_in, ramp_out)
    }
}
