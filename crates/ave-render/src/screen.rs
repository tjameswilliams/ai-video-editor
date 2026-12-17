//! Frames a macOS window can show without copying them.

use std::collections::HashMap;
use std::ptr::{NonNull, null_mut};

use objc2_core_foundation::{CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferGetBaseAddressOfPlane, CVPixelBufferGetBytesPerRowOfPlane,
    CVPixelBufferGetHeight, CVPixelBufferGetHeightOfPlane, CVPixelBufferGetIOSurface,
    CVPixelBufferGetWidth, CVPixelBufferGetWidthOfPlane, CVPixelBufferLockBaseAddress,
    CVPixelBufferLockFlags, CVPixelBufferPool, CVPixelBufferUnlockBaseAddress,
    kCVPixelBufferHeightKey, kCVPixelBufferIOSurfacePropertiesKey,
    kCVPixelBufferMetalCompatibilityKey, kCVPixelBufferPixelFormatTypeKey, kCVPixelBufferWidthKey,
    kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
};
use objc2_io_surface::IOSurfaceRef;
use objc2_metal::{
    MTLDevice, MTLPixelFormat, MTLStorageMode, MTLTextureDescriptor, MTLTextureType,
    MTLTextureUsage,
};
use wgpu::hal::{CopyExtent, api::Metal, metal};

use crate::renderer::{RenderError, begin, new_pipeline};

/// A finished frame in memory shared with the window system. Its colors are
/// made for the toolkit's Display P3 windows.
#[derive(Clone)]
pub struct ScreenFrame(CFRetained<CVPixelBuffer>);

// SAFETY: pixel buffers may be used and released on any thread. Nothing writes
// to this one until the last holder has released it.
unsafe impl Send for ScreenFrame {}
unsafe impl Sync for ScreenFrame {}

impl ScreenFrame {
    pub fn buffer(&self) -> &CFRetained<CVPixelBuffer> {
        &self.0
    }

    pub fn size(&self) -> (usize, usize) {
        (
            CVPixelBufferGetWidth(&self.0),
            CVPixelBufferGetHeight(&self.0),
        )
    }

    /// The brightness and two color values shown at a pixel. Slow, for tests.
    pub fn values_at(&self, x: usize, y: usize) -> [u8; 3] {
        let read_only = CVPixelBufferLockFlags::ReadOnly;
        // SAFETY: the memory stays locked while it is read, inside its bounds.
        unsafe {
            CVPixelBufferLockBaseAddress(&self.0, read_only);
            let at = |plane, column, row| {
                let (width, height) = (
                    CVPixelBufferGetWidthOfPlane(&self.0, plane),
                    CVPixelBufferGetHeightOfPlane(&self.0, plane),
                );
                assert!(column < width * (plane + 1) && row < height);
                let base = CVPixelBufferGetBaseAddressOfPlane(&self.0, plane).cast::<u8>();
                let stride = CVPixelBufferGetBytesPerRowOfPlane(&self.0, plane);
                *base.add(row * stride + column)
            };
            let (u, v) = (x / 2 * 2, y / 2);
            let values = [at(0, x, y), at(1, u, v), at(1, u + 1, v)];
            CVPixelBufferUnlockBaseAddress(&self.0, read_only);
            values
        }
    }
}

pub(crate) struct ScreenOutput {
    luma: wgpu::RenderPipeline,
    chroma: wgpu::RenderPipeline,
    size: (u32, u32),
    /// Hands out a buffer again only once the window no longer shows it.
    pool: Pool,
    /// What to draw on for each buffer, by the number macOS gives its memory.
    targets: HashMap<u32, [wgpu::TextureView; 2]>,
}

struct Pool(CFRetained<CVPixelBufferPool>);
// SAFETY: CoreVideo pools are thread safe.
unsafe impl Send for Pool {}

impl ScreenOutput {
    pub fn new(
        device: &wgpu::Device,
        shaders: &wgpu::ShaderModule,
        canvas: &wgpu::BindGroupLayout,
        size: (u32, u32),
    ) -> Result<Self, RenderError> {
        let from_canvas =
            |entry, target| new_pipeline(device, shaders, entry, &[Some(canvas)], target, None);
        Ok(Self {
            luma: from_canvas("screen_luma", wgpu::TextureFormat::R8Unorm),
            chroma: from_canvas("screen_chroma", wgpu::TextureFormat::Rg8Unorm),
            pool: new_pool(size)?,
            size,
            targets: HashMap::new(),
        })
    }

