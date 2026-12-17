//! The movements graphics are made of. Times are in seconds.

/// Goes from 0 to 1 while `time` goes from `start` to `end`.
pub fn ramp(time: f64, start: f64, end: f64) -> f64 {
    if end <= start {
        return if time >= end { 1.0 } else { 0.0 };
    }
    ((time - start) / (end - start)).clamp(0.0, 1.0)
}

pub fn between(from: f64, to: f64, progress: f64) -> f64 {
    from + (to - from) * progress
}

/// Starts fast and settles gently.
pub fn ease_out(progress: f64) -> f64 {
    1.0 - (1.0 - progress).powi(3)
}

/// How far something on a spring has moved from 0 towards 1, `time` after it
/// was let go. It may go a little too far before it settles.
pub fn spring(time: f64, damping: f64, stiffness: f64) -> f64 {
    let time = time.max(0.0);
    let speed = stiffness.sqrt();
    let ratio = damping / (2.0 * speed);
    if ratio >= 1.0 {
        return 1.0 - (-speed * time).exp() * (1.0 + speed * time);
    }
    let wave = speed * (1.0 - ratio * ratio).sqrt();
    let (sin, cos) = (wave * time).sin_cos();
    1.0 - (-ratio * speed * time).exp() * (ratio * speed / wave * sin + cos)
}

/// The names that [`ease`] knows.
pub(crate) const EASINGS: [&str; 8] = [
    "linear",
    "ease_in",
    "ease_out",
    "ease_in_out",
    "expo_out",
    "back_out",
    "elastic_out",
    "bounce_out",
];

/// Where something is after a part of its time, from 0 to 1.
pub(crate) fn ease(name: &str, part: f64) -> Option<f64> {
    let left = 1.0 - part;
    Some(match name {
        "linear" => part,
        "ease_in" => part.powi(3),
        "ease_out" => ease_out(part),
        "ease_in_out" if part < 0.5 => 4.0 * part.powi(3),
        "ease_in_out" => 1.0 - 4.0 * left.powi(3),
        "expo_out" if part >= 1.0 => 1.0,
        "expo_out" => 1.0 - 2f64.powf(-10.0 * part),
        // Goes a tenth too far.
        "back_out" => 1.0 - 2.70158 * left.powi(3) + 1.70158 * left.powi(2),
        "elastic_out" if part <= 0.0 || part >= 1.0 => part,
        "elastic_out" => {
            let turn = std::f64::consts::TAU / 3.0;
            1.0 + 2f64.powf(-10.0 * part) * ((part * 10.0 - 0.75) * turn).sin()
        }
        "bounce_out" => {
            let hop = |from: f64, height: f64| 7.5625 * (part - from).powi(2) + height;
            match part * 2.75 {
                p if p < 1.0 => hop(0.0, 0.0),
                p if p < 2.0 => hop(1.5 / 2.75, 0.75),
                p if p < 2.5 => hop(2.25 / 2.75, 0.9375),
                _ => hop(2.625 / 2.75, 0.984375),
            }
        }
        _ => return None,
    })
}

/// A curve from CSS's `cubic-bezier()`.
pub(crate) fn bezier([x1, y1, x2, y2]: [f64; 4], part: f64) -> f64 {
    let (x1, x2) = (x1.clamp(0.0, 1.0), x2.clamp(0.0, 1.0));
    let at = |a: f64, b: f64, t: f64| {
        let left = 1.0 - t;
        3.0 * left * left * t * a + 3.0 * left * t * t * b + t.powi(3)
    };
    // Time only goes forward along the curve, so halving finds the point.
    let (mut low, mut high) = (0.0, 1.0);
    for _ in 0..40 {
        let middle = (low + high) / 2.0;
        if at(x1, x2, middle) < part {
            low = middle;
        } else {
            high = middle;
        }
    }
    at(y1, y2, (low + high) / 2.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn springs_match_the_original() {
        // From Remotion's spring(), at 30 frames per second.
        let cases = [
            (5.0, 22.0, 140.0, 0.6125),
            (10.0, 15.0, 100.0, 0.9737),
            (3.0, 10.0, 220.0, 0.6809),
        ];
        for (frame, damping, stiffness, want) in cases {
            let got = spring(frame / 30.0, damping, stiffness);
            assert!((got - want).abs() < 0.0001, "{got} instead of {want}");
        }
        assert_eq!(spring(-1.0, 10.0, 100.0), 0.0);
        assert!((spring(10.0, 10.0, 100.0) - 1.0).abs() < 1e-6);
    }

    #[test]
    fn ramps_stay_in_range() {
        assert_eq!(ramp(0.0, 1.0, 2.0), 0.0);
        assert_eq!(ramp(1.5, 1.0, 2.0), 0.5);
        assert_eq!(ramp(3.0, 1.0, 2.0), 1.0);
        assert_eq!(ramp(1.0, 1.0, 1.0), 1.0);
    }

    #[test]
    fn easings_start_and_end_in_place() {
        for name in EASINGS {
            let ends = [0.0, 1.0].map(|part| ease(name, part).unwrap());
            assert!(
                ends[0].abs() < 1e-9 && (ends[1] - 1.0).abs() < 1e-9,
                "{name}"
            );
        }
        assert_eq!(ease("sideways", 0.5), None);
    }

    #[test]
    fn curves_match_css() {
        // CSS's own "ease" halfway.
        assert!((bezier([0.25, 0.1, 0.25, 1.0], 0.5) - 0.8024).abs() < 1e-3);
        assert!((bezier([0.0, 0.0, 1.0, 1.0], 0.3) - 0.3).abs() < 1e-6);
        assert!(bezier([0.3, 1.0, 0.3, 1.0], 1.0) > 0.9999);
    }
}
