//! Cameras and microphones through AVFoundation.

use std::ffi::c_void;
use std::panic::AssertUnwindSafe;
use std::ptr::{NonNull, null_mut};
use std::sync::Arc;
use std::sync::mpsc::channel;

use ave_core::model::Rotation;
use ave_core::time::FrameRate;
use ave_media::{CameraPicture, SAMPLE_RATE, Sample, upright};
use block2::RcBlock;
use dispatch2::{DispatchQueue, DispatchRetained};
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::{AnyObject, Bool, ProtocolObject};
use objc2::{AnyThread, DefinedClass, define_class, exception, msg_send};
use objc2_av_foundation::{
    AVAuthorizationStatus, AVCaptureAudioDataOutput, AVCaptureAudioDataOutputSampleBufferDelegate,
    AVCaptureConnection, AVCaptureDevice, AVCaptureDeviceFormat, AVCaptureDeviceInput,
    AVCaptureOutput, AVCaptureSession, AVCaptureVideoDataOutput,
    AVCaptureVideoDataOutputSampleBufferDelegate, AVFrameRateRange, AVMediaType, AVMediaTypeAudio,
    AVMediaTypeVideo,
};
use objc2_avf_audio::{
    AVFormatIDKey, AVLinearPCMBitDepthKey, AVLinearPCMIsBigEndianKey, AVLinearPCMIsFloatKey,
    AVLinearPCMIsNonInterleaved, AVSampleRateKey,
};
use objc2_core_audio_types::kAudioFormatLinearPCM;
use objc2_core_foundation::{CFRetained, CFString};
use objc2_core_media::{
    CMAudioFormatDescriptionGetStreamBasicDescription, CMClock, CMSampleBuffer, CMTime,
    CMVideoFormatDescriptionGetDimensions,
};
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferGetBaseAddressOfPlane, CVPixelBufferGetBytesPerRowOfPlane,
    CVPixelBufferGetHeight, CVPixelBufferGetHeightOfPlane, CVPixelBufferGetPixelFormatType,
    CVPixelBufferGetWidth, CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags,
    CVPixelBufferUnlockBaseAddress, kCVImageBufferYCbCrMatrix_ITU_R_601_4,
    kCVImageBufferYCbCrMatrixKey, kCVPixelBufferPixelFormatTypeKey,
    kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
};
use objc2_foundation::{NSDictionary, NSNumber, NSObject, NSObjectProtocol, NSString};

use crate::{Device, Equipment, Feed, Kind, Running, Wish};

/// Slower than this is not video.
const SLOWEST: f64 = 23.9;
const NV12: u32 = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;

pub struct Mac;

impl Equipment for Mac {
    fn devices(&self, kind: Kind) -> Vec<Device> {
        // The newer way to ask needs to be told about every kind of device there
        // is. This one finds all, also phones that are used as a camera.
        #[allow(deprecated)]
        // SAFETY: an ordinary call with a constant of the system.
        let found = unsafe { AVCaptureDevice::devicesWithMediaType(media_type(kind)) };
        let describe = |device: Retained<AVCaptureDevice>| {
            // SAFETY: these only read what the device is.
            let (id, name) = unsafe { (device.uniqueID(), device.localizedName()) };
            let sizes = match kind {
                Kind::Camera => sizes(&device),
                Kind::Microphone => vec![],
            };
            Device {
                id: id.to_string(),
                name: name.to_string(),
                sizes,
            }
        };
        autoreleasepool(|_| {
            let mut devices: Vec<_> = found.iter().map(describe).collect();
            // What people chose in the settings of the system comes first.
            // SAFETY: an ordinary lookup.
            let usual = unsafe { AVCaptureDevice::defaultDeviceWithMediaType(media_type(kind)) };
            // SAFETY: this only reads.
            let usual = usual.map(|device| unsafe { device.uniqueID() }.to_string());
            devices.sort_by_key(|device| Some(&device.id) != usual.as_ref());
            devices
        })
    }