    pub fn finish(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        mut commands: wgpu::CommandEncoder,
        canvas: &wgpu::BindGroup,
    ) -> Result<ScreenFrame, RenderError> {
        let mut buffer = null_mut();
        // SAFETY: the pool is valid and the result pointer writable.
        let status = unsafe {
            CVPixelBufferPool::create_pixel_buffer(None, &self.pool.0, NonNull::from(&mut buffer))
        };
        let buffer = NonNull::new(buffer).ok_or_else(|| lost("no screen buffer", status))?;
        // SAFETY: a successful call hands over ownership.
        let buffer = unsafe { CFRetained::from_raw(buffer) };
        let surface =
            CVPixelBufferGetIOSurface(Some(&buffer)).ok_or_else(|| lost("no shared memory", 0))?;

        let id = surface.id();
        if !self.targets.contains_key(&id) {
            let (width, height) = self.size;
            let luma = plane(device, &surface, 0, (width, height))?;
            let chroma = plane(device, &surface, 1, (width / 2, height / 2))?;
            self.targets.insert(id, [luma, chroma]);
        }
        for (pipeline, target) in [&self.luma, &self.chroma]
            .into_iter()
            .zip(&self.targets[&id])
        {
            let mut pass = begin(&mut commands, target);
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, canvas, &[]);
            pass.draw(0..3, 0..1);
        }
        let submission = queue.submit([commands.finish()]);
        // The window draws with a queue of its own, which does not wait for this one.
        device
            .poll(wgpu::PollType::Wait {
                submission_index: submission,
                timeout: None,
            })
            .map_err(|e| RenderError::Lost(e.to_string()))?;
        Ok(ScreenFrame(buffer))
    }
}

fn lost(what: &str, status: i32) -> RenderError {
    RenderError::Lost(format!("{what} ({status})"))
}

fn new_pool((width, height): (u32, u32)) -> Result<Pool, RenderError> {
    let format = CFNumber::new_i32(kCVPixelFormatType_420YpCbCr8BiPlanarFullRange as i32);
    let (width, height) = (
        CFNumber::new_i32(width as i32),
        CFNumber::new_i32(height as i32),
    );
    let shared = CFDictionary::<CFString, CFType>::empty();
    // SAFETY: these are constant strings.
    let keys: [&CFString; 5] = unsafe {
        [
            kCVPixelBufferPixelFormatTypeKey,
            kCVPixelBufferWidthKey,
            kCVPixelBufferHeightKey,
            kCVPixelBufferMetalCompatibilityKey,
            kCVPixelBufferIOSurfacePropertiesKey,
        ]
    };
    let values: [&CFType; 5] = [
        format.as_ref(),
        width.as_ref(),
        height.as_ref(),
        CFBoolean::new(true).as_ref(),
        shared.as_ref(),
    ];
    let attributes = CFDictionary::from_slices(&keys, &values);
    let mut pool = null_mut();
    // SAFETY: the attributes have the types CoreVideo documents for these keys.
    let status = unsafe {
        CVPixelBufferPool::create(
            None,
            None,
            Some(attributes.as_opaque()),
            NonNull::from(&mut pool),
        )
    };
    let pool = NonNull::new(pool).ok_or_else(|| lost("no screen buffers", status))?;
    // SAFETY: a successful call hands over ownership.
    Ok(Pool(unsafe { CFRetained::from_raw(pool) }))
}

/// One plane of a shared buffer as something to draw on.
fn plane(
    device: &wgpu::Device,
    surface: &IOSurfaceRef,
    index: usize,
    (width, height): (u32, u32),
) -> Result<wgpu::TextureView, RenderError> {
    let (format, raw_format) = match index {
        0 => (wgpu::TextureFormat::R8Unorm, MTLPixelFormat::R8Unorm),
        _ => (wgpu::TextureFormat::Rg8Unorm, MTLPixelFormat::RG8Unorm),
    };
    // SAFETY: the descriptor matches the plane, and the texture keeps the
    // shared memory alive.
    let texture = unsafe {
        let descriptor =
            MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
                raw_format,
                width as usize,
                height as usize,
                false,
            );
        descriptor.setUsage(MTLTextureUsage::RenderTarget);
        descriptor.setStorageMode(MTLStorageMode::Shared);
        let hal = device
            .as_hal::<Metal>()
            .ok_or_else(|| lost("not a Metal device", 0))?;
        let raw = hal
            .raw_device()
            .newTextureWithDescriptor_iosurface_plane(&descriptor, surface, index)
            .ok_or_else(|| lost("no screen texture", 0))?;
        let copy_size = CopyExtent {
            width,
            height,
            depth: 1,
        };
        metal::Device::texture_from_raw(raw, format, MTLTextureType::Type2D, 1, 1, copy_size, None)
    };
    let descriptor = wgpu::TextureDescriptor {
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
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
        view_formats: &[],
        texture_binding_view_dimension: None,
    };
    // SAFETY: the texture was made on this device with this description.
    let texture = unsafe {
        device.create_texture_from_hal::<Metal>(
            texture,
            &descriptor,
            wgpu::wgt::TextureUses::UNINITIALIZED,
            true,
        )
    };
    Ok(texture.create_view(&Default::default()))
}
