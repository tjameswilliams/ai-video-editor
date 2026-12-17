//! Moving decoded frames onto the GPU, reusing textures between frames.

use std::collections::HashMap;
use std::sync::Arc;

use ave_media::{PixelLayout, VideoFrame};

type Shape = (PixelLayout, u32, u32);

pub(crate) struct GpuPicture {
    planes: Vec<wgpu::Texture>,
    pub bind_group: wgpu::BindGroup,
}

struct Entry {
    /// Keeps the frame alive, so its address cannot be reused by another.
    frame: Arc<VideoFrame>,
    picture: GpuPicture,
    used: bool,
}

pub(crate) struct Uploads {
    layout: wgpu::BindGroupLayout,
    current: HashMap<*const VideoFrame, Entry>,
    spare: HashMap<Shape, Vec<GpuPicture>>,
}

// SAFETY: the pointers are only compared, never followed.
unsafe impl Send for Uploads {}

impl Uploads {
    pub fn new(layout: wgpu::BindGroupLayout) -> Self {
        Self {
            layout,
            current: HashMap::new(),
            spare: HashMap::new(),
        }
    }

    /// Sends a frame to the GPU unless it is still there from last time.
    pub fn upload(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, frame: &Arc<VideoFrame>) {
        let key = Arc::as_ptr(frame);
        if let Some(entry) = self.current.get_mut(&key) {
            entry.used = true;
            return;
        }
        let shape = (frame.layout(), frame.width(), frame.height());
        let spare = self.spare.get_mut(&shape).and_then(Vec::pop);
        let picture = spare.unwrap_or_else(|| new_picture(device, &self.layout, shape));
        for i in 0..picture.planes.len() {
            let (data, stride) = frame.plane(i);
            write(queue, &picture, i, data, stride as u32);
        }
        self.current.insert(
            key,
            Entry {
                frame: frame.clone(),
                picture,
                used: true,
            },
        );
    }

    /// A frame sent with [`Uploads::upload`] since the last [`Uploads::recycle`].
    pub fn get(&self, frame: &Arc<VideoFrame>) -> &GpuPicture {
        &self.current[&Arc::as_ptr(frame)].picture
    }

    /// Frees the textures of frames not used since the last call.
    pub fn recycle(&mut self) {
        let mut in_use = 0;
        let unused = self.current.extract_if(|_, entry| !entry.used);
        for (_, entry) in unused {
            let shape = (
                entry.frame.layout(),
                entry.frame.width(),
                entry.frame.height(),
            );
            self.spare.entry(shape).or_default().push(entry.picture);
        }
        for entry in self.current.values_mut() {
            entry.used = false;
            in_use += 1;
        }
        // Sizes no longer on screen would otherwise pile up.
        let limit = in_use + 2;
        while self.spare.values().map(Vec::len).sum::<usize>() > limit {
            let largest = self.spare.values_mut().max_by_key(|v| v.len());
            largest.expect("there are some").pop();
        }
        self.spare.retain(|_, v| !v.is_empty());
    }
}

/// Fills one plane. `stride` is the number of bytes from one row to the next.
pub(crate) fn write(
    queue: &wgpu::Queue,
    picture: &GpuPicture,
    plane: usize,
    data: &[u8],
    stride: u32,
) {
    let texture = &picture.planes[plane];
    queue.write_texture(
        texture.as_image_copy(),
        data,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(stride),
            rows_per_image: None,
        },
        texture.size(),
    );
}

pub(crate) fn new_picture(
    device: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    (pixels, width, height): Shape,
) -> GpuPicture {
    use wgpu::TextureFormat::{R8Unorm, Rg8Unorm, Rgba8Unorm};
    let half = (width.div_ceil(2), height.div_ceil(2));
    let planes: Vec<_> = match pixels {
        PixelLayout::Planar => vec![(R8Unorm, (width, height)), (R8Unorm, half), (R8Unorm, half)],
        PixelLayout::SemiPlanar => vec![(R8Unorm, (width, height)), (Rg8Unorm, half)],
        PixelLayout::Rgba => vec![(Rgba8Unorm, (width, height))],
    }
    .into_iter()
    .map(|(format, size)| {
        let usage = wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST;
        texture(device, size, format, usage)
    })
    .collect();
    let views: Vec<_> = planes
        .iter()
        .map(|t| t.create_view(&Default::default()))
        .collect();
    // Layouts with fewer planes repeat the last one, which is never read.
    let entries = [0, 1, 2].map(|i| wgpu::BindGroupEntry {
        binding: i,
        resource: wgpu::BindingResource::TextureView(&views[(i as usize).min(views.len() - 1)]),
    });
    let bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: None,
        layout,
        entries: &entries,
    });
    GpuPicture { planes, bind_group }
}

pub(crate) fn texture(
    device: &wgpu::Device,
    (width, height): (u32, u32),
    format: wgpu::TextureFormat,
    usage: wgpu::TextureUsages,
) -> wgpu::Texture {
    device.create_texture(&wgpu::TextureDescriptor {
        label: None,
        size: wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format,
        usage,
        view_formats: &[],
        texture_binding_view_dimension: None,
    })
}
