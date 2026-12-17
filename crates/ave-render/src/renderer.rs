use std::fmt;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender, channel};

use ave_core::model::{Rotation, TransitionKind};
use ave_core::plan::{FramePlan, Graphic, Layer, Picture};
use ave_core::zoom::ZoomView;
use ave_graphics::Pictures;
use ave_media::{PixelLayout, RawFrame, VideoFrame};
use wgpu::util::DeviceExt;

use crate::effects::EffectPasses;
use crate::geometry::{Affine, PixelBox, View, fit};
use crate::graphics::{Graphics, place};
use crate::textures::{Uploads, texture};

/// Holds colors outside the normal range and finer steps than 8 bits, so
/// nothing is lost between reading a video and writing one.
pub(crate) const CANVAS: wgpu::TextureFormat = wgpu::TextureFormat::Rgba16Float;

#[derive(Debug)]
pub enum RenderError {
    NoGpu(String),
    /// The GPU stopped responding or ran out of memory.
    Lost(String),
    /// Video is stored with color at half size, which needs even sides.
    OddSize(u32, u32),
    TooLarge(u32, u32),
}

impl fmt::Display for RenderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoGpu(e) => write!(f, "No usable graphics hardware: {e}"),
            Self::Lost(e) => write!(f, "The graphics hardware stopped working: {e}"),
            Self::OddSize(w, h) => write!(f, "Width and height must be even, not {w} x {h}"),
            Self::TooLarge(w, h) => write!(f, "{w} x {h} is too large for this graphics hardware"),
        }
    }
}

impl std::error::Error for RenderError {}

/// Draws frames of one size.
pub struct Renderer {
    device: wgpu::Device,
    queue: wgpu::Queue,
    size: (u32, u32),
    picture: wgpu::RenderPipeline,
    transition: wgpu::RenderPipeline,
    layouts: Layouts,
    uploads: Uploads,
    effects: EffectPasses,
    graphics: Graphics,
    canvas: Surface,
    canvas_input: wgpu::BindGroup,
    /// Made when first needed: a renderer draws either for a file or a screen.
    file: Option<FileOutput>,
    #[cfg(target_os = "macos")]
    screen: Option<crate::screen::ScreenOutput>,
    /// Whole-frame pictures for transitions, reused from frame to frame.
    pairs: Vec<Pair>,
}

/// What it takes to store frames as video files do, and read them back.
struct FileOutput {
    luma: wgpu::RenderPipeline,
    chroma: wgpu::RenderPipeline,
    luma_out: Surface,
    chroma_out: Surface,
    /// Buffers come back here after their frame has been read.
    returned: Receiver<wgpu::Buffer>,
    give_back: Sender<wgpu::Buffer>,
    readback: Readback,
}

struct Layouts {
    shaders: wgpu::ShaderModule,
    uniform: wgpu::BindGroupLayout,
    pair: wgpu::BindGroupLayout,
    single: wgpu::BindGroupLayout,
}

pub(crate) struct Surface {
    texture: wgpu::Texture,
    pub view: wgpu::TextureView,
}

struct Pair {
    from: Surface,
    to: Surface,
    bind_group: wgpu::BindGroup,
}

/// Where each plane sits in the buffer a frame is read through.
#[derive(Clone, Copy)]
struct Readback {
    size: (u32, u32),
    stride: u32,
    bytes: u64,
}