    fn may_use(&self, kind: Kind) -> bool {
        let media = media_type(kind);
        // SAFETY: the media types are the two this works for.
        let status = unsafe { AVCaptureDevice::authorizationStatusForMediaType(media) };
        if status != AVAuthorizationStatus::NotDetermined {
            return status == AVAuthorizationStatus::Authorized;
        }
        let (answer, answered) = channel();
        let answer = RcBlock::new(move |granted: Bool| {
            let _ = answer.send(granted.as_bool());
        });
        // SAFETY: the block may be called from any thread, as it only sends.
        unsafe { AVCaptureDevice::requestAccessForMediaType_completionHandler(media, &answer) };
        answered.recv().unwrap_or(false)
    }

    fn open(&self, wish: &Wish, feed: Arc<dyn Feed>) -> Result<Box<dyn Running>, String> {
        // AVFoundation throws when a device changes its mind about what it can.
        let opened = exception::catch(AssertUnwindSafe(|| {
            autoreleasepool(|_| On::open(wish, feed))
        }));
        match opened {
            Ok(Ok(on)) => Ok(Box::new(on)),
            Ok(Err(problem)) => Err(problem),
            Err(thrown) => Err(match thrown {
                Some(thrown) => format!("The recording could not start: {thrown}"),
                None => "The recording could not start".into(),
            }),
        }
    }
}

fn media_type(kind: Kind) -> &'static AVMediaType {
    // SAFETY: constants that are there on every Mac.
    let media = unsafe {
        match kind {
            Kind::Camera => AVMediaTypeVideo,
            Kind::Microphone => AVMediaTypeAudio,
        }
    };
    media.expect("AVFoundation is linked")
}

fn size(format: &AVCaptureDeviceFormat) -> (u32, u32) {
    // SAFETY: the formats of cameras describe video.
    let size = unsafe { CMVideoFormatDescriptionGetDimensions(&format.formatDescription()) };
    (size.width.max(0) as u32, size.height.max(0) as u32)
}

fn rates(format: &AVCaptureDeviceFormat) -> Vec<Retained<AVFrameRateRange>> {
    // SAFETY: this only reads.
    unsafe { format.videoSupportedFrameRateRanges() }.to_vec()
}

fn fastest(format: &AVCaptureDeviceFormat) -> f64 {
    let rates = rates(format);
    // SAFETY: this only reads.
    let fastest = rates.iter().map(|r| unsafe { r.maxFrameRate() });
    fastest.fold(0.0, f64::max)
}

/// The sizes a camera can give at the pace of video, largest first.
fn sizes(camera: &AVCaptureDevice) -> Vec<(u32, u32)> {
    // SAFETY: this only reads.
    let formats = unsafe { camera.formats() }.to_vec();
    let fast = formats.iter().filter(|f| fastest(f) > SLOWEST);
    let mut sizes: Vec<_> = fast.map(|f| size(f)).collect();
    if sizes.is_empty() {
        sizes = formats.iter().map(|f| size(f)).collect();
    }
    sizes.sort_by_key(|&(width, height)| std::cmp::Reverse((width * height, width)));
    sizes.dedup();
    sizes
}

/// The format of a camera for a size and pace, and how long a picture lasts.
fn format(
    camera: &AVCaptureDevice,
    wanted: (u32, u32),
    rate: f64,
) -> Option<(Retained<AVCaptureDeviceFormat>, CMTime)> {
    // SAFETY: this only reads.
    let formats = unsafe { camera.formats() }.to_vec();
    let mut best: Option<(f64, _, _)> = None;
    for format in formats.into_iter().filter(|f| size(f) == wanted) {
        for range in rates(&format) {
            // SAFETY: this only reads.
            let (slowest, fastest) = unsafe { (range.minFrameRate(), range.maxFrameRate()) };
            let off = rate - rate.clamp(slowest, fastest);
            // Cameras name their own limits a little differently, such as
            // 30.00003, and refuse what is past them by a hair.
            let is_inside = rate > slowest + 0.01 && rate < fastest - 0.01;
            let exact = FrameRate::new(rate);
            // SAFETY: making a time cannot go wrong.
            let duration = unsafe {
                if is_inside {
                    CMTime::new(i64::from(exact.seconds), exact.frames)
                } else if off < 0.0 {
                    range.maxFrameDuration()
                } else {
                    range.minFrameDuration()
                }
            };
            if best.as_ref().is_none_or(|(b, ..)| off.abs() < *b) {
                best = Some((off.abs(), format.clone(), duration));
            }
        }
    }
    best.map(|(_, format, duration)| (format, duration))
}

