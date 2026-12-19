//! Shared media extension classification for gallery, file-association forwarding,
//! video picking, and the unified viewer.

use std::path::Path;

pub const IMAGE_EXTENSIONS: &[&str] =
    &[".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".ico"];
pub const VIDEO_EXTENSIONS: &[&str] =
    &[".mp4", ".m4v", ".mkv", ".mov", ".avi", ".webm"];
/// All extensions the settings window can register as PixWit viewer targets.
pub const MEDIA_EXTENSIONS: &[&str] = &[
    ".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".ico", ".mp4", ".m4v", ".mkv", ".mov",
    ".avi", ".webm",
];

pub fn extension_with_dot(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| format!(".{}", ext.to_ascii_lowercase()))
}

fn has_extension_in(name: &str, extensions: &[&str]) -> bool {
    let lower = name
        .trim()
        .trim_matches(|c| c == '"' || c == '\'')
        .to_ascii_lowercase();
    extensions.iter().any(|ext| lower.ends_with(ext))
}

pub fn is_image_path(path: &Path) -> bool {
    extension_with_dot(path)
        .is_some_and(|ext| IMAGE_EXTENSIONS.contains(&ext.as_str()))
}

pub fn is_video_path(path: &Path) -> bool {
    extension_with_dot(path)
        .is_some_and(|ext| VIDEO_EXTENSIONS.contains(&ext.as_str()))
}

pub fn is_supported_media_path(path: &Path) -> bool {
    is_image_path(path) || is_video_path(path)
}

pub fn is_image_name(name: &str) -> bool {
    has_extension_in(name, IMAGE_EXTENSIONS)
}

pub fn is_video_name(name: &str) -> bool {
    has_extension_in(name, VIDEO_EXTENSIONS)
}

pub fn is_supported_media_name(name: &str) -> bool {
    has_extension_in(name, IMAGE_EXTENSIONS) || has_extension_in(name, VIDEO_EXTENSIONS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_images_videos_m4v_and_rejects_lookalikes() {
        assert!(is_image_path(Path::new("C:\\shots\\A.JPG")));
        assert!(is_image_path(Path::new("C:\\shots\\preview.WebP")));
        assert!(is_video_path(Path::new("D:\\videos\\clip.MP4")));
        assert!(is_video_path(Path::new("D:\\videos\\phone.m4v")));
        assert!(is_video_path(Path::new("D:\\videos\\demo.MKV")));

        assert!(!is_video_path(Path::new("D:\\videos\\notes.mp4.txt")));
        assert!(!is_supported_media_path(Path::new("C:\\bin\\PixWit.exe")));
        assert!(!is_video_name("clip.mp4.bak"));
        assert!(is_video_name("clip.WEBM"));
        assert!(is_supported_media_name("\"C:\\shots\\截图 1.png\""));
    }

    #[test]
    fn media_extensions_cover_images_then_videos_without_duplicates() {
        assert_eq!(MEDIA_EXTENSIONS.len(), IMAGE_EXTENSIONS.len() + VIDEO_EXTENSIONS.len());
        for ext in IMAGE_EXTENSIONS.iter().chain(VIDEO_EXTENSIONS.iter()) {
            assert!(MEDIA_EXTENSIONS.contains(ext), "missing {ext}");
        }
        let mut unique = MEDIA_EXTENSIONS.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), MEDIA_EXTENSIONS.len());
        for ext in MEDIA_EXTENSIONS {
            assert!(ext.starts_with('.'), "{ext} must keep its leading dot");
        }
    }
}
