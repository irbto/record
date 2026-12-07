//! The export of a timeline to one MP4.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

use anyhow::{Context, Result, bail};

use super::super::{
    Mp4Writer, Nv12Frame, VideoSummary,
    mask::{MaskFrame, MaskPlane},
    sources::{MIX_RATE, MediaKind, Picture, Pixels, VideoStream, load_picture},
};
use crate::audio::windows::{ComGuard, MediaFoundationGuard};

use super::{
    AudioMixer, Canvas, ClipPlan, ClipTransform, ExportProgress, ExportSettings, FrameFit,
    FrameMap, Layer, Look, Timeline, TimelineClip, check_export, fill_scale, nearest_aac_bitrate,
    plan_track,
};

/// The picture source of one clip while it plays.
enum PictureSource {
    Video(Box<VideoStream>),
    Image(std::rc::Rc<Picture>),
    /// A sound file on a video track draws nothing.
    Nothing,
}

impl PictureSource {
    fn picture(&self) -> Option<&Picture> {
        match self {
            Self::Video(stream) => stream.current_picture(),
            Self::Image(picture) => Some(picture),
            Self::Nothing => None,
        }
    }
}

/// Renders a whole timeline to a new MP4.
///
/// The file is written beside `output` under a temporary name and takes its
/// name only when it is complete. Setting `cancel` stops the export and
/// removes the partial file.
///
/// # Errors
///
/// Fails on an invalid timeline, a missing or unreadable source, a cancel,
/// or an encoder failure.
pub fn export_timeline(
    timeline: &Timeline,
    output: &Path,
    settings: &ExportSettings,
    cancel: &AtomicBool,
    mut progress: impl FnMut(ExportProgress),
) -> Result<VideoSummary> {
    check_export(timeline, settings)?;
    let missing: Vec<String> = timeline
        .sources()
        .iter()
        .filter(|source| !source.is_file())
        .map(|source| source.display().to_string())
        .collect();
    if !missing.is_empty() {
        bail!("missing sources: {}", missing.join(", "));
    }
    progress(ExportProgress::Preparing);
    let parent = output.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).with_context(|| format!("could not create {}", parent.display()))?;
    let stem = output
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("export");
    let temporary = parent.join(format!(".{stem}.record-export-{}.mp4", std::process::id()));
    let result = render(timeline, &temporary, settings, cancel, &mut progress);
    let mut summary = match result {
        Ok(summary) => summary,
        Err(error) => {
            let _ = fs::remove_file(&temporary);
            return Err(error);
        }
    };
    if let Err(error) = fs::rename(&temporary, output) {
        let _ = fs::remove_file(&temporary);
        return Err(error).with_context(|| format!("could not name {}", output.display()));
    }
    summary.output = output.to_path_buf();
    Ok(summary)
}

/// Opens the picture source of a clip.
fn open_picture(
    clip: &TimelineClip,
    images: &mut HashMap<PathBuf, std::rc::Rc<Picture>>,
) -> Result<PictureSource> {
    match MediaKind::from_path(&clip.source) {
        Some(MediaKind::Image) => {
            if let Some(picture) = images.get(&clip.source) {
                return Ok(PictureSource::Image(std::rc::Rc::clone(picture)));
            }
            let picture = std::rc::Rc::new(load_picture(&clip.source)?);
            images.insert(clip.source.clone(), std::rc::Rc::clone(&picture));
            Ok(PictureSource::Image(picture))
        }
        Some(MediaKind::Audio) => Ok(PictureSource::Nothing),
        _ => Ok(PictureSource::Video(Box::new(unsafe {
            VideoStream::open(&clip.source)?
        }))),
    }
}

