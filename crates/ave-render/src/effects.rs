//! Runs a picture through its effects, one after the other.

use std::collections::HashMap;

use ave_core::effects::{BackdropMode, EffectKind, RegionMode, Rgb};
use ave_core::plan::Picture;

use crate::renderer::{CANVAS, Surface, begin, bind_textures, new_pipeline, uniform};

pub(crate) struct EffectPasses {
    shaders: wgpu::ShaderModule,
    uniform: wgpu::BindGroupLayout,
    input: wgpu::BindGroupLayout,
    /// What the renderer draws pictures from.
    planes: wgpu::BindGroupLayout,
    smooth: wgpu::Sampler,
    /// Made when an effect is first used.
    pipelines: HashMap<EffectKind, wgpu::RenderPipeline>,
    sheets: Vec<Sheet>,
}

/// A picture between two effects, or after the last.
struct Sheet {
    size: (u32, u32),
    surface: Surface,
    input: wgpu::BindGroup,
    planes: wgpu::BindGroup,
    /// Holds something this frame still needs.
    taken: bool,
    /// Was needed for this frame.
    used: bool,
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
struct EffectUniform {
    size: [f32; 2],
    time: f32,
    seed: f32,
    blend: f32,
    /// Counts the passes of effects that need more than one.
    pass: f32,
    padding: [f32; 2],
    settings: [f32; 8],
}

impl EffectPasses {
    pub fn new(
        device: &wgpu::Device,
        uniform: wgpu::BindGroupLayout,
        planes: wgpu::BindGroupLayout,
    ) -> Self {
        let source = concat!(include_str!("cover.wgsl"), include_str!("effects.wgsl"));
        let entry = |binding, ty| wgpu::BindGroupLayoutEntry {
            binding,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty,
            count: None,
        };
        let picture = wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable: true },
            view_dimension: wgpu::TextureViewDimension::D2,
            multisampled: false,
        };
        let sampler = wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering);
        Self {
            shaders: device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("effects"),
                source: wgpu::ShaderSource::Wgsl(source.into()),
            }),
            uniform,
            input: device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: None,
                entries: &[entry(0, picture), entry(1, sampler)],
            }),
            planes,
            smooth: device.create_sampler(&wgpu::SamplerDescriptor {
                mag_filter: wgpu::FilterMode::Linear,
                min_filter: wgpu::FilterMode::Linear,
                ..Default::default()
            }),
            pipelines: HashMap::new(),
            sheets: vec![],
        }
    }

    /// Finds room for a picture of this size until the frame is done.
    pub fn take(&mut self, device: &wgpu::Device, size: (u32, u32)) -> usize {
        let free = |s: &Sheet| !s.taken && s.size == size;
        let index = self.sheets.iter().position(free).unwrap_or_else(|| {
            let sheet = self.new_sheet(device, size);
            self.sheets.push(sheet);
            self.sheets.len() - 1
        });
        let sheet = &mut self.sheets[index];
        (sheet.taken, sheet.used) = (true, true);
        index
    }

    pub fn surface(&self, sheet: usize) -> &Surface {
        &self.sheets[sheet].surface
    }

    /// To draw a finished picture from, like the planes of a video frame.
    pub fn planes(&self, sheet: usize) -> &wgpu::BindGroup {
        &self.sheets[sheet].planes
    }

    /// Applies a picture's effects to what is on `sheet`. Returns where the
    /// result is.
    pub fn run(
        &mut self,
        device: &wgpu::Device,
        commands: &mut wgpu::CommandEncoder,
        picture: &Picture,
        mut sheet: usize,
    ) -> usize {
        let size = self.sheets[sheet].size;
        let effects = picture.active_effects.iter();
        let passes = effects.flat_map(|&(kind, strength)| {
            (0..passes_of(picture, kind)).map(move |pass| (kind, strength, pass))
        });
        for (kind, strength, number) in passes {
            let values = effect_uniform(picture, kind, strength, number, size);
            let values = uniform(device, &self.uniform, &values);
            let target = self.take(device, size);
            let pipeline = self.pipelines.entry(kind).or_insert_with(|| {
                let inputs = [Some(&self.uniform), Some(&self.input)];
                new_pipeline(device, &self.shaders, entry(kind), &inputs, CANVAS, None)
            });
            let mut pass = begin(commands, &self.sheets[target].surface.view);
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &values, &[]);
            pass.set_bind_group(1, &self.sheets[sheet].input, &[]);
            pass.draw(0..3, 0..1);
            drop(pass);
            self.sheets[sheet].taken = false;
            sheet = target;
        }
        sheet
    }

    /// Frees what the last frame did not need. These are as large as the
    /// source pictures.
    pub fn recycle(&mut self) {
        self.sheets.retain(|s| s.used);
        for sheet in &mut self.sheets {
            (sheet.taken, sheet.used) = (false, false);
        }
    }

    fn new_sheet(&self, device: &wgpu::Device, size: (u32, u32)) -> Sheet {
        let surface = Surface::new(device, size, CANVAS, wgpu::TextureUsages::TEXTURE_BINDING);
        let view = &surface.view;
        let input = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &self.input,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(&self.smooth),
                },
            ],
        });
        Sheet {
            size,
            input,
            planes: bind_textures(device, &self.planes, &[view; 3]),
            surface,
            taken: false,
            used: false,
        }
    }
}

