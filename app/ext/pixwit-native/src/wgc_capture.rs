//! Windows Graphics Capture (WGC) hardware-backed frame grabber with region crop.
//!
//! Captures the monitor containing the recording region through
//! `Windows.Graphics.Capture` (Direct3D 11 frame pool), copies only the requested
//! sub-rectangle into a CPU-readable staging texture, and delivers top-left BGRA
//! frames to the ffmpeg rawvideo pipe. `capture_mode` is reported back to the
//! recording status so the UI can show whether WGC or the GDI fallback is active.

#[cfg(windows)]
mod imp {
    use std::time::{Duration, Instant};
    use windows::core::{HSTRING, Interface};
    use windows::Graphics::Capture::{
        Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
    };
    use windows::Graphics::DirectX::DirectXPixelFormat;
    use windows::Graphics::SizeInt32;
    use windows::Win32::Foundation::{HMODULE, POINT};
    use windows::Win32::Graphics::Direct3D::{
        D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_10_0, D3D_FEATURE_LEVEL_10_1,
        D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
    };
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, D3D11_BOX, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC,
        D3D11_USAGE_STAGING, ID3D11Device, ID3D11DeviceContext, ID3D11Resource, ID3D11Texture2D,
    };
    use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
    use windows::Win32::Graphics::Dxgi::{IDXGIDevice, IDXGIAdapter};
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromPoint,
    };
    use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx};
    use windows::Win32::System::WinRT::Direct3D11::{
        CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
    };
    use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
    use windows::Win32::System::WinRT::RoGetActivationFactory;

    pub struct WgcFrameGrabber {
        _device: ID3D11Device,
        context: ID3D11DeviceContext,
        staging: ID3D11Texture2D,
        pool: Direct3D11CaptureFramePool,
        session: GraphicsCaptureSession,
        _item: GraphicsCaptureItem,
        _winrt_device: windows::Graphics::DirectX::Direct3D11::IDirect3DDevice,
        width: i32,
        height: i32,
        src_left: i32,
        src_top: i32,
        out_x: i32,
        out_y: i32,
        copy_w: i32,
        copy_h: i32,
        frame_wait: Duration,
    }

    impl WgcFrameGrabber {
        pub fn new(x: i32, y: i32, width: i32, height: i32) -> Result<Self, String> {
            if width <= 0 || height <= 0 {
                return Err("WGC 区域无效".to_owned());
            }
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                let center = POINT {
                    x: x.saturating_add(width / 2),
                    y: y.saturating_add(height / 2),
                };
                let hmon = MonitorFromPoint(center, MONITOR_DEFAULTTONEAREST);
                if hmon.0.is_null() {
                    return Err("MonitorFromPoint 失败".to_owned());
                }
                let mut mi = MONITORINFO {
                    cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                    ..Default::default()
                };
                if !GetMonitorInfoW(hmon, &mut mi).as_bool() {
                    return Err("GetMonitorInfoW 失败".to_owned());
                }
                let mon = mi.rcMonitor;
                let mon_w = mon.right - mon.left;
                let mon_h = mon.bottom - mon.top;
                if mon_w <= 0 || mon_h <= 0 {
                    return Err("显示器尺寸无效".to_owned());
                }

                let rel_x = x - mon.left;
                let rel_y = y - mon.top;
                let src_left = rel_x.clamp(0, mon_w);
                let src_top = rel_y.clamp(0, mon_h);
                let src_right = rel_x.saturating_add(width).clamp(0, mon_w);
                let src_bottom = rel_y.saturating_add(height).clamp(0, mon_h);
                if src_right <= src_left || src_bottom <= src_top {
                    return Err("录屏区域位于显示器之外".to_owned());
                }
                // Where the clipped source rect lands in the output frame when the
                // requested region extends past the monitor edges.
                let out_x = (src_left - rel_x).max(0);
                let out_y = (src_top - rel_y).max(0);
                let copy_w = src_right - src_left;
                let copy_h = src_bottom - src_top;

                let mut device: Option<ID3D11Device> = None;
                let mut context: Option<ID3D11DeviceContext> = None;
                D3D11CreateDevice(
                    None::<&IDXGIAdapter>,
                    D3D_DRIVER_TYPE_HARDWARE,
                    HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    Some(&[
                        D3D_FEATURE_LEVEL_11_1,
                        D3D_FEATURE_LEVEL_11_0,
                        D3D_FEATURE_LEVEL_10_1,
                        D3D_FEATURE_LEVEL_10_0,
                    ]),
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )
                .map_err(|e| format!("D3D11CreateDevice 失败: {e}"))?;
                let device = device.ok_or_else(|| "D3D11 设备为空".to_owned())?;
                let context = context.ok_or_else(|| "D3D11 上下文为空".to_owned())?;

                // Staging texture sized to the requested recording region.
                let desc = D3D11_TEXTURE2D_DESC {
                    Width: width as u32,
                    Height: height as u32,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_STAGING,
                    BindFlags: 0,
                    CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                    MiscFlags: 0,
                };
                let mut staging_opt: Option<ID3D11Texture2D> = None;
                device
                    .CreateTexture2D(&desc, None, Some(&mut staging_opt))
                    .map_err(|e| format!("创建 staging 纹理失败: {e}"))?;
                let staging = staging_opt.ok_or_else(|| "staging 纹理为空".to_owned())?;

                let dxgi_device: IDXGIDevice = device
                    .cast()
                    .map_err(|e| format!("获取 IDXGIDevice 失败: {e}"))?;
                let insp = CreateDirect3D11DeviceFromDXGIDevice(&dxgi_device)
                    .map_err(|e| format!("创建 WinRT Direct3D 设备失败: {e}"))?;
                let winrt_device: windows::Graphics::DirectX::Direct3D11::IDirect3DDevice =
                    insp.cast()
                        .map_err(|e| format!("转换 WinRT Direct3D 设备失败: {e}"))?;

                let interop: IGraphicsCaptureItemInterop = RoGetActivationFactory(
                    &HSTRING::from("Windows.Graphics.Capture.GraphicsCaptureItem"),
                )
                .map_err(|e| format!("获取 GraphicsCaptureItem 工厂失败: {e}"))?;
                let item: GraphicsCaptureItem = interop
                    .CreateForMonitor(hmon)
                    .map_err(|e| format!("CreateForMonitor 失败: {e}"))?;

                let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
                    &winrt_device,
                    DirectXPixelFormat::B8G8R8A8UIntNormalized,
                    2,
                    SizeInt32 {
                        Width: mon_w,
                        Height: mon_h,
                    },
                )
                .map_err(|e| format!("创建 WGC 帧池失败: {e}"))?;
                let session = pool
                    .CreateCaptureSession(&item)
                    .map_err(|e| format!("创建 WGC 会话失败: {e}"))?;
                let _ = session.SetIsCursorCaptureEnabled(true);
                let _ = session.SetIsBorderRequired(false);
                session
                    .StartCapture()
                    .map_err(|e| format!("启动 WGC 捕获失败: {e}"))?;

                Ok(Self {
                    _device: device,
                    context,
                    staging,
                    pool,
                    session,
                    _item: item,
                    _winrt_device: winrt_device,
                    width,
                    height,
                    src_left,
                    src_top,
                    out_x,
                    out_y,
                    copy_w,
                    copy_h,
                    frame_wait: Duration::from_millis(30),
                })
            }
        }

        pub fn width(&self) -> i32 {
            self.width
        }

        pub fn height(&self) -> i32 {
            self.height
        }

        pub fn grab_frame_into(&mut self, out: &mut Vec<u8>) -> bool {
            let len = (self.width as usize) * (self.height as usize) * 4;
            if out.len() != len {
                // Keep the previous frame intact on timeout/failure; only the
                // one-time allocation initializes uncovered edge pixels to zero.
                out.resize(len, 0);
            }

            let deadline = Instant::now() + self.frame_wait;
            let mut frame_opt = None;
            while Instant::now() < deadline {
                if let Ok(frame) = self.pool.TryGetNextFrame() {
                    frame_opt = Some(frame);
                    break;
                }
                std::thread::sleep(Duration::from_millis(2));
            }
            let Some(frame) = frame_opt else {
                return false;
            };

            unsafe {
                let surface = match frame.Surface() {
                    Ok(s) => s,
                    Err(_) => return false,
                };
                let access: IDirect3DDxgiInterfaceAccess = match surface.cast() {
                    Ok(a) => a,
                    Err(_) => return false,
                };
                let src_tex: ID3D11Texture2D = match access.GetInterface::<ID3D11Texture2D>() {
                    Ok(t) => t,
                    Err(_) => return false,
                };
                let src_res: ID3D11Resource = match src_tex.cast() {
                    Ok(r) => r,
                    Err(_) => return false,
                };
                let staging_res: ID3D11Resource = match self.staging.cast() {
                    Ok(r) => r,
                    Err(_) => return false,
                };

                let src_box = D3D11_BOX {
                    left: self.src_left as u32,
                    top: self.src_top as u32,
                    right: self.src_left as u32 + self.copy_w as u32,
                    bottom: self.src_top as u32 + self.copy_h as u32,
                    front: 0,
                    back: 1,
                };
                self.context.CopySubresourceRegion(
                    &staging_res,
                    0,
                    self.out_x as u32,
                    self.out_y as u32,
                    0,
                    &src_res,
                    0,
                    Some(&src_box),
                );

                let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                if self
                    .context
                    .Map(&staging_res, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                    .is_err()
                {
                    return false;
                }
                let pdata = mapped.pData;
                if pdata.is_null() {
                    self.context.Unmap(&staging_res, 0);
                    return false;
                }
                let row_pitch = mapped.RowPitch as usize;
                let copy_row_bytes = (self.copy_w as usize) * 4;
                let out_stride = (self.width as usize) * 4;
                for row in 0..(self.copy_h as usize) {
                    let src_row =
                        (pdata as *const u8).add((self.out_y as usize + row) * row_pitch);
                    let dst_off = (self.out_y as usize + row) * out_stride
                        + (self.out_x as usize) * 4;
                    if dst_off + copy_row_bytes <= out.len() {
                        std::ptr::copy_nonoverlapping(
                            src_row.add((self.out_x as usize) * 4),
                            out.as_mut_ptr().add(dst_off),
                            copy_row_bytes,
                        );
                    }
                }
                self.context.Unmap(&staging_res, 0);
                true
            }
        }
    }

    impl Drop for WgcFrameGrabber {
        fn drop(&mut self) {
            let _ = self.session.Close();
            let _ = self.pool.Close();
        }
    }
}

#[cfg(windows)]
pub use imp::WgcFrameGrabber;

#[cfg(not(windows))]
pub struct WgcFrameGrabber;

#[cfg(not(windows))]
impl WgcFrameGrabber {
    pub fn new(_x: i32, _y: i32, _width: i32, _height: i32) -> Result<Self, String> {
        Err("仅支持 Windows".to_owned())
    }
    pub fn width(&self) -> i32 {
        0
    }
    pub fn height(&self) -> i32 {
        0
    }
    pub fn grab_frame_into(&mut self, _out: &mut Vec<u8>) -> bool {
        false
    }
}
