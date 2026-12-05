//! Minimal native OS WebView window host for desktop mode.
//! Uses macOS AppKit + WebKit (`WKWebView`) directly so the binary adds no
//! third-party GUI/browser runtime overhead.

use anyhow::{Context, Result};
#[cfg(target_os = "macos")]
use std::ffi::CString;

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn silvector_run_macos_window(url_utf8: *const std::ffi::c_char) -> std::ffi::c_int;
    fn silvector_stop_macos_window();
}

/// Returns `true` when this target builds the in-process native OS WebView window.
pub fn is_native_window_supported() -> bool {
    cfg!(target_os = "macos")
}

/// Runs the blocking OS UI loop hosting `url` on the calling (main) thread.
///
/// Must only be invoked on the process main thread on macOS.
pub fn run_native_window(url: &str) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        let c_url = CString::new(url).context("Launch URL contains interior NUL byte")?;
        let rc = unsafe { silvector_run_macos_window(c_url.as_ptr()) };
        anyhow::ensure!(rc == 0, "Native macOS window failed with status {rc}");
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = url;
        anyhow::bail!("Native WebView window is not implemented on this platform");
    }
}

/// Signals an active native window loop to exit cleanly from any thread.
pub fn request_close() {
    #[cfg(target_os = "macos")]
    unsafe {
        silvector_stop_macos_window();
    }
}
