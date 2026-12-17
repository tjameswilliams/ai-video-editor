//! Finds out how a site looks: its colors, fonts, buttons and logos, as far as
//! its pages and style sheets tell without drawing them.

mod css;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use ave_ai::Cancel;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use dom_smoothie::dom_query::{Document, Matcher, NodeId, NodeRef};
use reqwest::{Response, Url};
use serde_json::Value;
use tokio::task::JoinSet;

use crate::web::{
    LARGEST_PAGE, ask, contents, download, failed, kind_of, tidy, until, web_address,
};
use css::{Rule, color, colors, declarations, resolved};

const MOST_SHEETS: usize = 80;
const LARGEST_SHEET: u64 = 4 << 20;
const MOST_IMPORTS: usize = 8;
/// Of a page. The largest have fewer, and looking at more would take long.
const MOST_PARTS: usize = 20_000;
const MOST_SELECTORS: usize = 12_000;
/// Fewer parts than this with text are a page that scripts fill later.
const FEWEST_PARTS: usize = 12;
const LARGEST_DRAWING: usize = 500_000;
const MOST_TEXT: usize = 5_000;
const MOST_LINKS: usize = 40;
const MOST_NAMED: usize = 24;
const MOST_NAMES: usize = 3;

/// Parts of names that tell that a color matters.
const TELLING: [&str; 8] = [
    "brand",
    "primary",
    "secondary",
    "accent",
    "main",
    "theme",
    "highlight",
    "tertiary",
];

/// How a page of a site looks.
#[derive(Debug, Clone, Default)]
pub struct Brand {
    pub address: String,
    /// What the site calls itself.
    pub name: String,
    pub title: String,
    pub about: String,
    /// Colors that the site has names for, and those names.
    pub named: Vec<(String, Vec<String>)>,
    /// Colors behind things, the most used first, and what they are behind.
    pub backgrounds: Vec<(String, String)>,
    /// Colors of text, and how many letters have them.
    pub texts: Vec<(String, usize)>,
    /// Colors of lines around things, and how many have them.
    pub lines: Vec<(String, usize)>,
    pub gradients: Vec<String>,
    /// Fonts, and how many letters are written in them.
    pub fonts: Vec<(String, usize)>,
    /// What else there is to know, such as how headings and buttons look.
    pub facts: Vec<String>,
    /// Logos and pictures, the best first.
    pub marks: Vec<Mark>,
    pub text: String,
    pub links: Vec<(String, String)>,
    /// What could not be found out.
    pub gaps: Vec<String>,
}

/// A logo or another picture that stands for a site.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mark {
    pub what: String,
    from: Origin,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Origin {
    Address(String),
    File(Vec<u8>),
}

impl Mark {
    /// Stays the same as long as the site does.
    pub fn id(&self) -> String {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut hash = DefaultHasher::new();
        match &self.from {
            Origin::Address(address) => address.hash(&mut hash),
            Origin::File(file) => file.hash(&mut hash),
        }
        format!("{:06x}", hash.finish() & 0xff_ffff)
    }

    /// Where it is, if it has an address of its own.
    pub fn address(&self) -> Option<&str> {
        match &self.from {
            Origin::Address(address) => Some(address),
            Origin::File(_) => None,
        }
    }

    /// Puts it in a file.
    pub fn save(&self, to: &Path, most: u64, cancel: &Cancel) -> Result<(), String> {
        match &self.from {
            Origin::Address(address) => download(address, to, most, cancel).map(|_| ()),
            Origin::File(file) => std::fs::write(to, file).map_err(|e| e.to_string()),
        }
    }
}

/// Reads how a page looks. People may leave out the `https://`.
pub fn read_brand(address: &str, cancel: &Cancel) -> Result<Brand, String> {
    let address = address.trim();
    let address = match address.contains("://") {
        true => address.to_string(),
        false => format!("https://{address}"),
    };
    let (address, html, sheets, missing) = until(cancel, async {
        web_address(&address)?;
        let answer = ask(&address, "text/html,application/xhtml+xml").await?;
        let kind = kind_of(&answer);
        if !kind.is_empty() && !kind.contains("html") {
            return Err(format!("This is a file of the kind {kind}, not a page"));
        }
        let address = answer.url().clone();
        let html = whole(answer, LARGEST_PAGE).await?;
        let (sheets, missing) = all_sheets(&address, &html).await;
        Ok((address, html, sheets, missing))
    })?;
    Ok(brand(&address, &html, &sheets, missing))
}