/// A session that runs.
struct On {
    session: Retained<AVCaptureSession>,
    clock: CFRetained<CMClock>,
    pictures: Option<(Retained<AVCaptureVideoDataOutput>, Retained<Watcher>)>,
    sound: Option<(Retained<AVCaptureAudioDataOutput>, Retained<Hearer>)>,
    queues: [DispatchRetained<DispatchQueue>; 2],
}

// SAFETY: a session may be used from any thread as long as it is one at a time,
// and after it was opened it is only used to close it. Clocks are thread safe.
unsafe impl Send for On {}
unsafe impl Sync for On {}

impl On {
    fn open(wish: &Wish, feed: Arc<dyn Feed>) -> Result<Self, String> {
        // SAFETY: the calls are made in the order AVFoundation asks for, on one
        // thread. Delegates live as long as the outputs that use them.
        unsafe {
            let session = AVCaptureSession::new();
            let queues = ["camera", "microphone"].map(|name| DispatchQueue::new(name, None));
            let mut locked = None;
            session.beginConfiguration();
            let pictures = match &wish.camera {
                None => None,
                Some((id, size)) => {
                    let camera = find(id, "camera")?;
                    add_input(&session, &camera, "camera")?;
                    if let Some((format, duration)) = format(&camera, *size, wish.frame_rate) {
                        let lock = Locked::new(&camera)?;
                        camera.setActiveFormat(&format);
                        camera.setActiveVideoMinFrameDuration(duration);
                        camera.setActiveVideoMaxFrameDuration(duration);
                        locked = Some(lock);
                    }
                    let output = AVCaptureVideoDataOutput::new();
                    let format = NSNumber::new_u32(NV12);
                    let key = as_ns(kCVPixelBufferPixelFormatTypeKey);
                    let settings: Retained<NSDictionary<NSString, AnyObject>> =
                        NSDictionary::from_slices(&[key], &[format.as_ref()]);
                    output.setVideoSettings(Some(&settings));
                    let watcher = Watcher::new(feed.clone(), wish.turn);
                    output.setSampleBufferDelegate_queue(
                        Some(ProtocolObject::from_ref(&*watcher)),
                        Some(&queues[0]),
                    );
                    if !session.canAddOutput(&output) {
                        return Err("The camera cannot be recorded".into());
                    }
                    session.addOutput(&output);
                    Some((output, watcher))
                }
            };
            let sound = match &wish.microphone {
                None => None,
                Some(id) => {
                    let microphone = find(id, "microphone")?;
                    add_input(&session, &microphone, "microphone")?;
                    let output = AVCaptureAudioDataOutput::new();
                    output.setAudioSettings(Some(&sound_settings()));
                    let hearer = Hearer::new(feed);
                    output.setSampleBufferDelegate_queue(
                        Some(ProtocolObject::from_ref(&*hearer)),
                        Some(&queues[1]),
                    );
                    if !session.canAddOutput(&output) {
                        return Err("The microphone cannot be recorded".into());
                    }
                    session.addOutput(&output);
                    Some((output, hearer))
                }
            };
            session.commitConfiguration();
            // While it is locked, the session keeps the size that was chosen.
            session.startRunning();
            drop(locked);
            let clock = session.synchronizationClock();
            let clock = clock.map_or_else(|| CMClock::host_time_clock(), Into::into);
            let on = Self {
                session,
                clock,
                pictures,
                sound,
                queues,
            };
            if !on.session.isRunning() {
                return Err("The recording could not start. Another app may be using it".into());
            }
            Ok(on)
        }
    }
}

impl Running for On {
    fn now(&self) -> f64 {
        // SAFETY: clocks can be read from any thread.
        unsafe { self.clock.time().seconds() }
    }
}

impl Drop for On {
    fn drop(&mut self) {
        // SAFETY: nothing else uses the session any more.
        let stopped = exception::catch(AssertUnwindSafe(|| unsafe {
            self.session.stopRunning();
            if let Some((output, _)) = &self.pictures {
                output.setSampleBufferDelegate_queue(None, None);
            }
            if let Some((output, _)) = &self.sound {
                output.setSampleBufferDelegate_queue(None, None);
            }
        }));
        drop(stopped);
        // A picture may be on its way still, to something about to be gone.
        for queue in &self.queues {
            queue.exec_sync(|| {});
        }
    }
}

