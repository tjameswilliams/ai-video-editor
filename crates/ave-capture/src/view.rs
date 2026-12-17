//! Shows the camera in the window, drawn the way the recording will look.

use std::sync::Arc;

use ave_core::model::{Clip, Timeline, TrackKind};
use ave_core::plan::PreparedTimeline;
use ave_media::VideoFrame;
use ave_render::{RenderError, Renderer, ScreenFrame};

#[derive(Default)]
pub struct View {
    renderer: Option<Renderer>,
}

impl View {
    /// Draws a picture over a whole frame of the given size.
    pub fn draw(
        &mut self,
        picture: &Arc<VideoFrame>,
        (width, height): (u32, u32),
    ) -> Result<ScreenFrame, RenderError> {
        let renderer = match &mut self.renderer {
            Some(renderer) => {
                renderer.resize(width, height)?;
                renderer
            }
            empty => empty.insert(Renderer::new(width, height)?),
        };
        let mut timeline = Timeline {
            width,
            height,
            ..Timeline::default()
        };
        timeline.add_track(TrackKind::Video, "");
        timeline.tracks[0].clips.push(Clip {
            media_duration: 1.0,
            trim_end: 1.0,
            ..Clip::default()
        });
        let timeline = PreparedTimeline::new(&timeline);
        renderer.draw_to_screen(&timeline.frame_at(0.0), &|_| Some(picture.clone()))
    }
}