/// The name of an effect's shader.
fn entry(kind: EffectKind) -> &'static str {
    match kind {
        EffectKind::ColorCorrection => "color_correction",
        EffectKind::Look => "look",
        EffectKind::Duotone => "duotone",
        EffectKind::Posterize => "posterize",
        EffectKind::Halftone => "halftone",
        EffectKind::Region => "region",
        EffectKind::Compression => "compression",
        EffectKind::Glitch => "glitch",
        EffectKind::ChromaticAberration => "chromatic_aberration",
        EffectKind::Vhs => "vhs",
        EffectKind::Film => "film",
        EffectKind::Crt => "crt",
        EffectKind::Motion => "motion",
        EffectKind::Backdrop => "backdrop",
        EffectKind::Letterbox => "letterbox",
        EffectKind::ChromaKey => "chroma_key",
    }
}

/// A wide blur goes sideways first and then up and down, which is far less work
/// than both at once.
fn passes_of(picture: &Picture, kind: EffectKind) -> u8 {
    let blurs = picture.effects.backdrop.params.mode == BackdropMode::Blur;
    if kind == EffectKind::Backdrop && blurs {
        2
    } else {
        1
    }
}

fn effect_uniform(
    picture: &Picture,
    kind: EffectKind,
    strength: f64,
    pass: u8,
    size: (u32, u32),
) -> EffectUniform {
    /// Keeps a time on a step from falling just before it.
    const ROUNDING: f64 = 1e-6;
    let strength = strength as f32;
    // Blending a picture with a moved copy of itself would show both, so
    // effects that move things get weaker instead.
    let weakens = matches!(
        kind,
        EffectKind::ChromaticAberration
            | EffectKind::Vhs
            | EffectKind::Glitch
            | EffectKind::Motion
            | EffectKind::Compression
            | EffectKind::Backdrop
    );
    let (amount, blend) = if weakens {
        (strength, 1.0)
    } else {
        (1.0, strength)
    };
    let size = [size.0 as f32, size.1 as f32];
    EffectUniform {
        size,
        time: picture.effect_time as f32,
        seed: (picture.effect_time * 30.0 + ROUNDING).floor() as f32,
        blend,
        pass: f32::from(pass),
        padding: [0.0; 2],
        settings: settings(picture, kind, amount, size),
    }
}

