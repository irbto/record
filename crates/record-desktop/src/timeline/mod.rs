//! The video project: a timeline of clips from many files.
//!
//! The interface keeps the project; this module checks what it may read,
//! probes and decodes the media for it, saves and opens project files, and
//! renders the timeline through the engine of `record-core`.
//!
//! The program reads only files the user chose: the folders of the program
//! (the recordings among them), folders picked with the system folder
//! picker, and files picked with the system file picker. The picks are
//! remembered. A project file that names other folders does not open them.

mod access;
mod export;
mod media;
mod model;
mod picker;
mod projects;
mod split;
#[cfg(test)]
mod tests;
mod validate;

pub use access::*;
pub use export::*;
pub use media::*;
pub use model::*;
pub use projects::*;
pub use split::*;
pub use validate::*;
