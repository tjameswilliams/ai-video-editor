//! Lays out a tree of nodes and draws it.

use std::sync::Arc;

use glifo::FontEmbolden;
use parley::PositionedLayoutItem;
use taffy::{AvailableSpace, NodeId, TaffyTree};
use vello_cpu::filter_effects::{EdgeMode, Filter, FilterPrimitive};
use vello_cpu::kurbo::{
    Affine, BezPath, Diagonal2, Ellipse, Join, Rect, RoundedRect, RoundedRectRadii, Shape, Stroke,
};
use vello_cpu::peniko::{
    BlendMode, Compose, Extend, Fill as Rule, ImageAlphaType, ImageQuality, ImageSampler, Mix,
};
use vello_cpu::{
    Glyph, Image, ImageSource, PixelMetadata, Pixmap, RenderContext, RenderSettings, Resources,
};

use crate::css::{Color, Shadow};
use crate::fill::Fill;
use crate::node::{Content, Drawing, Fit, Line, Look, Node, Text};
use crate::pictures::Pictures;
use crate::text::{Block, Typesetter};

/// How far curves may be off, in pixels of the finished picture.
const TOLERANCE: f64 = 0.05;
/// Grain repeats after this many pixels, which nobody can see.
const GRAIN: u16 = 256;

/// Draws graphics on the processor. Keeps what it can reuse between frames,
/// so one that stays around is faster than a new one each time.
pub struct Painter {
    typesetter: Typesetter,
    resources: Resources,
    canvas: Option<(RenderContext, Pixmap)>,
}

type Tree = TaffyTree<Block>;

/// A node with its place in the layout.
struct Placed<'a> {
    node: &'a Node,
    id: NodeId,
    children: Vec<Placed<'a>>,
}

impl Default for Painter {
    fn default() -> Self {
        Self::new()
    }
}

impl Painter {
    pub fn new() -> Self {
        Self {
            typesetter: Typesetter::new(),
            resources: Resources::new(),
            canvas: None,
        }
    }

    /// Draws `node` filling a page of the given size, enlarged or reduced to
    /// `output` pixels. Returns rows of red, green, blue and opacity, with the
    /// colors multiplied by the opacity.
    pub fn paint(
        &mut self,
        node: &Node,
        page: (f32, f32),
        output: (u16, u16),
        pictures: Option<&Pictures>,
    ) -> &[u8] {
        let mut tree = Tree::new();
        let root = self.place(&mut tree, node);
        let room = taffy::Size {
            width: AvailableSpace::Definite(page.0),
            height: AvailableSpace::Definite(page.1),
        };
        let measured =
            tree.compute_layout_with_measure(root.id, room, |inputs, _, block, style| {
                taffy::compute_leaf_layout(
                    inputs,
                    style,
                    |_, _| 0.0,
                    |known, room| {
                        block.map_or(taffy::Size::ZERO, |block| measure(block, known, room))
                    },
                )
            });
        measured.expect("every node in the tree was just added");

        let (width, height) = (output.0.max(1), output.1.max(1));
        let (mut context, mut pixels) = match self.canvas.take() {
            Some((mut context, pixels)) if (pixels.width(), pixels.height()) == (width, height) => {
                context.reset();
                (context, pixels)
            }
            _ => {
                let settings = RenderSettings::default();
                let context = RenderContext::new_with(width, height, settings);
                (context, Pixmap::new(width, height))
            }
        };
        let scale = Affine::scale_non_uniform(
            f64::from(width) / f64::from(page.0.max(1.0)),
            f64::from(height) / f64::from(page.1.max(1.0)),
        );
        let mut drawing = Pass {
            context: &mut context,
            resources: &mut self.resources,
            typesetter: &mut self.typesetter,
            tree: &mut tree,
            pictures,
        };
        drawing.draw(&root, scale);
        context.flush();
        context.render(&mut pixels, &mut self.resources);
        let (_, pixels) = self.canvas.insert((context, pixels));
        pixels.data_as_u8_slice()
    }

    fn place<'a>(&mut self, tree: &mut Tree, node: &'a Node) -> Placed<'a> {
        let layout = node.layout.clone();
        let children: Vec<_> = match &node.content {
            Content::Nodes(nodes) => nodes.iter().map(|n| self.place(tree, n)).collect(),
            _ => vec![],
        };
        let added = match &node.content {
            Content::Text(text) => tree.new_leaf_with_context(layout, self.typesetter.block(text)),
            _ => {
                let ids: Vec<_> = children.iter().map(|c| c.id).collect();
                tree.new_with_children(layout, &ids)
            }
        };
        Placed {
            node,
            id: added.expect("the children were just added"),
            children,
        }
    }
}

