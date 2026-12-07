//! The system pickers of Windows, on a thread of their own.

use std::{path::PathBuf, thread};

use windows::{
    Win32::{
        Foundation::{ERROR_CANCELLED, HWND},
        System::Com::{
            CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
        },
        UI::Shell::{
            Common::COMDLG_FILTERSPEC, FOS_ALLOWMULTISELECT, FOS_FILEMUSTEXIST,
            FOS_FORCEFILESYSTEM, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, FileOpenDialog,
            IFileOpenDialog, SIGDN_FILESYSPATH,
        },
    },
    core::{HSTRING, PCWSTR},
};

/// Balances the COM start of the picker thread.
struct Apartment;

impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: Balances the successful CoInitializeEx of this thread.
        unsafe { CoUninitialize() };
    }
}

/// Shows the picker owned by a window and returns the chosen paths. A
/// cancel gives none.
pub fn pick(owner: isize, folders: bool) -> Result<Vec<PathBuf>, String> {
    thread::Builder::new()
        .name("record-picker".to_owned())
        .spawn(move || {
            // SAFETY: The thread starts its own apartment and the dialog
            // lives only inside it.
            unsafe { show(owner, folders) }.map_err(|error| error.message())
        })
        .map_err(|error| format!("could not open the picker: {error}"))?
        .join()
        .map_err(|_| "the picker failed".to_owned())?
}

/// Runs the dialog on this thread.
unsafe fn show(owner: isize, folders: bool) -> windows::core::Result<Vec<PathBuf>> {
    unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE).ok()? };
    let _apartment = Apartment;
    let dialog: IFileOpenDialog =
        unsafe { CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)? };
    let mut options = unsafe { dialog.GetOptions()? } | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST;
    let title = HSTRING::from(if folders {
        "Add a media folder"
    } else {
        "Add media files"
    });
    unsafe { dialog.SetTitle(&title)? };
    // The filter strings must outlive the call that reads them.
    let names = [
        HSTRING::from("Media"),
        HSTRING::from("Video"),
        HSTRING::from("Audio"),
        HSTRING::from("Pictures"),
    ];
    let patterns = [
        HSTRING::from(
            "*.mp4;*.mov;*.mkv;*.webm;*.avi;*.wmv;*.m4v;*.mp3;*.wav;*.m4a;*.flac;*.aac;*.ogg;*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp",
        ),
        HSTRING::from("*.mp4;*.mov;*.mkv;*.webm;*.avi;*.wmv;*.m4v"),
        HSTRING::from("*.mp3;*.wav;*.m4a;*.flac;*.aac;*.ogg"),
        HSTRING::from("*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp"),
    ];
    if folders {
        options |= FOS_PICKFOLDERS;
    } else {
        options |= FOS_ALLOWMULTISELECT | FOS_FILEMUSTEXIST;
        let filters: Vec<COMDLG_FILTERSPEC> = names
            .iter()
            .zip(&patterns)
            .map(|(name, pattern)| COMDLG_FILTERSPEC {
                pszName: PCWSTR(name.as_ptr()),
                pszSpec: PCWSTR(pattern.as_ptr()),
            })
            .collect();
        unsafe { dialog.SetFileTypes(&filters)? };
    }
    unsafe { dialog.SetOptions(options)? };
    let owner = (owner != 0).then_some(HWND(owner as *mut _));
    if let Err(error) = unsafe { dialog.Show(owner) } {
        if error.code() == ERROR_CANCELLED.to_hresult() {
            return Ok(Vec::new());
        }
        return Err(error);
    }
    let results = unsafe { dialog.GetResults()? };
    let count = unsafe { results.GetCount()? };
    let mut paths = Vec::new();
    for index in 0..count {
        let item = unsafe { results.GetItemAt(index)? };
        let name = unsafe { item.GetDisplayName(SIGDN_FILESYSPATH)? };
        // SAFETY: The shell returned a nul-terminated string that this
        // thread now owns and frees once.
        let text = unsafe { name.to_string() };
        unsafe { CoTaskMemFree(Some(name.0 as *const _)) };
        if let Ok(text) = text {
            paths.push(PathBuf::from(text));
        }
    }
    Ok(paths)
}
