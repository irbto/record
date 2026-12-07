//! Project files: names, saving, opening, and listing.

use std::{
    fs,
    path::{Path, PathBuf},
};

use tauri::State;

use crate::{commands::lock, engines::default_folder, payload::Mode};

use super::{ProjectEntry, TimelineState, VideoProject, millis, resolved, same, validate_project};

/// The extension of a project file.
const PROJECT_EXTENSION: &str = "recproj";
/// Largest project file that opens.
const PROJECT_LIMIT: u64 = 32 * 1_024 * 1_024;
/// Most project files that the list returns.
const PROJECT_LIST_LIMIT: usize = 500;

/// Makes a name safe as a file name.
#[must_use]
pub fn file_stem_of(name: &str, fallback: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|character| {
            if character.is_control() || r#"<>:"/\|?*"#.contains(character) {
                '_'
            } else {
                character
            }
        })
        .collect();
    let cleaned = cleaned.trim().trim_end_matches('.').trim();
    let cleaned: String = cleaned.chars().take(120).collect();
    if cleaned.is_empty() {
        fallback.to_owned()
    } else {
        cleaned
    }
}

/// The first free path `<stem>.<extension>`, `<stem> (2).<extension>`, ...
#[must_use]
pub fn free_path(folder: &Path, stem: &str, extension: &str) -> PathBuf {
    let mut candidate = folder.join(format!("{stem}.{extension}"));
    let mut number = 2;
    while candidate.exists() && number < 10_000 {
        candidate = folder.join(format!("{stem} ({number}).{extension}"));
        number += 1;
    }
    candidate
}

/// Reports whether a path names a project file.
fn is_project(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case(PROJECT_EXTENSION))
}

/// The folders that hold projects: the recordings and the picked folders.
fn project_roots(timeline: &TimelineState) -> Vec<PathBuf> {
    let mut roots = vec![default_folder(Mode::Video)];
    roots.extend(lock(&timeline.access).folders.iter().cloned());
    roots
        .into_iter()
        .map(|root| resolved(&root).unwrap_or(root))
        .collect()
}

/// Accepts a project path in the recordings folder or a picked folder.
fn project_path(timeline: &TimelineState, path: &str, existing: bool) -> Result<PathBuf, String> {
    let target = PathBuf::from(path);
    let refusal = || format!("{path} is not a project place this program may use");
    if !is_project(&target) || target.file_name().is_none() {
        return Err(format!("A project file ends in .{PROJECT_EXTENSION}"));
    }
    let parent = target.parent().and_then(resolved).ok_or_else(refusal)?;
    let roots = project_roots(timeline);
    let allowed = roots.iter().any(|root| same(root, &parent))
        || lock(&timeline.access).allows(&parent.join("probe"));
    if !allowed {
        return Err(refusal());
    }
    let file = parent.join(target.file_name().ok_or_else(refusal)?);
    if existing && !file.is_file() {
        return Err(format!("{path} is missing"));
    }
    Ok(file)
}

/// Saves a project as pretty JSON and returns its path. Without a path it
/// goes into the recordings folder under its name.
#[tauri::command(async)]
pub fn save_project(
    timeline: State<'_, TimelineState>,
    project: VideoProject,
    path: Option<String>,
) -> Result<String, String> {
    validate_project(&project)?;
    let file = match path {
        Some(path) => project_path(&timeline, &path, false)?,
        None => {
            let folder = default_folder(Mode::Video);
            fs::create_dir_all(&folder)
                .map_err(|error| format!("could not create {}: {error}", folder.display()))?;
            free_path(
                &folder,
                &file_stem_of(&project.name, "Project"),
                PROJECT_EXTENSION,
            )
        }
    };
    let text = serde_json::to_string_pretty(&project).map_err(|error| error.to_string())?;
    // A new file first, so a failed write keeps the old project.
    let temporary = file.with_extension("recproj-saving");
    fs::write(&temporary, text)
        .map_err(|error| format!("could not write {}: {error}", file.display()))?;
    fs::rename(&temporary, &file).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        format!("could not save {}: {error}", file.display())
    })?;
    Ok(file.display().to_string())
}

/// Reads and checks a project file.
///
/// # Errors
///
/// Explains why the file is not a project.
pub fn read_project(file: &Path) -> Result<VideoProject, String> {
    let size = fs::metadata(file)
        .map_err(|error| format!("could not read {}: {error}", file.display()))?
        .len();
    if size > PROJECT_LIMIT {
        return Err(format!("{} is too large for a project", file.display()));
    }
    let text = fs::read_to_string(file)
        .map_err(|error| format!("could not read {}: {error}", file.display()))?;
    let project: VideoProject = serde_json::from_str(&text)
        .map_err(|error| format!("{} is not a project: {error}", file.display()))?;
    validate_project(&project)?;
    Ok(project)
}

/// Opens a project file of the recordings folder or a picked folder.
#[tauri::command(async)]
pub fn open_project(
    timeline: State<'_, TimelineState>,
    path: &str,
) -> Result<VideoProject, String> {
    read_project(&project_path(&timeline, path, true)?)
}

/// Lists the project files of the recordings folder and the picked folders,
/// newest first.
#[tauri::command(async)]
pub fn list_projects(timeline: State<'_, TimelineState>) -> Vec<ProjectEntry> {
    let mut entries: Vec<ProjectEntry> = Vec::new();
    for root in project_roots(&timeline) {
        let Ok(read) = fs::read_dir(&root) else {
            continue;
        };
        for entry in read.flatten() {
            let path = entry.path();
            if !is_project(&path) || !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            if entries
                .iter()
                .any(|known| same(Path::new(&known.path), &path))
            {
                continue;
            }
            entries.push(ProjectEntry {
                path: path.display().to_string(),
                name: path
                    .file_stem()
                    .map(|stem| stem.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                modified_ms: millis(
                    entry
                        .metadata()
                        .and_then(|metadata| metadata.modified())
                        .ok(),
                ),
            });
        }
    }
    entries.sort_by(|left, right| right.modified_ms.total_cmp(&left.modified_ms));
    entries.truncate(PROJECT_LIST_LIMIT);
    entries
}