/// Something ready to draw: its uniforms, inputs and the area it covers.
struct Draw<'a> {
    pipeline: &'a wgpu::RenderPipeline,
    uniform: wgpu::BindGroup,
    input: &'a wgpu::BindGroup,
    area: [u32; 4],
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct PictureUniform {
    to_source_x: [f32; 4],
    to_source_y: [f32; 4],
    to_red: [f32; 4],
    to_green: [f32; 4],
    to_blue: [f32; 4],
    footprint: [f32; 2],
    chroma_shift: [f32; 2],
    storage: u32,
    opacity: f32,
    padding: [u32; 2],
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct TransitionUniform {
    size: [f32; 2],
    progress: f32,
    kind: u32,
}

impl Renderer {
    pub fn new(width: u32, height: u32) -> Result<Self, RenderError> {
        check_even(width, height)?;
        let (device, queue) = pollster::block_on(open_gpu())?;
        check_fits(&device, width, height)?;
        let source = concat!(include_str!("cover.wgsl"), include_str!("shaders.wgsl"));
        let layouts = Layouts {
            shaders: device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("shaders"),
                source: wgpu::ShaderSource::Wgsl(source.into()),
            }),
            uniform: uniform_layout(&device),
            pair: textures_layout(&device, 2),
            single: textures_layout(&device, 1),
        };
        let planes = textures_layout(&device, 3);
        let onto_canvas = |entry, input| {
            let over = wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING;
            let inputs = [Some(&layouts.uniform), Some(input)];
            new_pipeline(
                &device,
                &layouts.shaders,
                entry,
                &inputs,
                CANVAS,
                Some(over),
            )
        };
        let size = (width, height);
        let (canvas, canvas_input) = new_canvas(&device, &layouts, size);
        Ok(Self {
            picture: onto_canvas("draw_picture", &planes),
            transition: onto_canvas("draw_transition", &layouts.pair),
            effects: EffectPasses::new(&device, layouts.uniform.clone(), planes.clone()),
            layouts,
            graphics: Graphics::new(planes.clone()),
            uploads: Uploads::new(planes),
            canvas,
            canvas_input,
            file: None,
            #[cfg(target_os = "macos")]
            screen: None,
            pairs: vec![],
            size,
            device,
            queue,
        })
    }

    /// Where graphics find the picture files they show. Without this they are
    /// left out.
    pub fn use_pictures(&mut self, pictures: Pictures) {
        self.graphics.use_pictures(pictures);
    }

    pub fn size(&self) -> (u32, u32) {
        self.size
    }

    /// Changes the size of the frames drawn from now on.
    pub fn resize(&mut self, width: u32, height: u32) -> Result<(), RenderError> {
        if self.size == (width, height) {
            return Ok(());
        }
        check_even(width, height)?;
        check_fits(&self.device, width, height)?;
        self.size = (width, height);
        (self.canvas, self.canvas_input) = new_canvas(&self.device, &self.layouts, self.size);
        self.pairs.clear();
        self.file = None;
        #[cfg(target_os = "macos")]
        {
            self.screen = None;
        }
        Ok(())
    }

    /// Starts drawing a frame for a video file. `frames` gives the decoded
    /// frame for each picture in the plan, or nothing to leave that picture out.
    pub fn draw(
        &mut self,
        plan: &FramePlan,
        frames: &dyn Fn(&Picture) -> Option<Arc<VideoFrame>>,
    ) -> PendingFrame {
        let commands = self.compose(plan, frames);
        let output = self
            .file
            .get_or_insert_with(|| FileOutput::new(&self.device, &self.layouts, self.size));
        let pending = output.finish(&self.device, &self.queue, commands, &self.canvas_input);
        self.recycle();
        pending
    }

    /// Draws a frame for a window, and waits until it can be shown.
    #[cfg(target_os = "macos")]
    pub fn draw_to_screen(
        &mut self,
        plan: &FramePlan,
        frames: &dyn Fn(&Picture) -> Option<Arc<VideoFrame>>,
    ) -> Result<crate::ScreenFrame, RenderError> {
        use crate::screen::ScreenOutput;
        let commands = self.compose(plan, frames);
        if self.screen.is_none() {
            let (shaders, input) = (&self.layouts.shaders, &self.layouts.single);
            let output = ScreenOutput::new(&self.device, shaders, input, self.size)?;
            self.screen = Some(output);
        }
        let output = self.screen.as_mut().expect("just made");
        let shown = output.finish(&self.device, &self.queue, commands, &self.canvas_input);
        self.recycle();
        shown
    }

    /// Draws everything in a plan onto the canvas.
    fn compose(
        &mut self,
        plan: &FramePlan,
        frames: &dyn Fn(&Picture) -> Option<Arc<VideoFrame>>,
    ) -> wgpu::CommandEncoder {
        // Look everything up first, so drawing needs no changes to `self`.
        let mut pairs_needed = 0;
        let decoded: Vec<[Option<Arc<VideoFrame>>; 2]> = plan
            .layers
            .iter()
            .map(|layer| match layer {
                Layer::Picture(picture) => [frames(picture), None],
                Layer::Transition { from, to, .. } => {
                    pairs_needed += 1;
                    [frames(from), frames(to)]
                }
                Layer::Graphic(_) => [None, None],
            })
            .collect();
        for frame in decoded.iter().flatten().flatten() {
            self.uploads.upload(&self.device, &self.queue, frame);
        }
        self.graphics
            .prepare(&self.device, &self.queue, plan, self.size);
        while self.pairs.len() < pairs_needed {
            self.pairs.push(self.new_pair());
        }

        let mut commands = self.device.create_command_encoder(&Default::default());
        // Where each picture is after its effects, if it has any.
        let mut sheets = vec![];
        for (layer, [first, second]) in plan.layers.iter().zip(&decoded) {
            sheets.push(match layer {
                Layer::Picture(picture) => {
                    [self.apply_effects(&mut commands, picture, first), None]
                }
                Layer::Transition { from, to, .. } => [
                    self.apply_effects(&mut commands, from, first),
                    self.apply_effects(&mut commands, to, second),
                ],
                Layer::Graphic(_) => [None, None],
            });
        }

        let mut draws = Vec::new();
        let mut pairs = self.pairs.iter();
        let layers = plan.layers.iter().zip(&decoded).zip(sheets);
        for ((layer, [first, second]), [sheet, next_sheet]) in layers {
            match layer {
                Layer::Picture(picture) => {
                    draws.extend(self.draw_picture(picture, first, sheet));
                }
                Layer::Transition {
                    kind,
                    progress,
                    from,
                    to,
                } => {
                    let pair = pairs.next().expect("counted above");
                    for (surface, picture, frame, sheet) in [
                        (&pair.from, from, first, sheet),
                        (&pair.to, to, second, next_sheet),
                    ] {
                        let draw = self.draw_picture(picture, frame, sheet);
                        paint(&mut commands, surface, draw.as_slice());
                    }
                    draws.push(self.draw_transition(*kind, *progress, pair));
                }
                Layer::Graphic(graphic) => draws.extend(self.draw_graphic(graphic)),
            }
        }
        paint(&mut commands, &self.canvas, &draws);
        drop(draws);

        commands
    }

    fn recycle(&mut self) {
        self.uploads.recycle();
        self.effects.recycle();
        self.graphics.recycle();
    }

    /// Where a picture goes on the canvas, if any of it can be seen.
    fn place(&self, picture: &Picture, frame: &VideoFrame) -> Option<(View, PixelBox, [u32; 4])> {
        let clip = picture.reel();
        let view = View {
            file_rotation: frame.rotation,
            flip_h: clip.flip_h,
            flip_v: clip.flip_v,
            rotation: clip.rotation,
            zoom: picture.zoom_to_draw(),
        };
        let (width, height) = (f64::from(frame.width()), f64::from(frame.height()));
        let shape = view.displayed((width * frame.pixel_aspect(), height));
        let shape = picture.stand_in.as_ref().map_or(shape, |s| s.shape);
        let at = fit(shape, &clip.placement, self.size);
        Some((view, at, at.visible(self.size)?))
    }

    /// Runs a picture through its effects. Returns where the result is, or
    /// nothing if it has no effects to run.
    fn apply_effects(
        &mut self,
        commands: &mut wgpu::CommandEncoder,
        picture: &Picture,
        frame: &Option<Arc<VideoFrame>>,
    ) -> Option<usize> {
        let frame = frame.as_ref()?;
        if picture.active_effects.is_empty() {
            return None;
        }
        self.place(picture, frame)?;
        // The whole picture the right way up, at the size it has in the file.
        let view = View {
            file_rotation: frame.rotation,
            flip_h: false,
            flip_v: false,
            rotation: Rotation::None,
            zoom: ZoomView::NONE,
        };
        let width = f64::from(frame.width()) * frame.pixel_aspect();
        let (width, height) = view.displayed((width, f64::from(frame.height())));
        let most = f64::from(self.device.limits().max_texture_dimension_2d);
        let [width, height] = [width, height].map(|v| v.round().clamp(1.0, most) as u32);
        let whole = PixelBox {
            x: 0,
            y: 0,
            width: width as i32,
            height: height as i32,
        };
        let sheet = self.effects.take(&self.device, (width, height));
        let area = [0, 0, width, height];
        let draw = self.draw_frame(frame, view.canvas_to_source(&whole), 1.0, area);
        paint(commands, self.effects.surface(sheet), &[draw]);
        Some(self.effects.run(&self.device, commands, picture, sheet))
    }

    /// Draws a picture from its video frame, or from the sheet its effects
    /// left it on.
    fn draw_picture(
        &self,
        picture: &Picture,
        frame: &Option<Arc<VideoFrame>>,
        sheet: Option<usize>,
    ) -> Option<Draw<'_>> {
        let frame = frame.as_ref()?;
        let (view, at, area) = self.place(picture, frame)?;
        let opacity = picture.opacity as f32;
        let Some(sheet) = sheet else {
            return Some(self.draw_frame(frame, view.canvas_to_source(&at), opacity, area));
        };
        // It was already turned the right way up.
        let upright = View {
            file_rotation: Rotation::None,
            ..view
        };
        let map = upright.canvas_to_source(&at);
        let size = self.effects.surface(sheet).texture.size();
        let uniform = PictureUniform {
            storage: 3,
            ..PictureUniform::new(&map, (size.width, size.height), opacity)
        };
        Some(Draw {
            pipeline: &self.picture,
            uniform: self.uniform(&uniform),
            input: self.effects.planes(sheet),
            area,
        })
    }

    fn draw_frame(
        &self,
        frame: &Arc<VideoFrame>,
        map: Affine,
        opacity: f32,
        area: [u32; 4],
    ) -> Draw<'_> {
        let colors = color_rows(frame);
        // Color samples line up with even columns, half a brightness pixel in
        // from the left, unless they are centered. Vertically they always are.
        let shift = if frame.has_centered_chroma() {
            0.0
        } else {
            0.25
        };
        let uniform = PictureUniform {
            to_red: colors[0],
            to_green: colors[1],
            to_blue: colors[2],
            chroma_shift: [shift, 0.0],
            storage: match frame.layout() {
                PixelLayout::Planar => 0,
                PixelLayout::SemiPlanar => 1,
                PixelLayout::Rgba => 2,
            },
            ..PictureUniform::new(&map, (frame.width(), frame.height()), opacity)
        };
        Draw {
            pipeline: &self.picture,
            uniform: self.uniform(&uniform),
            input: &self.uploads.get(frame).bind_group,
            area,
        }
    }

    fn draw_graphic(&self, graphic: &Graphic) -> Option<Draw<'_>> {
        let place = place(graphic, self.size)?;
        let (input, size) = self.graphics.sheet(graphic)?;
        let uniform = PictureUniform {
            storage: 4,
            footprint: place.footprint.map(|v| v as f32),
            ..PictureUniform::new(&place.to_sheet, size, graphic.pose.opacity as f32)
        };
        Some(Draw {
            pipeline: &self.picture,
            uniform: self.uniform(&uniform),
            input,
            area: place.area,
        })
    }

    fn draw_transition<'a>(
        &'a self,
        kind: TransitionKind,
        progress: f64,
        pair: &'a Pair,
    ) -> Draw<'a> {
        use TransitionKind::*;
        let kind = match kind {
            Crossfade => 0,
            FadeBlack => 1,
            WipeLeft => 2,
            WipeRight => 3,
            WipeUp => 4,
            WipeDown => 5,
            SlideLeft => 6,
            SlideRight => 7,
            SlideUp => 8,
            SlideDown => 9,
            ZoomIn => 10,
            Push => 11,
        };
        Draw {
            pipeline: &self.transition,
            uniform: self.uniform(&TransitionUniform {
                size: [self.size.0 as f32, self.size.1 as f32],
                progress: progress as f32,
                kind,
            }),
            input: &pair.bind_group,
            area: [0, 0, self.size.0, self.size.1],
        }
    }

    fn uniform<T: bytemuck::Pod>(&self, value: &T) -> wgpu::BindGroup {
        uniform(&self.device, &self.layouts.uniform, value)
    }

    fn new_pair(&self) -> Pair {
        let usage = wgpu::TextureUsages::TEXTURE_BINDING;
        let [from, to] = [(); 2].map(|_| Surface::new(&self.device, self.size, CANVAS, usage));
        Pair {
            bind_group: bind_textures(&self.device, &self.layouts.pair, &[&from.view, &to.view]),
            from,
            to,
        }
    }
}

