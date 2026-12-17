//! Small pictures of graphics and of picture files, drawn in the background.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use ave_graphics::{Moment, Painter, Pictures, Properties, graphic_of};
use ave_store::{BrandFile, BrandGraphic};
use gpui_kit::prelude::*;
use gpui_kit::{Context, Div, ObjectFit, RenderImage, Task, div, img, px, rgb};
use image::{Frame, RgbaImage};

use crate::theme;

/// The size in the window, and in pixels.
pub const WIDTH: f32 = 172.0;
pub const HEIGHT: f32 = 97.0;
const PIXELS: (u16, u16) = (344, 194);
/// Empty space around what is in a picture.
const MARGIN: u16 = 12;
/// Behind logos, which can be black as well as white.
const GRAY: u32 = 0x5c626a;

/// Something to draw.
pub struct Drawing {
    /// What to find it by.
    pub key: String,
    pub component: String,
    pub properties: Properties,
    /// The box it fills, in pixels of a full HD video.
    pub page: (f32, f32),
    /// The moment to show, and how long it stays.
    pub time: f64,
    pub seconds: f64,
    pub backdrop: u32,
}

impl Drawing {
    pub fn of_file(file: &BrandFile) -> Self {
        let (width, height) = file.size.unwrap_or((16, 9));
        let settings = [
            ("src", file.file.as_str()),
            ("objectFit", "contain"),
            ("shadow", ""),
        ];
        let settings = settings.map(|(key, value)| (key.to_string(), value.into()));
        Self {
            key: file.file.clone(),
            component: "image.basic".into(),
            properties: settings.into_iter().collect(),
            page: (width.max(1) as f32, height.max(1) as f32),
            time: 1.0,
            seconds: 2.0,
            backdrop: GRAY,
        }
    }

    pub fn of_graphic(saved: &BrandGraphic) -> Self {
        let graphic = &saved.graphic;
        let place = graphic.first_spot().placement;
        let part = |whole: f32, percent: f64| (whole * percent as f32 / 100.0).max(1.0);
        Self {
            key: saved.id.clone(),
            component: graphic.component.clone(),
            properties: graphic.properties.clone(),
            page: (part(1920.0, place.width), part(1080.0, place.height)),
            time: graphic.before + graphic.duration() / 2.0,
            seconds: graphic.whole(),
            backdrop: theme::CANVAS,
        }
    }
}

pub struct Thumbnails {
    done: HashMap<String, Arc<RenderImage>>,
    asked: HashSet<String>,
    ask: async_channel::Sender<Drawing>,
    _drawing: Task<()>,
}

impl Thumbnails {
    /// `folder` is where the files are.
    pub fn new(folder: PathBuf, cx: &mut Context<Self>) -> Self {
        let (ask, asked) = async_channel::unbounded::<Drawing>();
        let (send, receive) = async_channel::unbounded();
        let work = cx.background_executor().spawn(async move {
            let mut painter = Painter::new();
            while let Ok(drawing) = asked.recv().await {
                // Each is shown once, so there is no use in keeping files open.
                let folder = folder.clone();
                let pictures = Pictures::new(Arc::new(move |file: &str| folder.join(file)));
                if let Some(picture) = draw(&drawing, &mut painter, &pictures)
                    && send.send((drawing.key, picture)).await.is_err()
                {
                    return;
                }
            }
        });
        let drawing = cx.spawn(async move |this, cx| {
            while let Ok((key, picture)) = receive.recv().await {
                let added = this.update(cx, |this, cx| {
                    this.done.insert(key, picture);
                    cx.notify();
                });
                if added.is_err() {
                    break;
                }
            }
            work.await;
        });
        Self {
            done: HashMap::new(),
            asked: HashSet::new(),
            ask,
            _drawing: drawing,
        }
    }

    /// Has something drawn, unless that was asked before.
    pub fn ask(&mut self, drawing: Drawing) {
        if self.asked.insert(drawing.key.clone()) {
            let _ = self.ask.try_send(drawing);
        }
    }

    /// The picture, or an empty place for it.
    pub fn show(&self, key: &str) -> Div {
        let picture = self.done.get(key).map(|picture| {
            img(picture.clone())
                .w(px(WIDTH))
                .h(px(HEIGHT))
                .object_fit(ObjectFit::Cover)
        });
        div().h(px(HEIGHT)).bg(rgb(theme::CANVAS)).children(picture)
    }

    #[cfg(test)]
    pub fn count(&self) -> usize {
        self.done.len()
    }
}

fn draw(drawing: &Drawing, painter: &mut Painter, pictures: &Pictures) -> Option<Arc<RenderImage>> {
    let graphic = graphic_of(&drawing.component, &drawing.properties)?;
    let page = drawing.page;
    let room = (PIXELS.0 - 2 * MARGIN, PIXELS.1 - 2 * MARGIN);
    let scale = (f32::from(room.0) / page.0).min(f32::from(room.1) / page.1);
    let side = |length: f32| ((length * scale) as u16).max(1);
    let output = (side(page.0), side(page.1));
    let moment = Moment {
        time: drawing.time,
        duration: drawing.seconds,
        width: page.0,
        height: page.1,
    };
    let node = graphic.draw(&drawing.properties, &moment);
    let pixels = painter.paint(&node, page, output, Some(pictures));

    let (across, down) = (u32::from(PIXELS.0), u32::from(PIXELS.1));
    let [_, r, g, b] = drawing.backdrop.to_be_bytes();
    // The window wants blue first.
    let mut picture = RgbaImage::from_pixel(across, down, image::Rgba([b, g, r, 255]));
    let left = (across - u32::from(output.0)) / 2;
    let top = (down - u32::from(output.1)) / 2;
    for (i, from) in pixels.as_chunks::<4>().0.iter().enumerate() {
        let (x, y) = (
            i as u32 % u32::from(output.0),
            i as u32 / u32::from(output.0),
        );
        let to = picture.get_pixel_mut(left + x, top + y);
        let behind = 255 - u32::from(from[3]);
        for (to, from) in to.0.iter_mut().zip([from[2], from[1], from[0]]) {
            *to = from.saturating_add(((u32::from(*to) * behind + 127) / 255) as u8);
        }
    }
    Some(Arc::new(RenderImage::new(vec![Frame::new(picture)])))
}