/// An effect's settings as its shader reads them.
fn settings(picture: &Picture, kind: EffectKind, amount: f32, size: [f32; 2]) -> [f32; 8] {
    let effects = &*picture.effects;
    let [width, height] = size;
    let mut out = [0.0; 8];
    let mut put = |values: &[f32]| out[..values.len()].copy_from_slice(values);
    match kind {
        EffectKind::ColorCorrection => {
            let p = effects.color_correction.params;
            put(&[
                p.exposure,
                p.contrast,
                p.saturation,
                p.temperature,
                p.tint,
                p.vignette,
            ]);
        }
        EffectKind::Look => {
            let p = effects.look.params;
            put(&[p.preset as u32 as f32, p.strength]);
        }
        EffectKind::Duotone => {
            let p = effects.duotone.params;
            let ([r, g, b], [x, y, z]) = (unit(p.shadow), unit(p.highlight));
            put(&[r, g, b, 0.0, x, y, z]);
        }
        EffectKind::Posterize => put(&[f32::from(effects.posterize.params.levels)]),
        EffectKind::Halftone => {
            let p = effects.halftone.params;
            put(&[(height / 90.0 * (0.5 + p.size * 1.5)).max(3.0)]);
        }
        EffectKind::Region => {
            let p = effects.region.params;
            let (left, right) = (p.x / 100.0, (p.x + p.width) / 100.0);
            let (top, bottom) = (1.0 - p.y / 100.0, 1.0 - (p.y + p.height) / 100.0);
            let pixelate = f32::from(p.mode == RegionMode::Pixelate);
            put(&[left, bottom, right, top, p.amount, pixelate]);
        }
        EffectKind::Compression => {
            let p = effects.compression.params;
            // Blocks grow with the picture, so it looks as bad at any size.
            let block = (4.0 + p.block_size * 20.0) * height / 540.0;
            put(&[p.amount * amount, block.max(2.0)]);
        }
        EffectKind::Glitch => {
            let p = effects.glitch.params;
            put(&[p.amount * amount, p.blocks * amount]);
        }
        EffectKind::ChromaticAberration => {
            /// At full strength, as a share of the picture's width.
            const FURTHEST: f32 = 0.02;
            let p = effects.chromatic_aberration.params;
            let length = p.amount * amount * FURTHEST;
            let (y, x) = p.angle.to_radians().sin_cos();
            put(&[x * length, y * length * width / height]);
        }
        EffectKind::Vhs => {
            let p = effects.vhs.params;
            put(&[p.grain * amount, p.bleed * amount, p.tracking * amount]);
        }
        EffectKind::Film => {
            let p = effects.film.params;
            put(&[p.sepia, p.scratches, p.flicker, p.jitter]);
        }
        EffectKind::Crt => {
            let p = effects.crt.params;
            put(&[p.intensity, p.tint]);
        }
        EffectKind::Motion => {
            let p = effects.motion.params;
            put(&[
                p.shake * amount,
                p.shake_speed,
                p.pulse * amount,
                p.pulse_rate,
            ]);
        }
        EffectKind::Backdrop => {
            /// How far the strongest blur reaches, in a picture of 1080 lines.
            const WIDEST: f32 = 16.0;
            let p = effects.backdrop.params;
            let [r, g, b] = unit(p.color);
            let amount = p.amount * amount;
            let reach = WIDEST * amount * width.min(height) / 1080.0;
            put(&[p.mode as u32 as f32, amount, reach, 0.0, r, g, b]);
        }
        EffectKind::Letterbox => put(&[effects.letterbox.params.ratio]),
        EffectKind::ChromaKey => {
            let p = effects.chroma_key.params;
            let [r, g, b] = unit(p.color);
            put(&[r, g, b, 0.0, p.similarity, p.blend]);
        }
    }
    out
}

fn unit(color: Rgb) -> [f32; 3] {
    [color.0, color.1, color.2].map(|c| f32::from(c) / 255.0)
}