/// Runs the export into one file. COM-bound work stays on this thread.
fn render(
    timeline: &Timeline,
    path: &Path,
    settings: &ExportSettings,
    cancel: &AtomicBool,
    progress: &mut impl FnMut(ExportProgress),
) -> Result<VideoSummary> {
    let _com = ComGuard::new()?;
    let _media_foundation = MediaFoundationGuard::new()?;
    let fps = timeline.fps;
    let map = FrameMap::new(timeline, settings);
    let rate = f64::from(map.fps);
    let total = map.frames();
    let fill = settings.fit == FrameFit::Fill;
    let visible = timeline.visible();
    // Video plans bottom track first, then by start; audio plans after.
    let mut pictures: Vec<ClipPlan> = Vec::new();
    for (index, track) in timeline.tracks.iter().enumerate() {
        if visible[index] {
            pictures.extend(plan_track(index, track, fps));
        }
    }
    let mut mixer = AudioMixer::new(timeline);
    let mut writer = unsafe {
        Mp4Writer::open(
            path,
            settings.width,
            settings.height,
            map.fps,
            settings.video_bitrate,
            MIX_RATE,
            nearest_aac_bitrate(settings.audio_bitrate),
            true,
            None,
            0.0,
        )?
    };
    let mut canvas = Canvas::new(settings.width, settings.height);
    let mut frame = Nv12Frame::black(settings.width, settings.height);
    let mut images = HashMap::new();
    let mut open_pictures: HashMap<usize, PictureSource> = HashMap::new();
    let mut masks: HashMap<usize, (MaskFrame, MaskPlane)> = HashMap::new();
    let mut pcm: Vec<i16> = Vec::new();
    progress(ExportProgress::Rendering { done: 0, total });
    for out in 0..total {
        if cancel.load(Ordering::Relaxed) {
            bail!("the export was cancelled");
        }
        // The timeline frame this file frame shows, the timeline time at
        // its middle (for looks and places), and at its start (for the
        // source picture).
        let index = map.timeline_frame(out);
        let seconds = map.seconds(out) + 0.5 / rate;
        let begins = map.seconds(out);
        // Pictures: decode every clip that shows, then draw them in order.
        let mut shown: Vec<(usize, Look)> = Vec::new();
        for (plan_index, plan) in pictures.iter().enumerate() {
            if !plan.covers(index) {
                continue;
            }
            let look = plan.look(seconds, fps);
            let covered = shown
                .last()
                .is_some_and(|(previous, _)| pictures[*previous].track == plan.track);
            if look.alpha <= 0.0 || (look.brightness <= 0.0 && covered) {
                continue;
            }
            let source = match open_pictures.entry(plan_index) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    entry.insert(open_picture(&plan.clip, &mut images)?)
                }
            };
            if let PictureSource::Video(stream) = source {
                let at = plan.source_at(begins, fps);
                unsafe { stream.picture_at(at) }
                    .with_context(|| format!("could not decode {}", plan.clip.source.display()))?;
            }
            shown.push((plan_index, look));
        }
        // Places, and the mask planes of the masked clips; a plane stays
        // while its masks do not change.
        let mut placed: Vec<(usize, Look, ClipTransform)> = Vec::new();
        for (plan_index, look) in &shown {
            let plan = &pictures[*plan_index];
            let Some(picture) = open_pictures
                .get(plan_index)
                .and_then(PictureSource::picture)
            else {
                continue;
            };
            let mut transform = plan.transform(seconds, fps);
            // Fill covers the frame with a clip at the default place.
            if fill && plan.default_place() {
                transform.scale *= fill_scale(
                    (picture.width, picture.height),
                    (settings.width, settings.height),
                );
            }
            let fit = (f64::from(settings.width) / f64::from(picture.width.max(1)))
                .min(f64::from(settings.height) / f64::from(picture.height.max(1)));
            let wanted = MaskFrame::new(
                &plan.clip.masks,
                plan.local(seconds, fps),
                (picture.width, picture.height),
                fit * transform.scale,
            );
            match wanted {
                None => {
                    masks.remove(plan_index);
                }
                Some(wanted) => {
                    if masks
                        .get(plan_index)
                        .is_none_or(|(known, _)| *known != wanted)
                    {
                        let plane = wanted.raster();
                        masks.insert(*plan_index, (wanted, plane));
                    }
                }
            }
            placed.push((*plan_index, *look, transform));
        }
        let layers: Vec<Layer<'_>> = placed
            .iter()
            .filter_map(|(plan_index, look, transform)| {
                let plan = &pictures[*plan_index];
                Some(Layer {
                    picture: open_pictures.get(plan_index)?.picture()?,
                    crop: plan.crop(seconds, fps),
                    transform: *transform,
                    alpha: look.alpha,
                    brightness: look.brightness,
                    mask: masks.get(plan_index).map(|(_, plane)| plane),
                })
            })
            .collect();
        compose(&mut canvas, &layers, &mut frame);
        let timestamp = Duration::from_secs_f64(out as f64 / rate);
        unsafe { writer.write_video_frame(&frame, timestamp)? };

        // Sound: mix every clip that sounds over this frame.
        let first = map.audio_first(out);
        let count = usize::try_from(map.audio_first(out + 1) - first)?;
        unsafe { mixer.mix(first, count, &mut pcm)? };
        unsafe { writer.write_audio(&pcm)? };

        // Clips that ended free their decoders.
        let next = map.timeline_frame(out + 1);
        open_pictures.retain(|plan_index, _| pictures[*plan_index].end > next as f64);
        masks.retain(|plan_index, _| pictures[*plan_index].end > next as f64);
        progress(ExportProgress::Rendering {
            done: out + 1,
            total,
        });
    }
    progress(ExportProgress::Finishing);
    unsafe { writer.close() }
}

/// Draws the layers of one frame into an NV12 frame. A single opaque NV12
/// picture of the frame size, untouched, is copied as it is.
fn compose(canvas: &mut Canvas, layers: &[Layer<'_>], frame: &mut Nv12Frame) {
    if let [layer] = layers
        && let Pixels::Nv12(data) = &layer.picture.pixels
        && layer.picture.width as usize == canvas.width
        && layer.picture.height as usize == canvas.height
        && layer.crop.is_empty()
        && layer.transform == ClipTransform::default()
        && layer.alpha >= 1.0
        && layer.brightness >= 1.0
        && layer.mask.is_none()
    {
        frame.data.clear();
        frame.data.extend_from_slice(data);
        return;
    }
    canvas.clear();
    for layer in layers {
        canvas.draw(layer);
    }
    canvas.nv12_into(&mut frame.data);
}
