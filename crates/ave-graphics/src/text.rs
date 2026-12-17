//! Fonts, and breaking text into lines.

use std::collections::HashMap;
use std::sync::OnceLock;

use parley::fontique::{Collection, CollectionOptions, GenericFamily, SourceCache};
use parley::{
    Alignment, FontContext, FontFamily, FontFamilyName, FontFeatures, FontStyle, FontWeight,
    LayoutContext, LineHeight, OverflowWrap, StyleProperty, TextWrapMode,
};

use crate::node::{Align, Text, Wrap};

/// Which of the text's spans something belongs to.
pub(crate) type SpanIndex = usize;
pub(crate) type Layout = parley::Layout<SpanIndex>;

static FONTS: OnceLock<FontContext> = OnceLock::new();

fn fonts() -> FontContext {
    // Copies share what has been loaded.
    let load = || {
        let mut collection = Collection::new(CollectionOptions {
            shared: true,
            ..Default::default()
        });
        // As browsers choose them on a Mac. Other systems have their own.
        for (generic, names) in [
            (GenericFamily::Monospace, ["Menlo", "Courier"]),
            (GenericFamily::UiMonospace, ["SF Mono", "Menlo"]),
            (GenericFamily::UiSansSerif, ["System Font", ".SF NS"]),
        ] {
            let found = names.map(|name| collection.family_id(name));
            let mut found = found.into_iter().flatten().peekable();
            if found.peek().is_some() {
                collection.set_generic_families(generic, found);
            }
        }
        FontContext {
            collection,
            source_cache: SourceCache::new_shared(),
        }
    };
    FONTS.get_or_init(load).clone()
}

/// Finds the fonts on this computer, which takes a moment the first time.
/// Doing it early on another thread saves waiting for it later.
pub fn warm_up() {
    fonts();
}

/// The names of all fonts on this computer, sorted.
pub fn font_names() -> Vec<String> {
    let mut fonts = fonts();
    let mut names: Vec<_> = fonts
        .collection
        .family_names()
        // Those with a dot are parts of the system, not meant to be picked.
        .filter(|name| !name.starts_with('.'))
        .map(str::to_owned)
        .collect();
    names.sort_by_key(|name| name.to_lowercase());
    names.dedup();
    names
}

/// Breaks text into lines, and remembers what that takes.
pub(crate) struct Typesetter {
    fonts: FontContext,
    context: LayoutContext<SpanIndex>,
    /// Which lists of font names start with a cramped one.
    cramped: HashMap<String, bool>,
}

/// These fonts leave less room above their letters than others do. Browsers on
/// a Mac make up for that, so text looks too high without it.
const CRAMPED: [&str; 3] = ["Helvetica", "Times", "Courier"];

/// Text that is ready to be broken into lines of any width.
pub(crate) struct Block {
    pub layout: Layout,
    /// The width of the longest line, and of the longest word.
    pub widest: f32,
    pub narrowest: f32,
    /// How far to move the letters down.
    pub lowered: f32,
    wrap: Wrap,
}

impl Typesetter {
    pub fn new() -> Self {
        Self {
            fonts: fonts(),
            context: LayoutContext::new(),
            cramped: HashMap::new(),
        }
    }

    /// Whether the first font of a list that is installed is a cramped one.
    fn is_cramped(&mut self, names: &str) -> bool {
        if let Some(known) = self.cramped.get(names) {
            return *known;
        }
        let collection = &mut self.fonts.collection;
        let first = FontFamilyName::parse_css_list(names).find_map(|name| match name.ok()? {
            FontFamilyName::Named(name) => collection.family_id(&name),
            FontFamilyName::Generic(generic) => collection.generic_families(generic).next(),
        });
        let name = first.and_then(|id| collection.family_name(id));
        let cramped = name.is_some_and(|name| CRAMPED.contains(&name));
        self.cramped.insert(names.to_owned(), cramped);
        cramped
    }

    pub fn block(&mut self, text: &Text) -> Block {
        let whole: String = text.spans.iter().map(|s| s.text.as_str()).collect();
        self.block_of(text, &whole)
    }

