//! What the program may read, and what the project commands keep between calls.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, atomic::AtomicBool},
    time::SystemTime,
};

use record_core::{
    screenshot::upload::{read_setting, write_setting},
    video::sources::{FrameServer, MediaProbe},
};

use crate::{
    commands::{AppState, lock},
    engines::default_folder,
    payload::Mode,
};

/// Settings file that remembers the folders and files the user picked.
const ACCESS_SETTING: &str = "desktop-media-access.txt";
/// Most folders and files that the program remembers.
const ACCESS_LIMIT: usize = 2_000;

/// The folders and files that the user picked.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Access {
    /// Picked folders. Their files and the files one folder deeper may be read.
    pub folders: Vec<PathBuf>,
    /// Picked files.
    pub files: Vec<PathBuf>,
}

impl Access {
    /// Reads the stored picks.
    #[must_use]
    pub fn parse(text: &str) -> Self {
        let mut access = Self::default();
        for line in text.lines() {
            match line.split_once('\t') {
                Some(("folder", path)) if !path.is_empty() => {
                    access.folders.push(PathBuf::from(path))
                }
                Some(("file", path)) if !path.is_empty() => access.files.push(PathBuf::from(path)),
                _ => {}
            }
        }
        access
    }

    /// Writes the picks as text.
    #[must_use]
    pub fn text(&self) -> String {
        let folders = self
            .folders
            .iter()
            .map(|path| format!("folder\t{}\n", path.display()));
        let files = self
            .files
            .iter()
            .map(|path| format!("file\t{}\n", path.display()));
        folders.chain(files).collect()
    }

    /// Adds picks, newest last, and keeps each once.
    pub(super) fn add(list: &mut Vec<PathBuf>, picked: &[PathBuf]) {
        for path in picked {
            list.retain(|known| known != path);
            list.push(path.clone());
        }
        let skip = list.len().saturating_sub(ACCESS_LIMIT);
        list.drain(..skip);
    }

    /// Reports whether a file (an absolute path without `..`) lies in a
    /// picked folder, one folder deeper, or was picked itself.
    #[must_use]
    pub fn allows(&self, file: &Path) -> bool {
        let parent = file.parent();
        self.files.iter().any(|known| same(known, file))
            || self.folders.iter().any(|folder| {
                parent.is_some_and(|parent| {
                    same(folder, parent) || parent.parent().is_some_and(|up| same(folder, up))
                })
            })
    }

    /// Reports whether a folder was picked.
    #[must_use]
    pub fn has_folder(&self, folder: &Path) -> bool {
        self.folders.iter().any(|known| same(known, folder))
    }
}

/// Compares two Windows paths without regard to case.
pub(super) fn same(left: &Path, right: &Path) -> bool {
    left.as_os_str().eq_ignore_ascii_case(right.as_os_str())
}

/// Removes the `\\?\` prefix that canonical Windows paths of a drive carry.
#[must_use]
pub fn plain(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => path.to_path_buf(),
    }
}

/// Resolves a path to its plain canonical form.
pub(super) fn resolved(path: &Path) -> Option<PathBuf> {
    path.canonicalize().ok().map(|path| plain(&path))
}

/// One cached probe.
pub(super) struct Probed {
    pub(super) modified: Option<SystemTime>,
    pub(super) size: u64,
    pub(super) probe: MediaProbe,
}

/// One cached waveform.
pub(super) struct Shape {
    pub(super) modified: Option<SystemTime>,
    pub(super) peaks: Arc<Vec<[f32; 2]>>,
}

/// Everything the project commands keep between calls.
pub struct TimelineState {
    /// The picks of the user.
    pub(super) access: Mutex<Access>,
    /// Probes by path, checked against the time and size of the file.
    pub(super) probes: Mutex<HashMap<PathBuf, Probed>>,
    /// Waveforms by path and column count.
    pub(super) waveforms: Mutex<HashMap<(PathBuf, usize), Shape>>,
    /// The decoder pool of the source pictures.
    pub(super) frames: Mutex<Option<FrameServer>>,
    /// Stops the export that runs now.
    pub(super) export: Mutex<Option<Arc<AtomicBool>>>,
    /// Stops the timeline sound that plays now.
    pub(super) playing: Mutex<Option<Arc<AtomicBool>>>,
}

impl TimelineState {
    /// Loads the stored picks.
    #[must_use]
    pub fn load() -> Self {
        Self {
            access: Mutex::new(Access::parse(
                &read_setting(ACCESS_SETTING).unwrap_or_default(),
            )),
            probes: Mutex::new(HashMap::new()),
            waveforms: Mutex::new(HashMap::new()),
            frames: Mutex::new(None),
            export: Mutex::new(None),
            playing: Mutex::new(None),
        }
    }

    /// Adds picks and stores them.
    pub(super) fn allow(&self, folders: &[PathBuf], files: &[PathBuf]) -> Result<(), String> {
        let mut access = lock(&self.access);
        Access::add(&mut access.folders, folders);
        Access::add(&mut access.files, files);
        write_setting(ACCESS_SETTING, &access.text())
    }
}

/// The folders whose media list: the recordings first, then the other
/// folders of the program, then the picked folders.
pub(super) fn media_roots(state: &AppState, timeline: &TimelineState) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = vec![default_folder(Mode::Video)];
    roots.extend(state.folders().into_iter().map(|(folder, _)| folder));
    roots.extend(lock(&timeline.access).folders.iter().cloned());
    let mut seen: Vec<PathBuf> = Vec::new();
    for root in roots {
        let root = resolved(&root).unwrap_or(root);
        if !seen.iter().any(|known| same(known, &root)) {
            seen.push(root);
        }
    }
    seen
}

/// Accepts a path from the interface only when the program may read it.
pub(super) fn media_path(
    state: &AppState,
    timeline: &TimelineState,
    path: &str,
) -> Result<PathBuf, String> {
    if let Ok(file) = state.listed(path) {
        return Ok(plain(&file));
    }
    let refusal = || format!("{path} is not a file this program may read. Add its folder first.");
    let file = resolved(Path::new(path)).ok_or_else(|| {
        if Path::new(path).exists() {
            refusal()
        } else {
            format!("{path} is missing")
        }
    })?;
    if file.is_file() && lock(&timeline.access).allows(&file) {
        Ok(file)
    } else {
        Err(refusal())
    }
}