fn measure(
    block: &mut Block,
    known: taffy::Size<Option<f32>>,
    room: taffy::Size<AvailableSpace>,
) -> taffy::Size<f32> {
    let width = known.width.unwrap_or(match room.width {
        AvailableSpace::MinContent => block.narrowest,
        AvailableSpace::MaxContent => block.widest,
        AvailableSpace::Definite(width) => width.clamp(
            block.narrowest.min(block.widest),
            block.widest.max(block.narrowest),
        ),
    });
    let height = known.height.unwrap_or_else(|| block.break_at(width));
    taffy::Size { width, height }
}

/// Everything needed while drawing one tree.
struct Pass<'a> {
    context: &'a mut RenderContext,
    resources: &'a mut Resources,
    typesetter: &'a mut Typesetter,
    tree: &'a mut Tree,
    pictures: Option<&'a Pictures>,
}

impl Pass<'_> {
    fn draw(&mut self, placed: &Placed, outside: Affine) {
        let look = &placed.node.look;
        if look.opacity <= 0.0 || look.scale.0 == 0.0 || look.scale.1 == 0.0 {
            return;
        }
        let layout = *self.tree.layout(placed.id).expect("it was laid out");
        let size = (f64::from(layout.size.width), f64::from(layout.size.height));
        let still = (look.origin.0.of(size.0), look.origin.1.of(size.1));
        let shift = (look.shift.0.of(size.0), look.shift.1.of(size.1));
        let skew = (look.skew.0.to_radians(), look.skew.1.to_radians());
        let transform = outside
            * Affine::translate((f64::from(layout.location.x), f64::from(layout.location.y)))
            * Affine::translate((shift.0 + still.0, shift.1 + still.1))
            * Affine::rotate(look.turn.to_radians())
            * Affine::scale_non_uniform(look.scale.0, look.scale.1)
            * Affine::skew(skew.0.tan(), skew.1.tan())
            * Affine::translate((-still.0, -still.1));

        // Filters go by the transform of when they start.
        self.context.set_transform(transform);
        let layers = self.open_layers(look);
        self.draw_box(look, size);
        if look.clip {
            let edge = outline(look, size, 0.0);
            self.context.push_clip_path(&edge);
        }
        match &placed.node.content {
            Content::Nodes(_) => {
                for child in &placed.children {
                    self.draw(child, transform);
                }
            }
            Content::Text(text) => {
                // The room it really has, before rounding to whole pixels.
                let width = self.tree.unrounded_layout(placed.id).size.width;
                let block = self.tree.get_node_context_mut(placed.id);
                let block = block.expect("text has its lines with it");
                self.typesetter.finish(text, block, width);
                let runs = glyph_runs(block);
                self.draw_text(text, &runs, size, transform);
            }
            Content::Picture { file, fit } => self.draw_picture(file, *fit, size, transform),
            Content::Drawing(drawing) => self.draw_lines(drawing, size, transform),
            Content::Grain(seed) => self.draw_grain(*seed, size),
        }
        self.context.set_transform(transform);
        if look.clip {
            self.context.pop_clip();
        }
        if let Some(mask) = &look.mask {
            let keep = BlendMode::new(Mix::Normal, Compose::DestIn);
            self.context.push_blend_layer(keep);
            self.fill_with(mask, size);
            self.context.fill_rect(&size_rect(size));
            self.context.reset_paint_transform();
            self.context.pop_layer();
        }
        for _ in 0..layers {
            self.context.pop_layer();
        }
    }

    /// Starts everything that works on a node as a whole. Returns how many
    /// layers that took.
    fn open_layers(&mut self, look: &Look) -> usize {
        let mut layers = 0;
        if look.opacity < 1.0 || look.mix != Mix::Normal || look.mask.is_some() {
            let mix = BlendMode::new(look.mix, Compose::SrcOver);
            let opacity = Some(look.opacity as f32);
            self.context
                .push_layer(None, Some(mix), opacity, None, None);
            layers += 1;
        }
        for shadow in look.outline_shadows.iter().rev() {
            self.push_filter(FilterPrimitive::DropShadow {
                dx: shadow.x,
                dy: shadow.y,
                // Unlike for other shadows, CSS takes this as it is.
                std_deviation: shadow.blur,
                color: shadow.color.paint(),
                edge_mode: EdgeMode::None,
            });
            layers += 1;
        }
        if look.blur > 0.0 {
            self.push_filter(FilterPrimitive::GaussianBlur {
                std_deviation_x: look.blur,
                std_deviation_y: look.blur,
                edge_mode: EdgeMode::None,
            });
            layers += 1;
        }
        layers
    }

    fn push_filter(&mut self, filter: FilterPrimitive) {
        self.context
            .push_filter_layer(Filter::from_primitive(filter));
    }

    /// Sets what to fill with. The place it gets stays until it is reset.
    fn fill_with(&mut self, fill: &Fill, size: (f64, f64)) {
        let (paint, place) = fill.paint(size);
        self.context.set_paint(paint);
        self.context.set_paint_transform(place);
    }

    fn draw_box(&mut self, look: &Look, size: (f64, f64)) {
        if size.0 <= 0.0 || size.1 <= 0.0 {
            return;
        }
        for shadow in look.shadows.iter().rev() {
            self.draw_box_shadow(look, size, shadow);
        }
        for fill in look.fills.iter().filter(|fill| !fill.is_clear()) {
            self.fill_with(fill, size);
            self.context.fill_path(&outline(look, size, 0.0));
            self.context.reset_paint_transform();
        }
        if let Some((width, color)) = look.border.filter(|(_, color)| !color.is_clear()) {
            let mut ring = outline(look, size, 0.0);
            ring.extend(outline(look, size, f64::from(width)));
            self.context.set_paint(color.paint());
            self.fill_between(&ring);
        }
    }

    /// Boxes can be see-through, so their shadow stops at their edge.
    fn draw_box_shadow(&mut self, look: &Look, size: (f64, f64), shadow: &Shadow) {
        let grow = f64::from(shadow.grow);
        let offset = Affine::translate((f64::from(shadow.x), f64::from(shadow.y)));
        self.context.set_paint(shadow.color.paint());
        if shadow.blur <= 0.0 {
            let mut ring = offset * outline(look, size, -grow);
            ring.extend(outline(look, size, 0.0));
            self.fill_between(&ring);
            return;
        }
        let rect = Rect::new(-grow, -grow, size.0 + grow, size.1 + grow);
        let rect = rect + offset.translation();
        let deviation = shadow.deviation();
        let reach = rect.inflate(f64::from(deviation) * 2.5, f64::from(deviation) * 2.5);
        let mut ring = reach.union(size_rect(size)).to_path(TOLERANCE);
        ring.extend(outline(look, size, 0.0));
        let radius = corners(look, size, -grow).as_single_radius();
        let radius = radius.unwrap_or_else(|| f64::from(look.radius[0])) as f32;
        self.context.set_fill_rule(Rule::EvenOdd);
        self.context
            .fill_blurred_rounded_rect_in(&ring, &rect, radius, deviation, false);
        self.context.set_fill_rule(Rule::NonZero);
    }

    fn fill_between(&mut self, outlines: &BezPath) {
        self.context.set_fill_rule(Rule::EvenOdd);
        self.context.fill_path(outlines);
        self.context.set_fill_rule(Rule::NonZero);
    }

    fn draw_text(&mut self, text: &Text, runs: &[Run], size: (f64, f64), transform: Affine) {
        for shadow in text.shadows.iter().rev() {
            let (x, y) = (f64::from(shadow.x), f64::from(shadow.y));
            if shadow.blur <= 0.0 {
                self.context
                    .set_transform(transform * Affine::translate((x, y)));
                self.draw_letters(runs, shadow.color);
                self.context.set_transform(transform);
                continue;
            }
            self.push_filter(FilterPrimitive::DropShadowOnly {
                dx: shadow.x,
                dy: shadow.y,
                std_deviation: shadow.deviation(),
                color: shadow.color.paint(),
                edge_mode: EdgeMode::None,
            });
            self.draw_letters(runs, Color::BLACK);
            self.context.pop_layer();
        }
        if let Some((width, color)) = text.outline {
            // Half of it is behind the letters.
            let stroke = Stroke::new(f64::from(width) * 2.0).with_join(Join::Round);
            self.context.set_stroke(stroke);
            self.draw_glyphs(runs, true, |pass, _| {
                pass.context.set_paint(color.paint());
            });
        }
        self.draw_glyphs(runs, false, |pass, span| {
            pass.fill_with(&text.spans[span].fill, size);
        });
        if text.struck {
            for run in runs {
                self.fill_with(&text.spans[run.span].fill, size);
                self.context.fill_rect(&run.strike);
            }
        }
        self.context.reset_paint_transform();
    }

    fn draw_letters(&mut self, runs: &[Run], color: Color) {
        self.draw_glyphs(runs, false, |pass, _| {
            pass.context.set_paint(color.paint());
        });
    }

    /// `paint` sets what to draw a span with.
    fn draw_glyphs(&mut self, runs: &[Run], outlines: bool, paint: impl Fn(&mut Self, usize)) {
        for run in runs {
            paint(self, run.span);
            let mut glyphs = self
                .context
                .glyph_run(self.resources, &run.font)
                .font_size(run.size)
                .normalized_coords(&run.variation)
                .hint(false);
            if run.bolder {
                // The same amount browsers add to fonts without a bold.
                let sides = f64::from(run.size) / 48.0;
                glyphs = glyphs.font_embolden(FontEmbolden::new(Diagonal2::new(sides, sides)));
            }
            if let Some(slant) = run.slant {
                let slant = Affine::skew(f64::from(-slant.to_radians()).tan(), 0.0);
                glyphs = glyphs.glyph_transform(slant);
            }
            // Letters a font cannot draw are left out.
            let letters = run.glyphs.iter().copied();
            let _ = if outlines {
                glyphs.stroke_glyphs(letters)
            } else {
                glyphs.fill_glyphs(letters)
            };
        }
    }

    fn draw_picture(&mut self, file: &str, fit: Fit, size: (f64, f64), transform: Affine) {
        let Some(picture) = self.pictures.and_then(|p| p.get(file)) else {
            return;
        };
        if size.0 <= 0.0 || size.1 <= 0.0 {
            return;
        }
        let full = picture.size();
        let (across, down) = (size.0 / full.0, size.1 / full.1);
        let (across, down) = match fit {
            Fit::Contain => (across.min(down), across.min(down)),
            Fit::Cover => (across.max(down), across.max(down)),
            Fit::Fill => (across, down),
        };
        let start = (
            (size.0 - full.0 * across) / 2.0,
            (size.1 - full.1 * down) / 2.0,
        );
        let shown = Rect::from_origin_size(start, (full.0 * across, full.1 * down));
        let [a, b, c, d, ..] = transform.as_coeffs();
        let enlarged = (across * a.hypot(b)).max(down * c.hypot(d));
        let pixels = picture.at_scale(enlarged);
        // From the pixels of the copy to the box.
        let pixel = (
            shown.width() / f64::from(pixels.width()),
            shown.height() / f64::from(pixels.height()),
        );
        self.context.set_paint(Image {
            image: ImageSource::Pixmap(Arc::clone(pixels)),
            sampler: ImageSampler {
                quality: ImageQuality::Medium,
                ..Default::default()
            },
        });
        self.context.set_paint_transform(
            Affine::translate(start) * Affine::scale_non_uniform(pixel.0, pixel.1),
        );
        self.context.fill_rect(&shown.intersect(size_rect(size)));
        self.context.reset_paint_transform();
    }

    fn draw_lines(&mut self, drawing: &Drawing, size: (f64, f64), transform: Affine) {
        let (across, down) = (size.0 / drawing.page.0, size.1 / drawing.page.1);
        let (across, down) = if drawing.stretch {
            (across, down)
        } else {
            (across.min(down), across.min(down))
        };
        let start = (
            (size.0 - drawing.page.0 * across) / 2.0,
            (size.1 - drawing.page.1 * down) / 2.0,
        );
        self.context.set_transform(
            transform * Affine::translate(start) * Affine::scale_non_uniform(across, down),
        );
        let page = *self.context.transform();
        for line in &drawing.lines {
            if line.opacity <= 0.0 {
                continue;
            }
            self.context.set_transform(page * line.place);
            let faded = line.opacity < 1.0;
            if faded {
                self.context.push_opacity_layer(line.opacity as f32);
            }
            self.draw_line(line);
            if faded {
                self.context.pop_layer();
            }
        }
    }

    fn draw_line(&mut self, line: &Line) {
        // Gradients run over the shape itself.
        let reach = line.path.bounding_box();
        let paint = |pass: &mut Self, fill: &Fill| {
            let (paint, place) = fill.paint((reach.width(), reach.height()));
            pass.context.set_paint(paint);
            let start = Affine::translate(reach.origin().to_vec2());
            pass.context.set_paint_transform(start * place);
        };
        if !line.fill.is_clear() {
            paint(self, &line.fill);
            self.context.fill_path(&line.path);
        }
        let is_hidden = line.shown.is_some_and(|s| s <= 0.0);
        if !line.color.is_clear() && line.width > 0.0 && !is_hidden {
            let mut stroke = Stroke::new(line.width)
                .with_caps(line.cap)
                .with_join(line.join);
            if let Some(shown) = line.shown {
                // One dash, then a gap longer than any line.
                stroke = stroke.with_dashes(0.0, [shown, 1e6]);
            } else if let Some((dashes, start)) = line.dashes {
                stroke = stroke.with_dashes(start, dashes);
            }
            self.context.set_stroke(stroke);
            paint(self, &line.color);
            self.context.stroke_path(&line.path);
        }
        self.context.reset_paint_transform();
    }

    fn draw_grain(&mut self, seed: u32, size: (f64, f64)) {
        let mut state = u64::from(seed).wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1;
        let specks = (0..usize::from(GRAIN).pow(2)).flat_map(|_| {
            // Xorshift: quick, and random enough to look at.
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let gray = (state >> 32) as u8;
            [gray, gray, gray, 255]
        });
        let opaque = PixelMetadata {
            alpha_type: ImageAlphaType::AlphaPremultiplied,
            may_have_transparency: false,
        };
        let specks = Pixmap::from_parts(specks.collect(), GRAIN, GRAIN, opaque);
        self.context.set_paint(Image {
            image: ImageSource::Pixmap(Arc::new(specks)),
            sampler: ImageSampler {
                x_extend: Extend::Repeat,
                y_extend: Extend::Repeat,
                ..Default::default()
            },
        });
        self.context.fill_rect(&size_rect(size));
    }
}