/// Reads an answer that may not be larger than `most` bytes.
async fn whole(mut answer: Response, most: u64) -> Result<String, String> {
    let mut bytes = vec![];
    while let Some(part) = answer.chunk().await.map_err(|e| failed(&e))? {
        bytes.extend_from_slice(&part);
        if bytes.len() as u64 > most {
            return Err("This page is too large".into());
        }
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// The style sheets of a page in their order, also those in the page itself,
/// and how many could not be read.
async fn all_sheets(address: &Url, html: &str) -> (Vec<String>, usize) {
    enum Sheet {
        Here(String),
        There(String),
    }
    let sheets: Vec<Sheet> = {
        let page = Document::from(html);
        let parts = page.select("style, link[rel~='stylesheet'][href], link[as='style'][href]");
        let parts = parts.iter().filter_map(|part| {
            if part.is("style") {
                return Some(Sheet::Here(part.text().to_string()));
            }
            let media = part.attr("media").unwrap_or_default();
            let there = address.join(&part.attr("href")?).ok()?;
            let is_fonts = there.host_str() == Some("fonts.googleapis.com");
            (&*media != "print" && !is_fonts).then(|| Sheet::There(there.to_string()))
        });
        parts.take(MOST_SHEETS).collect()
    };
    let mut asked = JoinSet::new();
    for (i, sheet) in sheets.iter().enumerate() {
        if let Sheet::There(there) = sheet {
            let there = there.clone();
            asked.spawn(async move { (i, with_imports(&there).await) });
        }
    }
    let mut found = HashMap::new();
    while let Some(done) = asked.join_next().await {
        if let Ok((i, Some(css))) = done {
            found.insert(i, css);
        }
    }
    let mut missing = 0;
    let mut all = vec![];
    for (i, sheet) in sheets.into_iter().enumerate() {
        match (sheet, found.remove(&i)) {
            (Sheet::Here(css), _) | (Sheet::There(_), Some(css)) => all.push(css),
            _ => missing += 1,
        }
    }
    (all, missing)
}

async fn sheet(address: &str) -> Option<String> {
    let answer = ask(address, "text/css,*/*;q=0.1").await.ok()?;
    whole(answer, LARGEST_SHEET).await.ok()
}

/// A sheet, after those that it asks for.
async fn with_imports(address: &str) -> Option<String> {
    let css = sheet(address).await?;
    let base = Url::parse(address).ok()?;
    let mut all = String::new();
    for import in css::imports(&css).into_iter().take(MOST_IMPORTS) {
        if let Ok(there) = base.join(&import)
            && let Some(css) = sheet(there.as_str()).await
        {
            all += &css;
            all.push('\n');
        }
    }
    all += &css;
    Some(all)
}

/// How much a rule counts for a part of the page, by its layer and its
/// selector, and its place in the list.
type Match = (usize, u32, usize);

/// A page, and which rules are for which of its parts.
struct Styled<'a> {
    page: &'a Document,
    rules: Vec<Rule>,
    of: HashMap<NodeId, Vec<Match>>,
    /// Variables that are set for the whole page.
    variables: HashMap<String, String>,
}

/// What a part looks like, with what it has from those around it.
#[derive(Clone, Default)]
struct Look {
    color: Option<String>,
    font: Option<String>,
    is_hidden: bool,
}

impl<'a> Styled<'a> {
    fn new(page: &'a Document, sheets: &[String]) -> Self {
        let mut rules: Vec<Rule> = sheets.iter().flat_map(|css| css::read(css)).collect();
        let mut layers: Vec<String> = vec![];
        for layer in sheets.iter().flat_map(|css| css::layers(css)) {
            if !layers.contains(&layer) {
                layers.push(layer);
            }
        }
        let mut of: HashMap<NodeId, Vec<Match>> = HashMap::new();
        let mut left = MOST_SELECTORS;
        for (i, rule) in rules.iter().enumerate() {
            let layer = rule.layer.as_ref();
            let layer = layer.and_then(|own| layers.iter().position(|l| l == own));
            let layer = layer.unwrap_or(layers.len());
            for selector in single(&rule.selector) {
                if left == 0 {
                    break;
                }
                let Some((selector, weight)) = plain(selector) else {
                    continue;
                };
                let Ok(matcher) = Matcher::new(&selector) else {
                    continue;
                };
                left -= 1;
                for node in page.select_matcher(&matcher).nodes() {
                    of.entry(node.id).or_default().push((layer, weight, i));
                }
            }
        }
        for part in page.select("[style]").nodes() {
            let own = declarations(&part.attr("style").unwrap_or_default());
            let last = (layers.len() + 1, 0, rules.len());
            of.entry(part.id).or_default().push(last);
            rules.push(Rule {
                selector: String::new(),
                declarations: own,
                layer: None,
            });
        }
        for found in of.values_mut() {
            found.sort_unstable();
        }
        let mut styled = Self {
            page,
            rules,
            of,
            variables: HashMap::new(),
        };
        styled.variables = styled.for_the_page();
        styled
    }

    fn for_the_page(&self) -> HashMap<String, String> {
        let mut all = HashMap::new();
        for part in self.page.select("html, body").nodes() {
            for (name, value) in self.declared(part.id) {
                if name.starts_with("--") {
                    all.insert(name.clone(), value.clone());
                }
            }
        }
        all
    }

    /// What is declared for a part, the last one counts.
    fn declared(&self, id: NodeId) -> impl Iterator<Item = &(String, String)> {
        let found = self.of.get(&id).into_iter().flatten();
        found.flat_map(|(.., rule)| &self.rules[*rule].declarations)
    }

    /// The value of the last of these properties that is declared for a part.
    fn value(&self, id: NodeId, names: &[&str]) -> Option<String> {
        let own = |wanted: &str| {
            let mut found = self.declared(id).filter(|(name, _)| name == wanted);
            found.by_ref().last().map(|(_, value)| value.as_str())
        };
        let is_wanted = |(name, _): &&(String, String)| names.contains(&name.as_str());
        let all = self.declared(id).filter(is_wanted).map(|(_, value)| value);
        let (urgent, usual): (Vec<_>, Vec<_>) = all.partition(|v| v.contains("!important"));
        // What is written last may be for newer browsers, or not to be read.
        let last = urgent.iter().rev().chain(usual.iter().rev());
        let mut values = last.filter_map(|value| {
            let value = value.split("!important").next().unwrap_or_default();
            let variable =
                |name: &str| own(name).or_else(|| self.variables.get(name).map(String::as_str));
            resolved(value.trim(), variable).filter(|v| !v.is_empty())
        });
        values.next()
    }

    fn background(&self, id: NodeId) -> Option<String> {
        self.value(id, &["background", "background-color"])
    }
}

/// The selectors of a list.
fn single(list: &str) -> Vec<&str> {
    let (mut inside, mut start) = (0, 0);
    let mut all = vec![];
    for (at, sign) in list.bytes().enumerate() {
        match sign {
            b'(' | b'[' => inside += 1,
            b')' | b']' => inside -= 1,
            b',' if inside == 0 => {
                all.push(&list[start..at]);
                start = at + 1;
            }
            _ => {}
        }
    }
    all.push(&list[start..]);
    all.into_iter().map(str::trim).collect()
}

/// A selector without what depends on people or is not part of a page, and how
/// much it counts. Nothing if it is only for such a moment.
fn plain(selector: &str) -> Option<(String, u32)> {
    const MOMENTS: [&str; 16] = [
        ":hover",
        ":focus",
        ":active",
        ":visited",
        ":disabled",
        ":checked",
        ":target",
        ":invalid",
        ":placeholder",
        ":autofill",
        ":-",
        "::",
        ":before",
        ":after",
        ":host",
        ":open",
    ];
    let selector = selector.trim();
    if selector.is_empty() || selector.starts_with('@') {
        return None;
    }
    if MOMENTS.iter().any(|moment| selector.contains(moment)) {
        return None;
    }
    let count = |signs: &[char]| selector.matches(signs).count() as u32;
    let is_name = |c: char| c.is_ascii_alphabetic() || c == '*';
    let words = selector.split([' ', '>', '+', '~']);
    let tags = words
        .filter(|w| w.starts_with(is_name) && *w != "*")
        .count() as u32;
    let weight = count(&['#']) * 100 + count(&['.', '[', ':']) * 10 + tags;
    Some((selector.to_string(), weight))
}

fn brand(address: &Url, html: &str, sheets: &[String], missing: usize) -> Brand {
    let page = Document::from(html);
    let styled = Styled::new(&page, sheets);
    let meta = |names: &[&str]| {
        let found = names.iter().find_map(|name| {
            let both = format!("meta[property='{name}'], meta[name='{name}']");
            let content = page.select_single(&both).attr("content")?;
            Some(tidy(&content)).filter(|c| !c.is_empty())
        });
        found.unwrap_or_default()
    };
    let title = tidy(&page.select_single("title").text());
    let name = match meta(&["og:site_name", "application-name"]) {
        name if name.is_empty() => title.clone(),
        name => name,
    };
    let mut found = Brand {
        address: address.to_string(),
        name,
        title,
        about: meta(&["description", "og:description"]),
        ..Brand::default()
    };
    let looks = found.measure(&styled);
    found.name_colors(&styled);
    if let Some(theme) = color(&meta(&["theme-color"])) {
        found
            .facts
            .push(format!("Browsers show the site with the color {theme}"));
    }
    found.add_fonts(&page, &styled);
    found.add_shapes(&styled, &looks);
    found.marks = marks(address, &styled, &looks, &found.name, &meta);
    if missing > 0 {
        found
            .gaps
            .push(format!("{missing} of its style sheets could not be read"));
    }

    let text = Document::from(html);
    let around = "script, style, noscript, iframe, svg, template, [hidden]";
    text.select(around).remove();
    let words = contents(&text, None, address.to_string());
    found.text = words.text.chars().take(MOST_TEXT).collect();
    let host = address.host_str();
    let is_own = |(_, to): &(String, String)| {
        Url::parse(to).is_ok_and(|to| to.host_str() == host && to.path() != address.path())
    };
    let links = words.links.into_iter().filter(is_own);
    let links = links.map(|(words, to)| (words.chars().take(60).collect(), to));
    found.links = links.take(MOST_LINKS).collect();
    if found.text.split_whitespace().count() < FEWEST_PARTS {
        found.gaps.push(
            "Scripts make most of this page in the browser, so little of it can be seen here"
                .into(),
        );
    }
    found
}

/// Names of things on a page in the order of how often they are there.
fn most_first(counts: HashMap<String, usize>) -> Vec<(String, usize)> {
    let mut all: Vec<_> = counts.into_iter().collect();
    all.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    all
}

impl Brand {
    /// Goes through the page and counts what is seen.
    fn measure(&mut self, styled: &Styled) -> HashMap<NodeId, Look> {
        let mut looks: HashMap<NodeId, Look> = HashMap::new();
        let mut behind: HashMap<String, BTreeMap<String, usize>> = HashMap::new();
        let (mut texts, mut lines, mut fonts) = (HashMap::new(), HashMap::new(), HashMap::new());
        let root = styled.page.root();
        for node in root.descendants_it().take(MOST_PARTS) {
            let Some(tag) = node.node_name().filter(|_| node.is_element()) else {
                continue;
            };
            let around = node.parent().and_then(|p| looks.get(&p.id));
            let mut look = around.cloned().unwrap_or_default();
            let is_unseen = [
                "head", "script", "style", "noscript", "template", "iframe", "svg",
            ];
            let id = node.id;
            let is_gone = || styled.value(id, &["display"]).as_deref() == Some("none");
            look.is_hidden |=
                is_unseen.contains(&&*tag) || node.attr("hidden").is_some() || is_gone();
            if let Some(own) = styled.value(id, &["color"]).and_then(|v| color(&v)) {
                look.color = Some(own);
            }
            if let Some(own) = styled.value(id, &["font-family"]).and_then(|v| font(&v)) {
                look.font = Some(own);
            }
            looks.insert(id, look.clone());
            if look.is_hidden {
                continue;
            }
            if let Some(value) = styled.background(id) {
                let tag = if is_button(&node) { "button" } else { &*tag };
                for hex in colors(&value) {
                    *behind
                        .entry(hex)
                        .or_default()
                        .entry(tag.into())
                        .or_default() += 1;
                }
            }
            let gradient = styled.value(id, &["background", "background-image"]);
            if let Some(gradient) = gradient.filter(|g| g.contains("gradient("))
                && !colors(&gradient).is_empty()
                && gradient.len() < 300
                && self.gradients.len() < 5
                && !self.gradients.contains(&gradient)
            {
                self.gradients.push(gradient);
            }
            let line = styled.value(
                id,
                &["border", "border-color", "border-bottom", "border-top"],
            );
            let line = line.filter(|l| !l.starts_with("0 ") && !l.contains("none"));
            if let Some(hex) = line.and_then(|l| colors(&l).pop()) {
                *lines.entry(hex).or_default() += 1;
            }
            let letters = node.immediate_text();
            let letters = letters.chars().filter(|c| !c.is_whitespace()).count();
            if letters > 0 {
                // Browsers write in black if nobody says otherwise.
                let hex = look.color.unwrap_or("#000000".into());
                *texts.entry(hex).or_default() += letters;
                if let Some(font) = look.font {
                    *fonts.entry(font).or_default() += letters;
                }
            }
        }
        let mut behind: Vec<_> = behind.into_iter().collect();
        let uses = |tags: &BTreeMap<String, usize>| {
            let is_page = tags.contains_key("html") || tags.contains_key("body");
            tags.values().sum::<usize>() + if is_page { 1000 } else { 0 }
        };
        behind.sort_by(|a, b| uses(&b.1).cmp(&uses(&a.1)).then_with(|| a.0.cmp(&b.0)));
        self.backgrounds = behind
            .into_iter()
            .map(|(hex, tags)| {
                let mut tags: Vec<_> = tags.into_iter().collect();
                tags.sort_by_key(|(_, count)| std::cmp::Reverse(*count));
                let is_page = |tag: &str| tag == "html" || tag == "body";
                let page = tags.iter().any(|(tag, _)| is_page(tag));
                let parts = tags.iter().filter(|(tag, _)| !is_page(tag)).take(5);
                let parts = parts.map(|(tag, count)| format!("{count} {tag}"));
                let page = page.then(|| "the page".to_string());
                let all: Vec<String> = page.into_iter().chain(parts).collect();
                (hex, all.join(", "))
            })
            .take(14)
            .collect();
        self.texts = most_first(texts);
        self.texts.truncate(10);
        self.lines = most_first(lines);
        self.lines.truncate(6);
        self.fonts = most_first(fonts);
        self.fonts.truncate(6);
        looks
    }

    /// The colors that are seen on the page.
    fn seen(&self) -> HashSet<String> {
        let behind = self.backgrounds.iter().map(|(hex, _)| hex);
        let others = self.texts.iter().chain(&self.lines).map(|(hex, _)| hex);
        let seen: HashSet<String> = behind.chain(others).cloned().collect();
        let gradients = self.gradients.iter().flat_map(|g| colors(g));
        seen.into_iter().chain(gradients).collect()
    }

    fn name_colors(&mut self, styled: &Styled) {
        let seen = self.seen();
        let of = |name: &str| styled.variables.get(name).map(String::as_str);
        let named = styled.variables.iter().filter_map(|(name, value)| {
            let hex = color(&resolved(value, of)?)?;
            let small = name.to_lowercase();
            // Helpers of a framework, which stand for nothing.
            if small.starts_with("--tw-") || small.contains("shadow") {
                return None;
            }
            let is_telling = TELLING.iter().any(|word| small.contains(word));
            let is_seen = seen.contains(&hex);
            let rank = (!is_seen, !is_telling, name.len(), name.clone());
            (is_telling || is_seen).then_some((rank, hex))
        });
        let mut named: Vec<_> = named.collect();
        named.sort();
        // Large sites have a dozen names for the same color.
        for ((.., name), hex) in named {
            if let Some((_, names)) = self.named.iter_mut().find(|(known, _)| *known == hex) {
                if names.len() < MOST_NAMES {
                    names.push(name);
                }
            } else if self.named.len() < MOST_NAMED {
                self.named.push((hex, vec![name]));
            }
        }
    }

    fn add_fonts(&mut self, page: &Document, styled: &Styled) {
        let mut own: Vec<String> = vec![];
        let mut add = |name: String| {
            if !name.is_empty() && !own.contains(&name) && own.len() < 12 {
                own.push(name);
            }
        };
        for link in page.select("link[href*='fonts.googleapis.com']").iter() {
            let address = link.attr("href").unwrap_or_default();
            let address = Url::parse("https://x")
                .ok()
                .and_then(|b| b.join(&address).ok());
            for (key, value) in address.iter().flat_map(|a| a.query_pairs()) {
                if key == "family" {
                    let families = value.split('|');
                    families.for_each(|f| add(tidy(f.split(':').next().unwrap_or_default())));
                }
            }
        }
        let faces = styled.rules.iter().filter(|r| r.selector == "@font-face");
        for face in faces {
            let family = face.declarations.iter().find(|(n, _)| n == "font-family");
            add(family.and_then(|(_, f)| font(f)).unwrap_or_default());
        }
        if !own.is_empty() {
            let own = own.join(", ");
            self.facts
                .push(format!("It brings these fonts along: {own}"));
        }
    }

    /// How headings, text and buttons look.
    fn add_shapes(&mut self, styled: &Styled, looks: &HashMap<NodeId, Look>) {
        let look_of = |id: NodeId| looks.get(&id).filter(|l| !l.is_hidden);
        let mut describe = |what: &str, node: &NodeRef| {
            let Some(look) = look_of(node.id) else {
                return false;
            };
            let mut words: Vec<String> = vec![];
            words.extend(look.font.as_ref().map(|f| format!("font {f}")));
            for (name, called) in [
                ("font-weight", "weight"),
                ("font-style", "style"),
                ("text-transform", "letters"),
                ("letter-spacing", "space between letters"),
                ("line-height", "line height"),
            ] {
                let value = styled.value(node.id, &[name]);
                let is_usual =
                    |v: &String| ["normal", "none", "inherit", "initial"].contains(&v.as_str());
                let value = value.filter(|v| !is_usual(v) && v.len() < 30);
                words.extend(value.map(|v| format!("{called} {v}")));
            }
            words.extend(look.color.as_ref().map(|c| format!("color {c}")));
            if !words.is_empty() {
                self.facts.push(format!("{what}: {}", words.join(", ")));
            }
            !words.is_empty()
        };
        for (what, selector) in [
            ("Main heading", "h1"),
            ("Second heading", "h2"),
            ("Text", "main p, article p, p"),
        ] {
            let nodes = styled.page.select(selector);
            let _ = nodes.nodes().iter().any(|node| describe(what, node));
        }

        let mut buttons: HashMap<String, usize> = HashMap::new();
        let all = styled.page.select("a, button, input[type='submit']");
        for node in all.nodes().iter().filter(|n| is_button(n)) {
            let (Some(look), Some(behind)) = (look_of(node.id), styled.background(node.id)) else {
                continue;
            };
            let Some(behind) = colors(&behind).into_iter().next() else {
                continue;
            };
            let mut words = format!("background {behind}");
            if let Some(color) = &look.color {
                words += &format!(", text {color}");
            }
            for (name, called) in [
                ("border-radius", "corners"),
                ("font-weight", "weight"),
                ("text-transform", "letters"),
            ] {
                let value = styled.value(node.id, &[name]);
                if let Some(value) = value.filter(|v| v.len() < 30 && v != "none") {
                    words += &format!(", {called} {value}");
                }
            }
            *buttons.entry(words).or_default() += 1;
        }
        for (words, count) in most_first(buttons).into_iter().take(3) {
            self.facts.push(format!("Buttons ({count}): {words}"));
        }
    }

    /// The colors in a text that the site does not have.
    pub fn strange_colors(&self, text: &str) -> Vec<String> {
        let words = text.split(|c: char| !c.is_ascii_alphanumeric() && c != '#');
        let codes = words.filter(|w| w.starts_with('#') && color(w).is_some());
        let mut strange: Vec<String> = codes
            .filter(|w| !self.has_color(w))
            .map(Into::into)
            .collect();
        strange.sort();
        strange.dedup();
        strange
    }

    fn has_color(&self, hex: &str) -> bool {
        let Some(hex) = color(hex) else {
            return false;
        };
        let facts = self.facts.iter().flat_map(|f| colors(f));
        self.seen().contains(&hex)
            || self.named.iter().any(|(named, _)| *named == hex)
            || facts.into_iter().any(|known| known == hex)
    }

    /// Everything but the pictures, for a model.
    pub fn in_words(&self) -> String {
        let mut words = format!("The page {}\n", self.address);
        let mut add = |what: &str, lines: Vec<String>| {
            if !lines.is_empty() {
                words += &format!("\n{what}:\n");
                words.extend(lines.iter().map(|l| format!("- {l}\n")));
            }
        };
        let filled = |what: &str, text: &str| {
            let line = format!("{what}: {text}");
            (!text.is_empty()).then_some(line)
        };
        let about = [
            filled("Name", &self.name),
            filled("Title", &self.title),
            filled("Description", &self.about),
        ];
        add(
            "What it says about itself",
            about.into_iter().flatten().collect(),
        );
        let named = self.named.iter();
        let named = named.map(|(hex, names)| format!("{hex}: {}", names.join(", ")));
        let behind = self
            .backgrounds
            .iter()
            .map(|(hex, of)| format!("{hex}: {of}"));
        let counted = |all: &[(String, usize)], unit: &str| {
            let lines = all.iter().map(|(a, n)| format!("{a}: {n} {unit}"));
            lines.collect::<Vec<_>>()
        };
        add("Colors that it has names for", named.collect());
        add("Colors behind things", behind.collect());
        add("Colors of text", counted(&self.texts, "letters"));
        add("Colors of lines", counted(&self.lines, "places"));
        add("Gradients", self.gradients.clone());
        add("Fonts", counted(&self.fonts, "letters"));
        add("How things look", self.facts.clone());
        add("What could not be found out", self.gaps.clone());
        let links = self.links.iter().map(|(a, b)| format!("{a}: {b}"));
        add("Other pages of the site", links.collect());
        words += &format!("\nWhat is written on it:\n\n{}\n", self.text.trim());
        words
    }
}

/// The first font of a list. The others only stand in for it.
fn font(list: &str) -> Option<String> {
    let first = list.split(',').next()?;
    let name = first.trim().trim_matches(['"', '\'']).trim();
    let is_word = ["inherit", "initial", "unset", "revert"].contains(&name);
    (!name.is_empty() && !is_word && name.len() < 60).then(|| name.to_string())
}

fn is_button(node: &NodeRef) -> bool {
    let is = |name: &str| node.has_name(name);
    if is("button") || node.attr("role").as_deref() == Some("button") {
        return true;
    }
    if is("input") {
        return node.attr("type").as_deref() == Some("submit");
    }
    let class = node.class().unwrap_or_default().to_lowercase();
    is("a")
        && ["btn", "button", "cta"]
            .iter()
            .any(|word| class.contains(word))
}

fn marks(
    address: &Url,
    styled: &Styled,
    looks: &HashMap<NodeId, Look>,
    name: &str,
    meta: &dyn Fn(&[&str]) -> String,
) -> Vec<Mark> {
    let page = styled.page;
    let mut all: Vec<Mark> = vec![];
    let mut add = |what: &str, from: Option<Origin>| {
        let new = from.filter(|from| all.iter().all(|known| known.from != *from));
        if let Some(from) = new {
            all.push(Mark {
                what: what.into(),
                from,
            });
        }
    };
    let at = |link: &str| at(address, link);
    for data in page.select("script[type='application/ld+json']").iter() {
        let data: Option<Value> = serde_json::from_str(&data.text()).ok();
        if let Some(logo) = data.as_ref().and_then(|data| logo_in(data, 0)) {
            add("The logo that the site gives to search engines", at(&logo));
        }
    }
    let mut likely: Vec<(u32, Place, NodeRef)> = vec![];
    for node in page.select("img, svg").nodes() {
        let (score, place) = likeness(node, address, name);
        if score >= 3 {
            likely.push((score, place, *node));
        }
    }
    // In the middle of a page there are more often logos of customers.
    if likely.iter().any(|(_, place, _)| *place != Place::Middle) {
        likely.retain(|(_, place, _)| *place != Place::Middle);
    }
    likely.sort_by_key(|(score, ..)| std::cmp::Reverse(*score));
    for (_, place, node) in likely.into_iter().take(3) {
        let what = match place {
            Place::Top => "Probably the logo, from the top of the page",
            Place::Bottom => "Probably the logo, from the bottom of the page",
            Place::Middle => "A logo from the middle of the page, perhaps of somebody else",
        };
        let from = match node.has_name("svg") {
            true => drawing(&node, styled, looks).map(Origin::File),
            false => source(&node).and_then(|link| at(&link)),
        };
        add(what, from);
    }
    let icon = page.select_single("link[rel~='apple-touch-icon'][href]");
    let icon = icon.attr("href").and_then(|link| at(&link));
    add("The icon for phones", icon);
    let icons = page.select("link[rel~='icon'][href]");
    let width = |node: &NodeRef| {
        let link = node.attr("href").unwrap_or_default();
        let sizes = node.attr("sizes").unwrap_or_default();
        let width = sizes.split(['x', 'X']).next().and_then(|w| w.parse().ok());
        if link.contains(".svg") {
            10_000
        } else {
            width.unwrap_or(16)
        }
    };
    let icon = icons.nodes().iter().max_by_key(|n| width(n));
    let icon = icon.and_then(|n| at(&n.attr("href")?));
    add("The icon for browsers", icon);
    let shared = meta(&["og:image", "og:image:url", "twitter:image"]);
    add(
        "The picture that is shown when people share the page",
        at(&shared),
    );
    all
}

fn at(base: &Url, link: &str) -> Option<Origin> {
    let link = link.trim();
    if let Some(data) = link.strip_prefix("data:image/") {
        let (_, data) = data.split_once(";base64,")?;
        return STANDARD.decode(data).ok().map(Origin::File);
    }
    let full = base.join(link).ok().filter(|_| !link.is_empty())?;
    let is_web = full.scheme().starts_with("http");
    is_web.then(|| Origin::Address(full.to_string()))
}

/// The address of a logo in what a page tells search engines.
fn logo_in(data: &Value, depth: usize) -> Option<String> {
    if depth > 6 {
        return None;
    }
    match data {
        Value::Array(list) => list.iter().find_map(|part| logo_in(part, depth + 1)),
        Value::Object(parts) => {
            let logo = parts.get("logo").and_then(|logo| {
                let logo = logo.get(0).unwrap_or(logo);
                let places = [Some(logo), logo.get("url"), logo.get("contentUrl")];
                let mut found = places.into_iter().flatten().filter_map(Value::as_str);
                found.next().map(String::from)
            });
            logo.or_else(|| parts.values().find_map(|part| logo_in(part, depth + 1)))
        }
        _ => None,
    }
}

/// Where the picture of an `img` is. Many pages only put it there by a script.
fn source(node: &NodeRef) -> Option<String> {
    let get = |name: &str| node.attr(name).map(|v| v.to_string());
    let listed = |name: &str| {
        let list = get(name)?;
        let last = list.rsplit(", ").next()?.split_whitespace().next()?;
        Some(last.to_string())
    };
    let own = get("src").filter(|s| !s.is_empty() && !s.starts_with("data:image/gif"));
    own.or_else(|| get("data-src"))
        .or_else(|| listed("srcset"))
        .or_else(|| listed("data-srcset"))
}

/// Where a picture is on the page.
#[derive(Clone, Copy, PartialEq)]
enum Place {
    Top,
    Middle,
    Bottom,
}

/// How likely a picture is the logo of the site, and where it is.
fn likeness(node: &NodeRef, address: &Url, site: &str) -> (u32, Place) {
    let words = |node: &NodeRef, names: &[&str]| {
        let parts = names.iter().filter_map(|name| node.attr(name));
        parts
            .map(|p| p.to_lowercase())
            .collect::<Vec<_>>()
            .join(" ")
    };
    let own = words(
        node,
        &[
            "src",
            "data-src",
            "alt",
            "class",
            "id",
            "aria-label",
            "title",
        ],
    );
    const PLACES: [&str; 10] = [
        "facebook",
        "twitter",
        "instagram",
        "youtube",
        "linkedin",
        "github",
        "tiktok",
        "discord",
        "app-store",
        "google-play",
    ];
    let host = address.host_str().unwrap_or_default();
    let is_other = |place: &&str| own.contains(*place) && !host.contains(*place);
    if PLACES.iter().any(is_other) {
        return (0, Place::Middle);
    }
    let mut score = if own.contains("logo") { 3 } else { 0 };
    let site = site.to_lowercase();
    let site = site.split([' ', '|', ':']).next().unwrap_or_default();
    if site.len() > 2 && own.contains(site) {
        score += 1;
    }
    let mut place = Place::Middle;
    for (i, around) in node.ancestors_it(Some(12)).enumerate() {
        let hints = words(&around, &["class", "id", "aria-label"]);
        let others = [
            "logos", "customer", "client", "partner", "sponsor", "payment", "trusted", "press",
        ];
        if others.iter().any(|word| hints.contains(word)) {
            return (0, Place::Middle);
        }
        if i < 3 && hints.contains("logo") {
            score += 2;
        }
        let is = |name: &str| around.has_name(name);
        if is("a") {
            let to = around.attr("href").and_then(|to| address.join(&to).ok());
            let is_home = |to: &Url| {
                to.host_str() == address.host_str() && to.path().trim_matches('/').len() < 3
            };
            if to.as_ref().is_some_and(is_home) {
                score += 3;
                place = Place::Top;
            }
        }
        if is("header") || is("nav") || around.attr("role").as_deref() == Some("banner") {
            score += 1;
            place = Place::Top;
        }
        if is("footer") {
            place = Place::Bottom;
        }
    }
    (score, place)
}

/// A drawing in the page as a file of its own.
fn drawing(node: &NodeRef, styled: &Styled, looks: &HashMap<NodeId, Look>) -> Option<Vec<u8>> {
    // The colors that its parts have from the style sheets.
    let parts: Vec<NodeRef> = node.descendants_it().filter(NodeRef::is_element).collect();
    for part in parts {
        for name in ["fill", "stroke"] {
            let value = styled.value(part.id, &[name]);
            if let Some(hex) = value.and_then(|v| css::color(&v)) {
                part.set_attr(name, &hex);
            }
        }
    }
    let mut svg = node.html().to_string();
    // Some only point to a drawing elsewhere in the page.
    for used in node.descendants_it().filter(|n| n.has_name("use")) {
        let to = used.attr("href").or_else(|| used.attr("xlink:href"))?;
        let id = to.strip_prefix('#')?;
        let mut symbols = styled.page.select("symbol[id], svg [id]").nodes().to_vec();
        symbols.retain(|s| s.id_attr().as_deref() == Some(id));
        let symbol = symbols.first()?;
        let inner = symbol.inner_html();
        let view = symbol.attr("viewBox").map(|v| format!(" viewBox=\"{v}\""));
        let whole = format!("<svg{}>{inner}</svg>", view.unwrap_or_default());
        svg = svg.replace(&*used.html(), &whole);
    }
    let start = svg.find("<svg")? + 4;
    let color = node.parent().and_then(|p| looks.get(&p.id)?.color.clone());
    let color = styled
        .value(node.id, &["color"])
        .and_then(|v| css::color(&v))
        .or(color)
        .unwrap_or("#000000".into());
    let mut more = String::new();
    if !svg[start..].starts_with(" xmlns=") && !svg.contains("xmlns=\"http://www.w3.org/2000/svg\"")
    {
        more += " xmlns=\"http://www.w3.org/2000/svg\"";
    }
    let fill = styled.value(node.id, &["fill"]);
    if let Some(fill) = fill.filter(|_| node.attr("fill").is_none())
        && let Some(fill) =
            css::color(&fill).or_else(|| (fill == "currentcolor").then(|| color.clone()))
    {
        more += &format!(" fill=\"{fill}\"");
    }
    svg.insert_str(start, &more);
    let svg = svg
        .replace("currentColor", &color)
        .replace("currentcolor", &color);
    (svg.len() <= LARGEST_DRAWING).then(|| svg.into_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAGE: &str = r##"<!doctype html><html><head><title>Harbor | Boats for everyone</title>
        <meta property="og:site_name" content="Harbor"><meta name="theme-color" content="#0a2540">
        <meta property="og:image" content="/share.jpg">
        <link href="https://fonts.googleapis.com/css2?family=Own+Serif:wght@700&family=Inter" rel="stylesheet">
        <link rel="icon" href="/small.png" sizes="16x16"><link rel="icon" href="/large.png" sizes="192x192">
        <link rel="apple-touch-icon" href="/touch.png">
        <script type="application/ld+json">{"@graph":[{"@type":"Organization","logo":{"url":"/org.png"}}]}</script>
        </head><body>
        <header><a href="/" class="home"><svg class="site-logo" viewBox="0 0 10 10"><path d="M0 0h10v10z" fill="currentColor"/><path class="wave" d="M0 0h5v5z"/></svg></a>
        <nav><a href="/boats">Boats</a><a href="/about">About us</a></nav></header>
        <main><h1>Every boat has a story</h1>
        <p>We lend boats to people who have never been at sea, and teach them all they need to know. It takes an hour to learn and a day to love.</p>
        <p>Our boats are old. We repair them with our own hands, in a shed that smells of tar, and we are proud of every plank in them.</p>
        <a class="btn" href="/rent">Rent one</a><a class="btn" href="/teach">Learn</a>
        <section class="dark"><h2>Come by</h2><p>The shed is open on Sundays.</p></section>
        <div class="customers"><img src="/other-logo.png" alt="Other logo"></div>
        <p><img src="/third-logo.png" alt="Third logo"></p></main>
        <footer><img src="/white-logo.svg" alt="Harbor logo"></footer></body></html>"##;

    const CSS: &str = r#":root { --brand: #0a2540; --accent-hsl: 14 90% 55%; --unused-grey: #cccccc; --brand-soft: #e3ecf5 }
        body { background: #fdfbf7; color: #222; font-family: "Inter", sans-serif }
        h1, h2 { font-family: 'Own Serif', serif; font-weight: 700; color: var(--brand) }
        .site-logo { color: var(--brand) } .wave { fill: var(--brand-soft) }
        .btn { background: hsl(var(--accent-hsl)); color: #fff; border-radius: 999px }
        .btn:hover { background: #00ff00 }
        .dark { background: var(--brand); color: white } .dark h2 { color: white !important }
        h2 { color: #123456 }
        .never { background: #ff00ff; color: #ff00ff }
        .btn { border: 1px solid #ddd }"#;

    fn harbor() -> Brand {
        let address = Url::parse("https://harbor.example/").unwrap();
        brand(&address, PAGE, &[CSS.to_string()], 0)
    }

    #[test]
    fn only_what_is_seen_counts() {
        let found = harbor();
        assert_eq!(found.name, "Harbor");
        let behind: Vec<_> = found.backgrounds.iter().collect();
        assert_eq!(behind[0], &("#fdfbf7".into(), "the page".into()));
        assert!(
            behind.contains(&&("#f45525".into(), "2 button".into())),
            "{behind:?}"
        );
        assert!(
            found
                .backgrounds
                .iter()
                .all(|(hex, _)| hex != "#00ff00" && hex != "#ff00ff")
        );
        assert_eq!(found.texts[0].0, "#222222");
        assert_eq!(found.fonts[0].0, "Inter");
        assert_eq!(found.fonts[1].0, "Own Serif");
        let names: Vec<_> = found
            .named
            .iter()
            .map(|(_, names)| names.join(" "))
            .collect();
        assert_eq!(names, ["--brand", "--accent-hsl", "--brand-soft"]);
        let words = found.in_words();
        for line in [
            "Main heading: font Own Serif, weight 700, color #0a2540",
            // What is marked as important wins over what comes later.
            "Second heading: font Own Serif, weight 700, color #ffffff",
            "Buttons (2): background #f45525, text #ffffff, corners 999px",
            "It brings these fonts along: Own Serif, Inter",
            "Browsers show the site with the color #0a2540",
            "About us: https://harbor.example/about",
            "smells of tar",
        ] {
            assert!(words.contains(line), "{line:?} is not in\n{words}");
        }
        assert!(found.has_color("#F45525") && found.has_color("rgb(10, 37, 64)"));
        let rules = "# Colors\n- `#0A2540` and **#ff00ff**, #ff00ff. See #1 and #about";
        assert_eq!(found.strange_colors(rules), ["#ff00ff"]);
    }

    #[test]
    fn logos_come_before_other_pictures() {
        let marks = harbor().marks;
        let places: Vec<_> = marks
            .iter()
            .map(|m| m.address().unwrap_or("here"))
            .collect();
        let expected = [
            "https://harbor.example/org.png",
            "here",
            "https://harbor.example/white-logo.svg",
            "https://harbor.example/touch.png",
            "https://harbor.example/large.png",
            "https://harbor.example/share.jpg",
        ];
        assert_eq!(places, expected, "{marks:?}");
        let Origin::File(svg) = &marks[1].from else {
            panic!("{marks:?}");
        };
        let svg = String::from_utf8_lossy(svg);
        assert!(
            svg.contains("xmlns=")
                && svg.contains("fill=\"#0a2540\"")
                && svg.contains("fill=\"#e3ecf5\""),
            "{svg}"
        );
    }

    #[test]
    fn pages_made_by_scripts_say_so() {
        let address = Url::parse("https://app.example/").unwrap();
        let html = "<html><head><title>App</title></head><body><div id=root></div></body></html>";
        let found = brand(&address, html, &[], 2);
        assert_eq!(found.gaps.len(), 2, "{:?}", found.gaps);
        assert!(found.marks.is_empty());
        for odd in [
            "",
            "<",
            "<svg><use href='#a'/></svg>",
            "<img alt=logo src='data:image/png;base64,??'>",
        ] {
            brand(&address, odd, &["}{".into()], 0);
        }
    }
}