impl PictureUniform {
    /// For a picture of the given size, as stored.
    fn new(map: &Affine, size: (u32, u32), opacity: f32) -> Self {
        let row = |r: [f64; 3]| [r[0] as f32, r[1] as f32, r[2] as f32, 0.0];
        let covered = |r: [f64; 3], length: u32| (r[0].abs() + r[1].abs()) * f64::from(length);
        Self {
            to_source_x: row(map.a),
            to_source_y: row(map.b),
            footprint: [covered(map.a, size.0) as f32, covered(map.b, size.1) as f32],
            opacity,
            ..bytemuck::Zeroable::zeroed()
        }
    }
}

impl FileOutput {
    fn new(device: &wgpu::Device, layouts: &Layouts, size: (u32, u32)) -> Self {
        let (r8, rg8) = (wgpu::TextureFormat::R8Unorm, wgpu::TextureFormat::Rg8Unorm);
        let from_canvas = |entry, target| {
            let input = [Some(&layouts.single)];
            new_pipeline(device, &layouts.shaders, entry, &input, target, None)
        };
        let readable = wgpu::TextureUsages::COPY_SRC;
        let (give_back, returned) = channel();
        Self {
            luma: from_canvas("write_luma", r8),
            chroma: from_canvas("write_chroma", rg8),
            luma_out: Surface::new(device, size, r8, readable),
            chroma_out: Surface::new(device, (size.0 / 2, size.1 / 2), rg8, readable),
            returned,
            give_back,
            readback: Readback::new(size),
        }
    }