/// Letters that share a font, ready to draw.
struct Run {
    span: usize,
    font: parley::FontData,
    size: f32,
    variation: Vec<i16>,
    bolder: bool,
    slant: Option<f32>,
    glyphs: Vec<Glyph>,
    /// Where a line through it goes.
    strike: Rect,
}

fn glyph_runs(block: &Block) -> Vec<Run> {
    let items = block.layout.lines().flat_map(|line| line.items());
    let runs = items.filter_map(|item| match item {
        PositionedLayoutItem::GlyphRun(run) => Some(run),
        PositionedLayoutItem::InlineBox(_) => None,
    });
    runs.map(|glyphs| {
        let run = glyphs.run();
        // As thick and as high as browsers draw it.
        let thick = (run.font_size() / 10.0).floor().max(1.0);
        let height = (run.font_metrics().ascent * 0.45).round();
        let top = glyphs.baseline() + block.lowered - height;
        let (start, end) = (glyphs.offset(), glyphs.offset() + glyphs.advance());
        Run {
            strike: Rect::new(start.into(), top.into(), end.into(), (top + thick).into()),
            span: glyphs.style().brush,
            font: run.font().clone(),
            size: run.font_size(),
            variation: run
                .normalized_coords()
                .iter()
                .map(|c| c.to_bits())
                .collect(),
            bolder: run.synthesis().embolden(),
            slant: run.synthesis().skew(),
            glyphs: glyphs
                .positioned_glyphs()
                .map(|g| Glyph {
                    id: g.id,
                    x: g.x,
                    y: g.y + block.lowered,
                })
                .collect(),
        }
    })
    .collect()
}

