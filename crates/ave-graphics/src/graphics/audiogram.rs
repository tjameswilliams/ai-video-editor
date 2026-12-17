//! Pictures of sound.

use std::f64::consts::TAU;

use taffy::{AlignItems, JustifyContent};

use crate::Moment;
use crate::library::{Category, Graphic};
use crate::node::{Line, Node};
use crate::settings::{Field, Kind, Settings};

/// Where a project keeps what the samples were taken from. Without it they are
/// an example, or spread over the whole time of the graphic.
pub const HEARD: &str = "heard";
/// In there: how many samples there are for each second.
pub const RATE: &str = "rate";

pub const BARS: Graphic = Graphic {
    id: "audiogram.bars",
    name: "Audiogram",
    category: Category::Special,
    about: "Bars, a wave or a ring that move with the sound.",
    seconds: 8.0,
    place: [50.0, 50.0, 70.0, 20.0],
    fields: &[
        Field::new("samples", "Loudness", Kind::Numbers),
        Field::choice(
            "style",
            "Style",
            "bars",
            &[("bars", "Bars"), ("wave", "Wave"), ("circular", "Ring")],
        ),
        Field::number("barCount", "Bars", 48.0, (1.0, 500.0), 1.0),
        Field::color("barColor", "Color", "#3b82f6"),
        Field::color("backgroundColor", "Background", "transparent"),
        Field::new("mirrored", "Both ways", Kind::Toggle(true)),
        Field::number("reactiveness", "Sensitivity", 1.4, (0.0, 10.0), 0.1),
        Field::number("minHeightPct", "Least height (%)", 6.0, (0.0, 100.0), 1.0),
        Field::new("roundedCaps", "Round ends", Kind::Toggle(true)),
    ],
    example: "{}",
    draw: |s, at| {
        let page = Node::page().fill(s.color("backgroundColor"));
        let bars = heights(s, at);
        match s.choice("style") {
            "circular" => page.child(ring(s, &bars)),
            "wave" => page.child(wave(s, &bars)),
            _ => {
                let most = if s.is_on("mirrored") { 0.8 } else { 1.0 };
                let radius = if s.is_on("roundedCaps") { 9999.0 } else { 2.0 };
                let bars = bars.iter().map(|height| {
                    Node::row()
                        .grow()
                        .part_height(height * most)
                        .min_height(4.0)
                        .fill(s.color("barColor"))
                        .radius(radius)
                });
                page.child(
                    Node::row()
                        .full_width()
                        .full_height()
                        .align(AlignItems::CENTER)
                        .spread(JustifyContent::SPACE_BETWEEN)
                        .part_padding(0.06)
                        .part_gap(0.01)
                        .children(bars.collect::<Vec<_>>()),
                )
            }
        }
    },
};

/// How high each bar is, from 0 to 1. Together they show a short stretch of
/// sound around the current moment.
fn heights(s: &Settings, at: &Moment) -> Vec<f64> {
    let count = s.number("barCount") as usize;
    let samples = s.numbers("samples");
    if samples.is_empty() {
        return vec![0.0; count];
    }
    let heard = s.given().get(HEARD);
    let rate = heard.and_then(|h| h[RATE].as_f64());
    let now = match rate {
        Some(rate) => at.time * rate,
        None => at.time / at.duration.max(0.0001) * samples.len() as f64,
    };
    let stretch = (count * 2).max(16) as f64;
    let power = 1.0 / s.number("reactiveness").max(0.1);
    let least = s.number("minHeightPct") / 100.0;
    let bar = |i: usize| {
        let offset = (i as f64 / (count - 1).max(1) as f64 - 0.5) * stretch;
        let index = (now + offset).round();
        let last = (samples.len() - 1) as f64;
        // Before and after what was listened to, nothing is known.
        let is_known = rate.is_none() || (0.0..=last).contains(&index);
        let sample = samples[index.clamp(0.0, last) as usize].as_f64();
        let sample = sample.filter(|_| is_known).unwrap_or(0.0);
        sample.max(0.0).powf(power).min(1.0).max(least)
    };
    (0..count).map(bar).collect()
}

fn wave(s: &Settings, bars: &[f64]) -> Node {
    let (width, height) = (1000.0, 400.0);
    let middle = height / 2.0;
    let step = width / (bars.len() - 1).max(1) as f64;
    let color = s.color("barColor");
    let side = |direction: f64| {
        let points = bars
            .iter()
            .enumerate()
            .map(move |(i, bar)| (i as f64 * step, middle + direction * bar * middle * 0.9));
        points.collect::<Vec<_>>()
    };
    let mut lines = vec![Line::through(side(-1.0), color, 4.0)];
    if s.is_on("mirrored") {
        lines.push(Line::through(side(1.0), color.faded(0.6), 4.0));
    }
    Node::drawing((width, height), true, lines)
        .full_width()
        .full_height()
}

fn ring(s: &Settings, bars: &[f64]) -> Node {
    let side = 400.0;
    let (center, inner) = (side / 2.0, side * 0.22);
    let lines = bars.iter().enumerate().map(|(i, bar)| {
        let (sin, cos) = (i as f64 / bars.len() as f64 * TAU - TAU / 4.0).sin_cos();
        let at = |far: f64| (center + cos * far, center + sin * far);
        let width = side / bars.len() as f64 * 0.6;
        let end = at(inner + bar * side * 0.22);
        Line::straight(at(inner), end, s.color("barColor"), width)
    });
    Node::drawing((side, side), false, lines.collect())
        .full_width()
        .full_height()
}
