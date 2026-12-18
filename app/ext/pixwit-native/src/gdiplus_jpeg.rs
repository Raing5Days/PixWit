//! Fast 1:1 native Windows GDI+ JPEG encoder (zero BGRA->RGB copy, negative stride
//! directly over bottom-up Win32 DIBs, hardware/SIMD-compiled by Windows even in debug builds).

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use std::sync::OnceLock;
    use windows_sys::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

    const PIXEL_FORMAT_32BPP_RGB: i32 = 0x0002_2009;
    const ENCODER_PARAM_VALUE_TYPE_LONG: u32 = 4;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    const CLSID_JPEG: Guid = Guid {
        data1: 0x557C_F401,
        data2: 0x1A04,
        data3: 0x11D3,
        data4: [0x9A, 0x73, 0x00, 0x00, 0xF8, 0x1E, 0xF3, 0x2E],
    };

    const ENCODER_QUALITY: Guid = Guid {
        data1: 0x1D5B_E4B5,
        data2: 0xFA4A,
        data3: 0x452D,
        data4: [0x9C, 0xDD, 0x5D, 0xB3, 0x51, 0x05, 0xE7, 0xEB],
    };

    #[repr(C)]
    struct GdiplusStartupInput {
        gdiplus_version: u32,
        debug_event_callback: usize,
        suppress_background_thread: i32,
        suppress_external_codecs: i32,
    }

    #[repr(C)]
    struct EncoderParameter {
        guid: Guid,
        number_of_values: u32,
        value_type: u32,
        value: *const u32,
    }

    #[repr(C)]
    struct EncoderParameters1 {
        count: u32,
        parameter: [EncoderParameter; 1],
    }

    #[link(name = "gdiplus")]
    unsafe extern "system" {
        fn GdiplusStartup(
            token: *mut usize,
            input: *const GdiplusStartupInput,
            output: *mut c_void,
        ) -> i32;
        fn GdipCreateBitmapFromScan0(
            width: i32,
            height: i32,
            stride: i32,
            format: i32,
            scan0: *mut u8,
            bitmap: *mut *mut c_void,
        ) -> i32;
        fn GdipSaveImageToStream(
            image: *mut c_void,
            stream: *mut c_void,
            clsid_encoder: *const Guid,
            encoder_params: *const EncoderParameters1,
        ) -> i32;
        fn GdipDisposeImage(image: *mut c_void) -> i32;
    }

    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CreateStreamOnHGlobal(
            hglobal: *mut c_void,
            f_delete_on_release: i32,
            ppstm: *mut *mut c_void,
        ) -> i32;
        fn GetHGlobalFromStream(pstm: *mut c_void, phglobal: *mut *mut c_void) -> i32;
    }

    unsafe fn release_istream(stream: *mut c_void) {
        if stream.is_null() {
            return;
        }
        unsafe {
            let vtable = *(stream as *const *const usize);
            let release_fn: extern "system" fn(*mut c_void) -> u32 =
                std::mem::transmute(*vtable.add(2));
            let _ = release_fn(stream);
        }
    }

    static GDIPLUS_READY: OnceLock<bool> = OnceLock::new();

    fn ensure_gdiplus() -> bool {
        *GDIPLUS_READY.get_or_init(|| {
            let mut token: usize = 0;
            let input = GdiplusStartupInput {
                gdiplus_version: 1,
                debug_event_callback: 0,
                suppress_background_thread: 0,
                suppress_external_codecs: 0,
            };
            unsafe { GdiplusStartup(&mut token, &input, null_mut()) == 0 }
        })
    }

    pub fn encode_bgra_bottom_up_to_jpeg(
        width: i32,
        height: i32,
        bgra_bottom_up: &[u8],
        quality: u8,
    ) -> Result<Vec<u8>, String> {
        if width <= 0 || height <= 0 {
            return Err("Invalid dimensions".to_owned());
        }
        let row_bytes = (width as usize) * 4;
        let needed = row_bytes.saturating_mul(height as usize);
        if bgra_bottom_up.len() < needed {
            return Err("Insufficient BGRA buffer".to_owned());
        }
        if !ensure_gdiplus() {
            return Err("GdiplusStartup failed".to_owned());
        }

        unsafe {
            // Bottom-up DIB: top visual row sits at `(height - 1) * row_bytes` with negative stride
            let top_row_ptr = bgra_bottom_up
                .as_ptr()
                .add((height as usize - 1) * row_bytes) as *mut u8;
            let mut bitmap: *mut c_void = null_mut();
            let st = GdipCreateBitmapFromScan0(
                width,
                height,
                -(row_bytes as i32),
                PIXEL_FORMAT_32BPP_RGB,
                top_row_ptr,
                &mut bitmap,
            );
            if st != 0 || bitmap.is_null() {
                return Err(format!("GdipCreateBitmapFromScan0 failed: {st}"));
            }

            let mut stream: *mut c_void = null_mut();
            let hr = CreateStreamOnHGlobal(null_mut(), 1, &mut stream);
            if hr != 0 || stream.is_null() {
                let _ = GdipDisposeImage(bitmap);
                return Err(format!("CreateStreamOnHGlobal failed: 0x{hr:08X}"));
            }

            let q_val: u32 = quality.clamp(50, 98) as u32;
            let params = EncoderParameters1 {
                count: 1,
                parameter: [EncoderParameter {
                    guid: ENCODER_QUALITY,
                    number_of_values: 1,
                    value_type: ENCODER_PARAM_VALUE_TYPE_LONG,
                    value: &q_val,
                }],
            };

            let save_st = GdipSaveImageToStream(bitmap, stream, &CLSID_JPEG, &params);
            let _ = GdipDisposeImage(bitmap);
            if save_st != 0 {
                release_istream(stream);
                return Err(format!("GdipSaveImageToStream failed: {save_st}"));
            }

            let mut hglobal: *mut c_void = null_mut();
            let hgr = GetHGlobalFromStream(stream, &mut hglobal);
            if hgr != 0 || hglobal.is_null() {
                release_istream(stream);
                return Err(format!("GetHGlobalFromStream failed: 0x{hgr:08X}"));
            }

            let size = GlobalSize(hglobal);
            let ptr = GlobalLock(hglobal);
            if ptr.is_null() || size == 0 {
                if !ptr.is_null() {
                    let _ = GlobalUnlock(hglobal);
                }
                release_istream(stream);
                return Err("GlobalLock failed on JPEG stream".to_owned());
            }

            let bytes = std::slice::from_raw_parts(ptr as *const u8, size).to_vec();
            let _ = GlobalUnlock(hglobal);
            release_istream(stream);
            let _ = null::<u8>();
            Ok(bytes)
        }
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn encode_bgra_bottom_up_to_jpeg(
        _width: i32,
        _height: i32,
        _bgra_bottom_up: &[u8],
        _quality: u8,
    ) -> Result<Vec<u8>, String> {
        Err("GDI+ is only available on Windows".to_owned())
    }
}

pub use imp::encode_bgra_bottom_up_to_jpeg;