    fn finish(
        &self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        mut commands: wgpu::CommandEncoder,
        canvas: &wgpu::BindGroup,
    ) -> PendingFrame {
        for (pipeline, target) in [
            (&self.luma, &self.luma_out),
            (&self.chroma, &self.chroma_out),
        ] {
            let mut pass = begin(&mut commands, &target.view);
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, canvas, &[]);
            pass.draw(0..3, 0..1);
        }
        let buffer = self.returned.try_recv().unwrap_or_else(|_| {
            device.create_buffer(&wgpu::BufferDescriptor {
                label: None,
                size: self.readback.bytes,
                usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                mapped_at_creation: false,
            })
        });
        for (surface, offset) in [
            (&self.luma_out, 0),
            (&self.chroma_out, self.readback.chroma()),
        ] {
            commands.copy_texture_to_buffer(
                surface.texture.as_image_copy(),
                wgpu::TexelCopyBufferInfo {
                    buffer: &buffer,
                    layout: wgpu::TexelCopyBufferLayout {
                        offset,
                        bytes_per_row: Some(self.readback.stride),
                        rows_per_image: None,
                    },
                },
                surface.texture.size(),
            );
        }
        let submission = queue.submit([commands.finish()]);
        let (done, mapped) = channel();
        buffer.map_async(wgpu::MapMode::Read, .., move |result| {
            let _ = done.send(result);
        });
        PendingFrame {
            device: device.clone(),
            submission,
            mapped,
            buffer,
            give_back: self.give_back.clone(),
            readback: self.readback,
        }
    }
}