    /// Lines are placed the way browsers do it, so that graphics look the same
    /// as in the original app.
    fn block_of(&mut self, text: &Text, whole: &str) -> Block {
        let cramped = self.is_cramped(&text.font);
        let mut block = self.build(text, whole, text.line_height);
        let Some(metrics) = block.layout.root_span_metrics() else {
            return block;
        };
        let (above, below) = (metrics.ascent.round(), metrics.descent.round());
        let extra = if cramped {
            ((above + below) * 0.15).round()
        } else {
            0.0
        };
        let letters = above + below + extra;
        let line = match text.line_height {
            Some(times) => times * text.size,
            None if cramped => {
                block = self.build(text, whole, Some(letters / text.size));
                letters
            }
            None => return block,
        };
        let wanted = ((line - letters) / 2.0).floor() + above + extra;
        block.break_at(f32::MAX);
        if let Some(first) = block.layout.lines().next() {
            block.lowered = wanted - first.metrics().baseline;
        }
        block
    }

    fn build(&mut self, text: &Text, whole: &str, line_height: Option<f32>) -> Block {
        let mut builder = self
            .context
            .ranged_builder(&mut self.fonts, whole, 1.0, true);
        let line_height = match line_height {
            Some(times) => LineHeight::FontSizeRelative(times),
            None => LineHeight::NORMAL,
        };
        let font = FontFamily::Source(text.font.as_str().into());
        for property in [
            StyleProperty::FontFamily(font),
            StyleProperty::FontSize(text.size),
            StyleProperty::FontWeight(FontWeight::new(text.weight)),
            StyleProperty::LineHeight(line_height),
            StyleProperty::LetterSpacing(text.letter_spacing),
            StyleProperty::OverflowWrap(OverflowWrap::BreakWord),
        ] {
            builder.push_default(property);
        }
        if text.italic {
            builder.push_default(StyleProperty::FontStyle(FontStyle::Italic));
        }
        if text.even_digits {
            let digits = FontFeatures::Source("\"tnum\" 1".into());
            builder.push_default(StyleProperty::FontFeatures(digits));
        }
        if text.wrap != Wrap::Words {
            builder.push_default(StyleProperty::TextWrapMode(TextWrapMode::NoWrap));
        }
        let mut start = 0;
        for (index, span) in text.spans.iter().enumerate() {
            let end = (start + span.text.len()).min(whole.len());
            if start < end {
                builder.push(StyleProperty::Brush(index), start..end);
                if let Some(size) = span.size {
                    builder.push(StyleProperty::FontSize(size), start..end);
                }
                if let Some(weight) = span.weight {
                    let weight = StyleProperty::FontWeight(FontWeight::new(weight));
                    builder.push(weight, start..end);
                }
                if let Some(italic) = span.italic {
                    let style = if italic {
                        FontStyle::Italic
                    } else {
                        FontStyle::Normal
                    };
                    builder.push(StyleProperty::FontStyle(style), start..end);
                }
            }
            start = end;
        }
        let mut layout = builder.build(whole);
        let align = match text.align {
            Align::Left => Alignment::Left,
            Align::Center => Alignment::Center,
            Align::Right => Alignment::Right,
        };
        layout.set_alignment(align, Default::default());
        let widths = layout.calculate_content_widths();
        Block {
            layout,
            widest: widths.max,
            narrowest: widths.min,
            lowered: 0.0,
            wrap: text.wrap,
        }
    }

    /// Breaks the lines for good, cutting off what does not fit if asked to.
    pub fn finish(&mut self, text: &Text, block: &mut Block, width: f32) {
        if block.wrap == Wrap::Cut && block.widest > width + 0.5 {
            let whole: String = text.spans.iter().map(|s| s.text.as_str()).collect();
            let ends: Vec<_> = whole.char_indices().map(|(i, _)| i).collect();
            // The most characters that fit together with the dots.
            let fits = ends.partition_point(|end| {
                let cut = format!("{}…", whole[..*end].trim_end());
                self.block_of(text, &cut).widest <= width
            });
            let end = ends[fits.saturating_sub(1)];
            *block = self.block_of(text, &format!("{}…", whole[..end].trim_end()));
        }
        block.break_at(width);
    }
}

impl Block {
    /// Breaks the lines at this width, and returns the height they take.
    pub fn break_at(&mut self, width: f32) -> f32 {
        // A hair more, or rounding may break a line that just fits.
        self.layout.break_all_lines(Some(width + 0.01));
        self.layout.height()
    }
}
