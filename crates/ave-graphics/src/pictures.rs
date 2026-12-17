//! Picture files used in graphics.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use image::metadata::Orientation;
use vello_cpu::color::PremulRgba8;
use vello_cpu::peniko::ImageAlphaType;
use vello_cpu::{PixelMetadata, Pixmap};

/// Finds the path of a file in the project's media folder.
pub type Locate = Arc<dyn Fn(&str) -> PathBuf + Send + Sync>;

/// How much memory pictures may take before those not used for longest go.
const KEEP_BYTES: usize = 512 << 20;

/// The longest side a picture can have here. Larger ones are made smaller.
const MAX_SIDE: u32 = 8192;

/// Opens picture files and keeps them for next time.
#[derive(Clone)]
pub struct Pictures {
    locate: Locate,
    opened: Arc<Mutex<Opened>>,
}

#[derive(Default)]
struct Opened {
    files: HashMap<String, (Option<Arc<Picture>>, u64)>,
    uses: u64,
}

/// A picture, followed by copies that are each half the size of the one
/// before. Drawing from the closest keeps small pictures smooth.
pub(crate) struct Picture {
    sizes: Vec<Arc<Pixmap>>,
}

/// The size of a picture file as it is shown. Nothing if it cannot be opened.
pub fn picture_size(path: &Path) -> Option<(u32, u32)> {
    use image::ImageDecoder;
    let (decoder, turned) = decoder(path)?;
    let (width, height) = decoder.dimensions();
    use Orientation::{Rotate90, Rotate90FlipH, Rotate270, Rotate270FlipH};
    Some(match turned {
        Some(Rotate90 | Rotate270 | Rotate90FlipH | Rotate270FlipH) => (height, width),
        _ => (width, height),
    })
}

/// A picture file made small enough that no side is longer than `side`.
pub fn small_picture(path: &Path, side: u32) -> Option<image::RgbaImage> {
    let (decoder, turned) = decoder(path)?;
    let mut image = image::DynamicImage::from_decoder(decoder).ok()?;
    if let Some(turned) = turned {
        image.apply_orientation(turned);
    }
    if image.width().max(image.height()) > side {
        image = image.thumbnail(side, side);
    }
    Some(image.into_rgba8())
}

/// Also tells which way up the picture is, as photos often do.
fn decoder(path: &Path) -> Option<(impl image::ImageDecoder, Option<Orientation>)> {
    use image::ImageDecoder;
    let reader = image::ImageReader::open(path).ok()?;
    let mut decoder = reader.with_guessed_format().ok()?.into_decoder().ok()?;
    let turned = decoder.orientation().ok();
    Some((decoder, turned))
}

impl Pictures {
    pub fn new(locate: Locate) -> Self {
        Self {
            locate,
            opened: Arc::default(),
        }
    }

    /// Nothing if the file is missing or is not a picture.
    pub(crate) fn get(&self, file: &str) -> Option<Arc<Picture>> {
        // Held while opening, so that two drawings never open the same file.
        let mut opened = self.opened.lock().expect("opening pictures cannot panic");
        opened.uses += 1;
        let now = opened.uses;
        if let Some((picture, used)) = opened.files.get_mut(file) {
            *used = now;
            return picture.clone();
        }
        let picture = Picture::open(&(self.locate)(file)).map(Arc::new);
        opened.files.insert(file.into(), (picture.clone(), now));
        opened.make_room(now);
        picture
    }
}

impl Opened {
    fn make_room(&mut self, now: u64) {
        let bytes = |entry: &(Option<Arc<Picture>>, u64)| entry.0.as_ref().map_or(0, |p| p.bytes());
        let mut total: usize = self.files.values().map(bytes).sum();
        while total > KEEP_BYTES {
            let oldest = self
                .files
                .iter()
                .filter(|(_, entry)| entry.1 != now && entry.0.is_some())
                .min_by_key(|(_, entry)| entry.1)
                .map(|(file, _)| file.clone());
            let Some(file) = oldest else { break };
            let entry = self.files.remove(&file).expect("just found");
            total -= bytes(&entry);
        }
    }
}

impl Picture {
    fn open(path: &Path) -> Option<Self> {
        Self::new(small_picture(path, MAX_SIDE)?)
    }

    fn new(image: image::RgbaImage) -> Option<Self> {
        let (width, height) = (image.width() as u16, image.height() as u16);
        if width == 0 || height == 0 {
            return None;
        }
        let kind = PixelMetadata {
            alpha_type: ImageAlphaType::Alpha,
            may_have_transparency: true,
        };
        let full = Pixmap::from_parts(image.into_raw(), width, height, kind);
        let mut sizes = vec![Arc::new(full)];
        while let Some(smaller) = halve(sizes.last().expect("starts with one")) {
            sizes.push(Arc::new(smaller));
        }
        Some(Self { sizes })
    }

    fn bytes(&self) -> usize {
        self.sizes.iter().map(|s| s.data_as_u8_slice().len()).sum()
    }

    pub fn size(&self) -> (f64, f64) {
        let full = &self.sizes[0];
        (f64::from(full.width()), f64::from(full.height()))
    }

    /// The smallest copy that still has enough detail to be drawn at `scale`
    /// times the full size.
    pub fn at_scale(&self, scale: f64) -> &Arc<Pixmap> {
        let halvings = (1.0 / scale.max(1e-6)).log2().floor().max(0.0) as usize;
        &self.sizes[halvings.min(self.sizes.len() - 1)]
    }
}

fn halve(from: &Pixmap) -> Option<Pixmap> {
    let (w, h) = (usize::from(from.width()), usize::from(from.height()));
    if w < 2 || h < 2 {
        return None;
    }
    let (half_w, half_h) = (w / 2, h / 2);
    let pixels = from.data();
    let mut out = Pixmap::new(half_w as u16, half_h as u16);
    out.set_may_have_transparency(from.may_have_transparency());
    for y in 0..half_h {
        let rows = [&pixels[2 * y * w..][..w], &pixels[(2 * y + 1) * w..][..w]];
        for x in 0..half_w {
            let four = [
                rows[0][2 * x],
                rows[0][2 * x + 1],
                rows[1][2 * x],
                rows[1][2 * x + 1],
            ];
            let mean = |of: fn(&PremulRgba8) -> u8| {
                let sum: u32 = four.iter().map(|p| u32::from(of(p))).sum();
                ((sum + 2) / 4) as u8
            };
            out.data_mut()[y * half_w + x] = PremulRgba8 {
                r: mean(|p| p.r),
                g: mean(|p| p.g),
                b: mean(|p| p.b),
                a: mean(|p| p.a),
            };
        }
    }
    Some(out)
}