/// A frame the GPU is still working on.
pub struct PendingFrame {
    device: wgpu::Device,
    submission: Option<wgpu::SubmissionIndex>,
    mapped: Receiver<Result<(), wgpu::BufferAsyncError>>,
    buffer: wgpu::Buffer,
    give_back: Sender<wgpu::Buffer>,
    readback: Readback,
}

impl PendingFrame {
    /// Waits for the frame and copies it into `out`, which must be `NV12` and
    /// the renderer's size.
    pub fn read_into(self, out: &mut RawFrame) -> Result<(), RenderError> {
        let lost = |e: &dyn fmt::Display| RenderError::Lost(e.to_string());
        self.device
            .poll(wgpu::PollType::Wait {
                submission_index: self.submission,
                timeout: None,
            })
            .map_err(|e| lost(&e))?;
        let mapped = self.mapped.recv().map_err(|e| lost(&e))?;
        mapped.map_err(|e| lost(&e))?;
        {
            let data = self.buffer.get_mapped_range(..).map_err(|e| lost(&e))?;
            let (width, height) = (self.readback.size.0 as usize, self.readback.size.1 as usize);
            let from = self.readback.stride as usize;
            for (plane, offset, rows) in [
                (0, 0, height),
                (1, self.readback.chroma() as usize, height / 2),
            ] {
                let to = out.stride(plane);
                let target = out.data_mut(plane);
                for y in 0..rows {
                    target[y * to..][..width].copy_from_slice(&data[offset + y * from..][..width]);
                }
            }
        }
        self.buffer.unmap();
        // The renderer may already be gone, and then nobody needs it.
        let _ = self.give_back.send(self.buffer);
        Ok(())
    }
}