/// Nobody else can change a camera's format while this is there.
struct Locked(Retained<AVCaptureDevice>);

impl Locked {
    fn new(camera: &Retained<AVCaptureDevice>) -> Result<Self, String> {
        // SAFETY: unlocked when this is dropped.
        unsafe { camera.lockForConfiguration() }.map_err(|e| {
            format!(
                "Another app is using the camera: {}",
                e.localizedDescription()
            )
        })?;
        Ok(Self(camera.clone()))
    }
}

impl Drop for Locked {
    fn drop(&mut self) {
        // SAFETY: it was locked by this.
        unsafe { self.0.unlockForConfiguration() };
    }
}

fn find(id: &str, what: &str) -> Result<Retained<AVCaptureDevice>, String> {
    // SAFETY: an ordinary lookup.
    let device = unsafe { AVCaptureDevice::deviceWithUniqueID(&NSString::from_str(id)) };
    device.ok_or_else(|| format!("The {what} is not connected any more. Choose another one"))
}

/// # Safety
///
/// The session must not be in use on another thread.
unsafe fn add_input(
    session: &AVCaptureSession,
    device: &AVCaptureDevice,
    what: &str,
) -> Result<(), String> {
    // SAFETY: the caller has the session to itself.
    unsafe {
        let input = AVCaptureDeviceInput::deviceInputWithDevice_error(device)
            .map_err(|e| format!("The {what} cannot be used: {}", e.localizedDescription()))?;
        if !session.canAddInput(&input) {
            return Err(format!("The {what} cannot be used for recording"));
        }
        session.addInput(&input);
    }
    Ok(())
}

/// What the rest of the app works with, whatever the microphone gives.
fn sound_settings() -> Retained<NSDictionary<NSString, AnyObject>> {
    // SAFETY: constants that are there on every Mac.
    let keys = unsafe {
        [
            AVFormatIDKey,
            AVSampleRateKey,
            AVLinearPCMBitDepthKey,
            AVLinearPCMIsFloatKey,
            AVLinearPCMIsBigEndianKey,
            AVLinearPCMIsNonInterleaved,
        ]
    };
    let keys = keys.map(|key| key.expect("AVFoundation is linked"));
    let values = [
        NSNumber::new_u32(kAudioFormatLinearPCM),
        NSNumber::new_f64(f64::from(SAMPLE_RATE)),
        NSNumber::new_u32(32),
        NSNumber::new_bool(true),
        NSNumber::new_bool(false),
        NSNumber::new_bool(false),
    ];
    let values: Vec<&AnyObject> = values.iter().map(|v| v.as_ref()).collect();
    NSDictionary::from_slices(&keys, &values)
}

fn as_ns(text: &CFString) -> &NSString {
    // SAFETY: the system uses both for the same thing.
    unsafe { &*std::ptr::from_ref(text).cast() }
}

struct Pictures {
    feed: Arc<dyn Feed>,
    turn: Rotation,
}

define_class!(
    // SAFETY: NSObject has no rules for subclasses, and there is no Drop.
    #[unsafe(super(NSObject))]
    #[name = "AveCameraPictures"]
    #[ivars = Pictures]
    struct Watcher;

    unsafe impl NSObjectProtocol for Watcher {}

    unsafe impl AVCaptureVideoDataOutputSampleBufferDelegate for Watcher {
        #[unsafe(method(captureOutput:didOutputSampleBuffer:fromConnection:))]
        fn arrived(&self, _: &AVCaptureOutput, sample: &CMSampleBuffer, _: &AVCaptureConnection) {
            // SAFETY: the sample is valid during this call.
            let (time, picture) = unsafe {
                (
                    sample.presentation_time_stamp().seconds(),
                    sample.image_buffer(),
                )
            };
            if let Some(picture) = picture
                && time.is_finite()
            {
                let Pictures { feed, turn } = self.ivars();
                with_picture(&picture, |p| feed.picture(time, upright(p, *turn)));
            }
        }
    }
);

