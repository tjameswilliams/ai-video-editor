//! What clips look and sound like, for drawing on the timeline. Made in the
//! background the first time a file is used, then kept in the library.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::{fs, io};

use ave_core::model::{Clip, Id, Timeline, TrackKind};
use ave_core::scenes::Scene;
use ave_media::{PEAKS_PER_SECOND, STILL_HEIGHT, Still, still_count};
use gpui_kit::{Context, Entity, RenderImage, Subscription, Task};
use image::codecs::jpeg::JpegEncoder;
use image::{ExtendedColorType, Frame, RgbaImage};

use crate::session::Session;

const JPEG_QUALITY: u8 = 80;
/// The first byte of stored peaks, so that an empty or cut off file shows.
const PEAKS_MARK: u8 = 1;

pub struct Previews {
    session: Entity<Session>,
    /// The project that everything here is for.
    project: Option<Id>,
    /// The timeline whose files have been asked for.
    seen: Option<Arc<Timeline>>,
    films: HashMap<String, Film>,
    waves: HashMap<String, Wave>,
    /// One picture of each scene that was asked for.
    scenes: HashMap<(String, Span), Arc<RenderImage>>,
    /// Everything that was ever asked for, so that nothing is made twice.
    asked: HashSet<Job>,
    waiting: VecDeque<Job>,
    work: Option<Task<()>>,
    /// Tells work on another thread that nobody wants it any more.
    stop: Arc<AtomicBool>,
    _subscription: Subscription,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Job {
    file: String,
    kind: Kind,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Kind {
    Wave,
    Film,
    /// These are quick to make, so they are not kept.
    Scenes(Vec<Span>),
}

/// When a scene starts and ends in its file, in thousandths of a second.
type Span = (u64, u64);

fn span(scene: &Scene) -> Span {
    let thousandths = |time: f64| (time * 1000.0).round() as u64;
    (thousandths(scene.start), thousandths(scene.end))
}

/// Stills from a whole file, evenly spread. Some may not be there yet.
#[derive(Clone, Default)]
pub struct Film(Vec<Option<Arc<RenderImage>>>);

impl Film {
    /// The still nearest to a time in a file of this length.
    pub fn at(&self, time: f64, duration: f64) -> Option<&Arc<RenderImage>> {
        let last = self.0.len().checked_sub(1)?;
        let place = time / duration.max(f64::MIN_POSITIVE) * self.0.len() as f64;
        self.0[(place.max(0.0) as usize).min(last)].as_ref()
    }

    pub fn first(&self) -> Option<&Arc<RenderImage>> {
        self.0.iter().flatten().next()
    }

    fn set(&mut self, index: usize, count: usize, still: Arc<RenderImage>) {
        self.0.resize(count.max(index + 1), None);
        self.0[index] = Some(still);
    }
}

/// How loud a whole file is over time.
#[derive(Clone)]
pub struct Wave(Arc<[u8]>);

impl Wave {
    pub fn is_silent(&self) -> bool {
        self.0.is_empty()
    }

    /// The loudest moment between two times, from 0 to 1.
    pub fn loudest(&self, from: f64, to: f64) -> f64 {
        let rate = f64::from(PEAKS_PER_SECOND);
        let first = ((from * rate).max(0.0) as usize).min(self.0.len());
        let end = ((to * rate).ceil().max(0.0) as usize).max(first + 1);
        let part = &self.0[first..end.min(self.0.len())];
        f64::from(part.iter().copied().max().unwrap_or(0)) / 255.0
    }
}

/// What a job delivers.
enum Made {
    Wave(Wave),
    Still(usize, usize, Arc<RenderImage>),
    Scene(Span, Arc<RenderImage>),
}

impl Previews {
    pub fn new(session: Entity<Session>, cx: &mut Context<Self>) -> Self {
        let subscription = cx.observe(&session, |this, _, cx| this.update(cx));
        let mut previews = Self {
            session,
            project: None,
            seen: None,
            films: HashMap::new(),
            waves: HashMap::new(),
            scenes: HashMap::new(),
            asked: HashSet::new(),
            waiting: VecDeque::new(),
            work: None,
            stop: Arc::default(),
            _subscription: subscription,
        };
        previews.update(cx);
        previews
    }

    pub fn film(&self, clip: &Clip) -> Option<&Film> {
        self.films.get(&clip.file)
    }

    pub fn wave(&self, clip: &Clip) -> Option<&Wave> {
        self.waves.get(&clip.file)
    }

    pub fn scene(&self, file: &str, scene: &Scene) -> Option<&Arc<RenderImage>> {
        self.scenes.get(&(file.to_string(), span(scene)))
    }

    /// Asks for pictures of the scenes of a file.
    pub fn want_scenes(&mut self, file: &str, scenes: &[Scene], cx: &mut Context<Self>) {
        // The scenes of another project would be asked for too early.
        self.update(cx);
        let key = |s: &Scene| (file.to_string(), span(s));
        let missing = scenes.iter().filter(|s| !self.scenes.contains_key(&key(s)));
        let missing: Vec<Span> = missing.map(span).collect();
        let job = Job {
            file: file.into(),
            kind: Kind::Scenes(missing.clone()),
        };
        if !missing.is_empty() && self.asked.insert(job.clone()) {
            self.waiting.push_back(job);
            self.work_on(cx);
        }
    }

    /// Asks for what the timeline needs and does not have yet.
    fn update(&mut self, cx: &mut Context<Self>) {
        let open = self.session.read(cx).open.as_ref();
        let project = open.map(|o| o.id.clone());
        let timeline = open.map(|o| o.timeline.clone());
        if project != self.project {
            self.clear(cx);
            self.project = project;
        }
        let Some(timeline) = timeline else { return };
        // The session also reports every frame that is played.
        if self
            .seen
            .as_ref()
            .is_some_and(|s| Arc::ptr_eq(s, &timeline))
        {
            return;
        }
        for track in &timeline.tracks {
            let kinds: &[Kind] = match track.kind {
                TrackKind::Video => &[Kind::Film, Kind::Wave],
                TrackKind::Audio => &[Kind::Wave],
                TrackKind::Graphics => &[],
            };
            for clip in &track.clips {
                for kind in kinds.iter().cloned() {
                    let file = clip.file.clone();
                    let job = Job { file, kind };
                    if self.asked.insert(job.clone()) {
                        self.waiting.push_back(job);
                    }
                }
            }
        }
        self.seen = Some(timeline);
        self.work_on(cx);
    }

    fn work_on(&mut self, cx: &mut Context<Self>) {
        if self.work.is_none() && !self.waiting.is_empty() {
            self.work = Some(self.start(cx));
        }
    }

    fn clear(&mut self, cx: &mut Context<Self>) {
        self.stop.store(true, Ordering::Relaxed);
        self.stop = Arc::default();
        self.work = None;
        self.seen = None;
        self.asked.clear();
        self.waiting.clear();
        self.waves.clear();
        // The window keeps pictures until told otherwise.
        let films = self.films.drain().flat_map(|(_, film)| film.0).flatten();
        let scenes = self.scenes.drain().map(|(_, still)| still);
        for still in films.chain(scenes) {
            cx.drop_image(still, None);
        }
        cx.notify();
    }

    /// Does what is waiting, one thing at a time to leave room for playback.
    fn start(&self, cx: &mut Context<Self>) -> Task<()> {
        let stop = self.stop.clone();
        cx.spawn(async move |this, cx| {
            loop {
                let next = this.update(cx, |this, cx| {
                    let Some(job) = this.waiting.pop_front() else {
                        this.work = None;
                        return None;
                    };
                    let session = this.session.read(cx);
                    let source = session.media_folder().join(&job.file);
                    let kept = session.preview_path(&job.file, job.kind.extension());
                    Some((job, source, kept))
                });
                let Ok(Some((job, source, kept))) = next else {
                    return;
                };
                let (sender, made) = async_channel::unbounded();
                let (kind, stop) = (job.kind.clone(), stop.clone());
                let work = cx.background_executor().spawn(async move {
                    let go_on = || !stop.load(Ordering::Relaxed);
                    // Nobody is listening once the project is closed.
                    let deliver = |m| drop(sender.try_send(m));
                    match kind {
                        Kind::Wave => wave(&source, &kept, go_on, deliver),
                        Kind::Film => film(&source, &kept, go_on, deliver),
                        Kind::Scenes(spans) => scene_stills(&source, &spans, go_on, deliver),
                    }
                });
                while let Ok(made) = made.recv().await {
                    let shown = this.update(cx, |this, cx| {
                        this.receive(&job.file, made);
                        cx.notify();
                    });
                    if shown.is_err() {
                        return;
                    }
                }
                // Clips without a picture are still clips, so this is only
                // worth a line in the log.
                if let Err(e) = work.await {
                    eprintln!("No preview of {}: {e}", job.file);
                }
            }
        })
    }

    fn receive(&mut self, file: &str, made: Made) {
        match made {
            Made::Wave(wave) => {
                self.waves.insert(file.into(), wave);
            }
            Made::Still(index, count, still) => {
                let film = self.films.entry(file.into()).or_default();
                film.set(index, count, still);
            }
            Made::Scene(span, still) => {
                self.scenes.insert((file.into(), span), still);
            }
        }
    }
}

impl Kind {
    fn extension(&self) -> &'static str {
        match self {
            Self::Wave => "peaks",
            Self::Film => "jpg",
            Self::Scenes(_) => "",
        }
    }
}

type Outcome = Result<(), Box<dyn std::error::Error + Send + Sync>>;

fn wave(source: &Path, kept: &Path, go_on: impl Fn() -> bool, deliver: impl Fn(Made)) -> Outcome {
    if let Ok(bytes) = fs::read(kept)
        && let [PEAKS_MARK, peaks @ ..] = bytes.as_slice()
    {
        deliver(Made::Wave(Wave(peaks.into())));
        return Ok(());
    }
    if let Some(peaks) = ave_media::peaks(source, go_on)? {
        let mut bytes = vec![PEAKS_MARK];
        bytes.extend(&peaks);
        deliver(Made::Wave(Wave(peaks.into())));
        keep(kept, &bytes)?;
    }
    Ok(())
}

/// Stills are stored below each other in one picture.
fn film(source: &Path, kept: &Path, go_on: impl Fn() -> bool, deliver: impl Fn(Made)) -> Outcome {
    if let Some(stills) = read_film(kept) {
        let count = stills.len();
        for (i, still) in stills.into_iter().enumerate() {
            deliver(Made::Still(i, count, still));
        }
        return Ok(());
    }
    let count = still_count(ave_media::probe(source)?.duration);
    let (mut width, mut strip, mut finished) = (0, vec![], 0);
    ave_media::stills(source, |i, still| {
        if !go_on() {
            return false;
        }
        // Every frame of a file is the same shape, but a broken one may not be.
        if i == 0 {
            width = still.width;
        }
        if (still.width, still.height) == (width, STILL_HEIGHT) {
            let colors = still.pixels.as_chunks::<4>().0;
            strip.extend(colors.iter().flat_map(|[b, g, r, _]| [*r, *g, *b]));
            finished += 1;
        }
        if let Some(picture) = picture(still) {
            deliver(Made::Still(i, count, picture));
        }
        true
    })?;
    if finished == count {
        let mut bytes = vec![];
        JpegEncoder::new_with_quality(&mut bytes, JPEG_QUALITY).encode(
            &strip,
            width,
            STILL_HEIGHT * count as u32,
            ExtendedColorType::Rgb8,
        )?;
        keep(kept, &bytes)?;
    }
    Ok(())
}

fn scene_stills(
    source: &Path,
    spans: &[Span],
    go_on: impl Fn() -> bool,
    deliver: impl Fn(Made),
) -> Outcome {
    let seconds = |time: u64| time as f64 / 1000.0;
    let parts = spans.iter().map(|(a, b)| (seconds(*a), seconds(*b)));
    let parts: Vec<_> = parts.collect();
    ave_media::stills_of(source, &parts, |i, still| {
        if let Some(picture) = picture(still) {
            deliver(Made::Scene(spans[i], picture));
        }
        go_on()
    })?;
    Ok(())
}

/// `None` if there is no usable picture there, so that it is made again.
fn read_film(kept: &Path) -> Option<Vec<Arc<RenderImage>>> {
    let bytes = fs::read(kept).ok()?;
    let reader = image::ImageReader::with_format(Cursor::new(bytes), image::ImageFormat::Jpeg);
    let strip = reader.decode().ok()?.into_rgb8();
    let (width, height) = strip.dimensions();
    if height == 0 || !height.is_multiple_of(STILL_HEIGHT) {
        return None;
    }
    let bytes = (width * STILL_HEIGHT * 3) as usize;
    let stills = strip.as_raw().chunks_exact(bytes).map(|part| {
        let colors = part.as_chunks::<3>().0;
        picture(Still {
            width,
            height: STILL_HEIGHT,
            pixels: colors
                .iter()
                .flat_map(|[r, g, b]| [*b, *g, *r, 255])
                .collect(),
        })
    });
    stills.collect()
}

/// The toolkit wants blue first, in a type that says red first.
fn picture(still: Still) -> Option<Arc<RenderImage>> {
    let buffer = RgbaImage::from_raw(still.width, still.height, still.pixels)?;
    Some(Arc::new(RenderImage::new(vec![Frame::new(buffer)])))
}

/// Writes a file so that it is either whole or not there.
fn keep(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut unfinished = path.as_os_str().to_owned();
    unfinished.push(".part");
    let unfinished = PathBuf::from(unfinished);
    fs::write(&unfinished, bytes)?;
    fs::rename(&unfinished, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_loudest_moment_of_a_span_is_found() {
        let wave = Wave((0..=255).collect());
        // Half a second in is the 50th of a hundred a second.
        assert_eq!(wave.loudest(0.5, 0.5), 50.0 / 255.0);
        assert_eq!(wave.loudest(0.5, 1.0), 99.0 / 255.0);
        assert_eq!(wave.loudest(-1.0, 100.0), 1.0);
        assert_eq!(wave.loudest(50.0, 60.0), 0.0);
        assert_eq!(Wave(Arc::from([])).loudest(0.0, 1.0), 0.0);
    }

    #[test]
    fn the_nearest_still_is_shown() {
        let still = |width| {
            picture(Still {
                width,
                height: 1,
                pixels: vec![0; width as usize * 4],
            })
            .unwrap()
        };
        let mut film = Film::default();
        assert!(film.at(0.0, 1.0).is_none());
        film.set(1, 4, still(1));
        film.set(3, 4, still(3));
        let width = |time| film.at(time, 8.0).map(|s| s.size(0).width.0);
        assert_eq!(width(2.0), Some(1));
        assert_eq!(width(3.9), Some(1));
        assert_eq!(width(4.0), None);
        assert_eq!(width(8.0), Some(3));
        assert_eq!(width(99.0), Some(3));
    }
}