impl Readback {
    fn new(size: (u32, u32)) -> Self {
        let stride = size.0.next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
        Self {
            size,
            stride,
            bytes: u64::from(stride) * u64::from(size.1) * 3 / 2,
        }
    }

    fn chroma(&self) -> u64 {
        u64::from(self.stride) * u64::from(self.size.1)
    }
}

impl Surface {
    pub fn new(
        device: &wgpu::Device,
        size: (u32, u32),
        format: wgpu::TextureFormat,
        usage: wgpu::TextureUsages,
    ) -> Self {
        let usage = usage | wgpu::TextureUsages::RENDER_ATTACHMENT;
        let texture = texture(device, size, format, usage);
        Self {
            view: texture.create_view(&Default::default()),
            texture,
        }
    }
}

/// Rows that turn stored (y, u, v, 1) values into red, green and blue.
fn color_rows(frame: &VideoFrame) -> [[f32; 4]; 3] {
    let (kr, kb) = if frame.uses_bt601() {
        (0.299, 0.114)
    } else {
        (0.2126, 0.0722)
    };
    let kg = 1.0 - kr - kb;
    let (y_scale, y_offset, c_scale) = if frame.is_full_range() {
        (1.0, 0.0, 1.0)
    } else {
        (255.0 / 219.0, -16.0 / 219.0, 255.0 / 224.0)
    };
    let (red_v, blue_u) = (2.0 * (1.0 - kr) * c_scale, 2.0 * (1.0 - kb) * c_scale);
    let row = |u: f64, v: f64| {
        let offset = y_offset - (u + v) * 128.0 / 255.0;
        [y_scale as f32, u as f32, v as f32, offset as f32]
    };
    [
        row(0.0, red_v),
        row(-blue_u * kb / kg, -red_v * kr / kg),
        row(blue_u, 0.0),
    ]
}

fn check_even(width: u32, height: u32) -> Result<(), RenderError> {
    if !width.is_multiple_of(2) || !height.is_multiple_of(2) || width == 0 || height == 0 {
        return Err(RenderError::OddSize(width, height));
    }
    Ok(())
}

fn check_fits(device: &wgpu::Device, width: u32, height: u32) -> Result<(), RenderError> {
    let limit = device.limits().max_texture_dimension_2d;
    if width > limit || height > limit {
        return Err(RenderError::TooLarge(width, height));
    }
    Ok(())
}

fn new_canvas(
    device: &wgpu::Device,
    layouts: &Layouts,
    size: (u32, u32),
) -> (Surface, wgpu::BindGroup) {
    let canvas = Surface::new(device, size, CANVAS, wgpu::TextureUsages::TEXTURE_BINDING);
    let input = bind_textures(device, &layouts.single, &[&canvas.view]);
    (canvas, input)
}