fn size_rect(size: (f64, f64)) -> Rect {
    Rect::new(0.0, 0.0, size.0, size.1)
}

/// The edge of a box, moved `inwards` by some pixels.
fn outline(look: &Look, size: (f64, f64), inwards: f64) -> BezPath {
    let rect = size_rect(size).inset(-inwards);
    if rect.width() <= 0.0 || rect.height() <= 0.0 {
        return BezPath::new();
    }
    if look.oval {
        return Ellipse::from_rect(rect).to_path(TOLERANCE);
    }
    let corners = corners(look, size, inwards);
    if corners.as_single_radius() == Some(0.0) {
        return rect.to_path(TOLERANCE);
    }
    RoundedRect::from_rect(rect, corners).to_path(TOLERANCE)
}

fn corners(look: &Look, size: (f64, f64), inwards: f64) -> RoundedRectRadii {
    let most = size.0.min(size.1) / 2.0;
    let corner = |radius: f32| {
        if look.oval {
            return (most - inwards).max(0.0);
        }
        let radius = f64::from(radius).clamp(0.0, most.max(0.0));
        if radius > 0.0 {
            (radius - inwards).max(0.0)
        } else {
            0.0
        }
    };
    let [a, b, c, d] = look.radius.map(corner);
    RoundedRectRadii::new(a, b, c, d)
}