impl Watcher {
    fn new(feed: Arc<dyn Feed>, turn: Rotation) -> Retained<Self> {
        let this = Self::alloc().set_ivars(Pictures { feed, turn });
        // SAFETY: the way to make any NSObject.
        unsafe { msg_send![super(this), init] }
    }
}

/// Lends the memory of a picture.
fn with_picture(buffer: &CVPixelBuffer, use_it: impl FnOnce(&CameraPicture)) {
    let read_only = CVPixelBufferLockFlags::ReadOnly;
    // SAFETY: the memory is only read while it is locked, inside its planes.
    unsafe {
        if CVPixelBufferGetPixelFormatType(buffer) != NV12
            || CVPixelBufferLockBaseAddress(buffer, read_only) != 0
        {
            return;
        }
        let plane = |index| {
            let start = CVPixelBufferGetBaseAddressOfPlane(buffer, index).cast::<u8>();
            let stride = CVPixelBufferGetBytesPerRowOfPlane(buffer, index);
            let length = stride * CVPixelBufferGetHeightOfPlane(buffer, index);
            (!start.is_null()).then(|| (std::slice::from_raw_parts(start, length), stride))
        };
        let matrix = buffer.attachment(kCVImageBufferYCbCrMatrixKey, null_mut());
        let matrix = matrix.and_then(|m| m.downcast::<CFString>().ok());
        if let (Some(luma), Some(chroma)) = (plane(0), plane(1)) {
            use_it(&CameraPicture {
                size: (
                    CVPixelBufferGetWidth(buffer) as u32,
                    CVPixelBufferGetHeight(buffer) as u32,
                ),
                luma,
                chroma,
                bt601: matrix.is_some_and(|m| *m == *kCVImageBufferYCbCrMatrix_ITU_R_601_4),
            });
        }
        CVPixelBufferUnlockBaseAddress(buffer, read_only);
    }
}

define_class!(
    // SAFETY: NSObject has no rules for subclasses, and there is no Drop.
    #[unsafe(super(NSObject))]
    #[name = "AveMicrophoneSound"]
    #[ivars = Arc<dyn Feed>]
    struct Hearer;

    unsafe impl NSObjectProtocol for Hearer {}

    unsafe impl AVCaptureAudioDataOutputSampleBufferDelegate for Hearer {
        #[unsafe(method(captureOutput:didOutputSampleBuffer:fromConnection:))]
        fn arrived(&self, _: &AVCaptureOutput, sample: &CMSampleBuffer, _: &AVCaptureConnection) {
            // SAFETY: the sample is valid during this call.
            let time = unsafe { sample.presentation_time_stamp().seconds() };
            if let Some(samples) = samples(sample)
                && time.is_finite()
            {
                self.ivars().sound(time, &samples);
            }
        }
    }
);

impl Hearer {
    fn new(feed: Arc<dyn Feed>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(feed);
        // SAFETY: the way to make any NSObject.
        unsafe { msg_send![super(this), init] }
    }
}

/// The sound in a buffer, with one channel on both sides or the first two.
fn samples(sample: &CMSampleBuffer) -> Option<Vec<Sample>> {
    // SAFETY: the description says how the bytes are stored, and only as many
    // are copied as there are and as there is room for.
    let (values, channels) = unsafe {
        let format = sample.format_description()?;
        let format = CMAudioFormatDescriptionGetStreamBasicDescription(&format).as_ref()?;
        let channels = format.mChannelsPerFrame as usize;
        if channels == 0 || format.mBitsPerChannel != 32 {
            return None;
        }
        let data = sample.data_buffer()?;
        let mut values = vec![0.0f32; data.data_length() / size_of::<f32>()];
        if values.is_empty() {
            return None;
        }
        let bytes = values.len() * size_of::<f32>();
        let room = NonNull::new(values.as_mut_ptr())?.cast::<c_void>();
        if data.copy_data_bytes(0, bytes, room) != 0 {
            return None;
        }
        (values, channels)
    };
    let both = |frame: &[f32]| [frame[0], frame[(channels - 1).min(1)]];
    Some(values.chunks_exact(channels).map(both).collect())
}