pub(crate) fn uniform<T: bytemuck::Pod>(
    device: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    value: &T,
) -> wgpu::BindGroup {
    let buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: None,
        contents: bytemuck::bytes_of(value),
        usage: wgpu::BufferUsages::UNIFORM,
    });
    device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: None,
        layout,
        entries: &[wgpu::BindGroupEntry {
            binding: 0,
            resource: buffer.as_entire_binding(),
        }],
    })
}

/// A pipeline that runs the fragment shader `entry` over the whole target.
pub(crate) fn new_pipeline(
    device: &wgpu::Device,
    shaders: &wgpu::ShaderModule,
    entry: &str,
    inputs: &[Option<&wgpu::BindGroupLayout>],
    target: wgpu::TextureFormat,
    blend: Option<wgpu::BlendState>,
) -> wgpu::RenderPipeline {
    let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: None,
        bind_group_layouts: inputs,
        immediate_size: 0,
    });
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some(entry),
        layout: Some(&layout),
        vertex: wgpu::VertexState {
            module: shaders,
            entry_point: Some("cover"),
            compilation_options: Default::default(),
            buffers: &[],
        },
        primitive: Default::default(),
        depth_stencil: None,
        multisample: Default::default(),
        fragment: Some(wgpu::FragmentState {
            module: shaders,
            entry_point: Some(entry),
            compilation_options: Default::default(),
            targets: &[Some(wgpu::ColorTargetState {
                format: target,
                blend,
                write_mask: wgpu::ColorWrites::ALL,
            })],
        }),
        multiview_mask: None,
        cache: None,
    })
}

async fn open_gpu() -> Result<(wgpu::Device, wgpu::Queue), RenderError> {
    let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle());
    let adapter = instance
        .request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            ..Default::default()
        })
        .await
        .map_err(|e| RenderError::NoGpu(e.to_string()))?;
    let descriptor = wgpu::DeviceDescriptor {
        required_limits: wgpu::Limits::default().using_resolution(adapter.limits()),
        ..Default::default()
    };
    adapter
        .request_device(&descriptor)
        .await
        .map_err(|e| RenderError::NoGpu(e.to_string()))
}

fn uniform_layout(device: &wgpu::Device) -> wgpu::BindGroupLayout {
    device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: None,
        entries: &[wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        }],
    })
}

fn textures_layout(device: &wgpu::Device, count: u32) -> wgpu::BindGroupLayout {
    let entries: Vec<_> = (0..count)
        .map(|binding| wgpu::BindGroupLayoutEntry {
            binding,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: false },
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        })
        .collect();
    device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: None,
        entries: &entries,
    })
}

pub(crate) fn bind_textures(
    device: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    views: &[&wgpu::TextureView],
) -> wgpu::BindGroup {
    let entries: Vec<_> = (0..)
        .zip(views)
        .map(|(binding, view)| wgpu::BindGroupEntry {
            binding,
            resource: wgpu::BindingResource::TextureView(view),
        })
        .collect();
    device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: None,
        layout,
        entries: &entries,
    })
}

/// Starts drawing on a cleared surface.
pub(crate) fn begin<'a>(
    commands: &'a mut wgpu::CommandEncoder,
    target: &wgpu::TextureView,
) -> wgpu::RenderPass<'a> {
    commands.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: None,
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: target,
            depth_slice: None,
            resolve_target: None,
            ops: wgpu::Operations {
                load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                store: wgpu::StoreOp::Store,
            },
        })],
        depth_stencil_attachment: None,
        timestamp_writes: None,
        occlusion_query_set: None,
        multiview_mask: None,
    })
}

fn paint(commands: &mut wgpu::CommandEncoder, target: &Surface, draws: &[Draw]) {
    let mut pass = begin(commands, &target.view);
    for draw in draws {
        let [x, y, width, height] = draw.area;
        pass.set_scissor_rect(x, y, width, height);
        pass.set_pipeline(draw.pipeline);
        pass.set_bind_group(0, &draw.uniform, &[]);
        pass.set_bind_group(1, draw.input, &[]);
        pass.draw(0..3, 0..1);
    }
}
