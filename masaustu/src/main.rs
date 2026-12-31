//! Derlenmiş sayfayı kendi penceresinde açan kabuk. Sayfaya açılan köprü iki iş yapar: kayıtları
//! şifreli dosyalarda tutar ve paylaşılan belgenin baytlarını yerel ağdan taşır.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod net;
mod share;
mod slots;
// Güncelleme modülü başlatıcıyla ortaktır, burada hepsi kullanılmaz.
#[allow(dead_code)]
mod update;
mod vault;

use std::borrow::Cow;
use std::io::Write;
use std::os::windows::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use tao::dpi::LogicalSize;
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::windows::IconExtWindows;
use tao::window::{Icon, WindowBuilder};
use wry::http::{Request, Response};
use wry::{NewWindowResponse, PageLoadEvent, WebContext, WebViewBuilder};

use net::wide;
use share::Hub;
use vault::Vault;

include!(concat!(env!("OUT_DIR"), "/site.rs"));

const NAME: &str = env!("CARGO_PKG_NAME");
const TITLE: &str = env!("APP_TITLE");

type Reply = Response<Cow<'static, [u8]>>;

enum Signal {
    /// Sayfa boşaldı, pencere kapanabilir.
    Unloaded,
    /// Sayfaya iletilecek olay.
    Page(Value),
}

/// Kayıtlar sayfanın betiklerinden önce yerine konur; tarayıcının kendi depolaması diske hiçbir şey yazmaz.
const BRIDGE: &str = r#"(() => {
  if (location.hostname !== 'beraber.localhost') return;
  const request = new XMLHttpRequest();
  request.open('GET', '/kayit.json', false);
  request.send();
  const entries = new Map(Object.entries(JSON.parse(request.responseText)));
  const post = (message) => window.ipc.postMessage(JSON.stringify(message));
  const storage = {
    getItem: (key) => entries.get(key) ?? null,
    setItem(key, value) { entries.set(key, String(value)); post({ t: 'put', k: key, v: String(value) }); },
    removeItem(key) { entries.delete(key); post({ t: 'put', k: key, v: null }); },
  };
  Object.defineProperty(window, 'localStorage', { value: storage });
  window.__beraber = { post, queue: [], event(value) { this.queue.push(value); } };
})();"#;

fn handle(message: &str, vault: &Vault, hub: &mut Hub, emit: &dyn Fn(Value)) {
    let Ok(message) = serde_json::from_str::<Value>(message) else { return };
    let text = |name: &str| message[name].as_str().unwrap_or_default();
    match text("t") {
        "put" => {
            if let Err(error) = vault.put(text("k"), message["v"].as_str()) {
                emit(json!({ "t": "unsaved", "reason": error.to_string() }));
            }
        }
        "flush" => emit(json!({ "t": "flushed", "n": message["n"], "ok": vault.saved(text("k")) })),
        "shares" => emit(json!({ "t": "shares", "rooms": hub.rooms() })),
        "share" => match hub.share(text("room"), message["write"] == true) {
            Ok(code) => emit(json!({ "t": "shared", "room": text("room"), "code": code })),
            Err(reason) => emit(json!({ "t": "shared", "room": text("room"), "reason": reason })),
        },
        "stop" => hub.stop(text("room")),
        "send" => {
            if let Ok(data) = STANDARD.decode(text("data")) {
                hub.send(text("id"), data);
            }
        }
        "join" => hub.join(text("id").to_owned(), text("code").to_owned()),
        "leave" => hub.leave(text("id"), message["rejected"] == true),
        _ => {}
    }
}

fn main() {
    // Güncelleme, yeni dosyayı yerine koymadan önce açılıp açılmadığına böyle bakar.
    if std::env::args().any(|arg| arg == "--denetle") {
        return;
    }
    // Başlatıcı programın açık olduğunu bu addan anlar.
    unsafe {
        let name = wide(&format!("osmantugraseker35-lab-acik-{NAME}"));
        windows_sys::Win32::System::Threading::CreateMutexW(std::ptr::null(), 0, name.as_ptr());
    }
    // Aynı kayıt klasörünü iki pencere birden yazarsa biri ötekinin yazdığını ezer.
    let _ = std::fs::create_dir_all(folder());
    let lock = std::fs::OpenOptions::new().write(true).create(true).truncate(false).share_mode(0).open(folder().join("kilit"));
    let Ok(_lock) = lock else {
        message(if turkish() { "beraber zaten açık." } else { "Collab Editor is already open." });
        return;
    };
    let exe = std::env::current_exe().ok();
    if let Err(error) = run(exe.clone()) {
        // Veri klasörü meşgulse sorun yeni sürümde değildir, eskisine dönülmez.
        if !busy(&error.to_string())
            && let Some(exe) = &exe
            && update::rollback(exe)
        {
            let _ = std::process::Command::new(exe).spawn();
            return;
        }
        message(&explain(&error.to_string()));
    }
}

/// WebView2, veri klasörü kapanmakta olan ya da başka ayarla açılmış bir süreçteyken bu hatayı verir.
fn busy(error: &str) -> bool {
    error.contains("0x8007139F")
}

/// Sayfada seçilen dil; pencere yazıları da ona uyar, seçilmemişse İngilizce.
fn turkish() -> bool {
    let chosen = Vault::open(folder().join("kayit")).ok().and_then(|vault| vault.get("collab-editor:language"));
    chosen.as_deref() == Some("tr")
}

fn explain(error: &str) -> String {
    let webview = wry::webview_version().is_ok();
    if !turkish() {
        let reason = if !webview {
            "This program needs Microsoft Edge WebView2. Windows 11 includes it; on Windows 10 install it from \
             https://go.microsoft.com/fwlink/p/?LinkId=2124703"
        } else if busy(error) {
            "The program may already be open, or not fully closed in the background. Close its windows and try again \
             in a few seconds; if that does not help, restart the computer."
        } else {
            "Something unexpected went wrong. Restart the computer and try again."
        };
        return format!("The window could not be opened.\n\n{reason}\n\nDetail: {error}");
    }
    let reason = if !webview {
        "Bu program Microsoft Edge WebView2 ister. Windows 11'de hazır gelir, Windows 10'da \
         https://go.microsoft.com/fwlink/p/?LinkId=2124703 adresinden kurulabilir."
    } else if busy(error) {
        "Program zaten açık ya da arka planda tam kapanmamış olabilir. Pencerelerini kapatıp birkaç saniye \
         sonra yeniden deneyin; olmazsa bilgisayarı yeniden başlatın."
    } else {
        "Beklenmeyen bir sorun çıktı. Bilgisayarı yeniden başlatıp bir daha deneyin."
    };
    format!("Pencere açılamadı.\n\n{reason}\n\nAyrıntı: {error}")
}

/// Kayıtlar exe nereden açılırsa açılsın aynı yerde durur.
fn folder() -> PathBuf {
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    local.join("osmantugraseker35-lab").join(NAME)
}

fn run(exe: Option<PathBuf>) -> Result<(), Box<dyn std::error::Error>> {
    let event_loop = EventLoopBuilder::<Signal>::with_user_event().build();
    let mut context = WebContext::new(Some(folder().join("pencere")));
    let vault = Arc::new(Vault::open(folder().join("kayit"))?);
    let proxy = event_loop.create_proxy();
    let emit: Arc<dyn Fn(Value) + Send + Sync> = Arc::new(move |value| drop(proxy.send_event(Signal::Page(value))));
    let hub = Arc::new(Mutex::new(Hub::new(vault.clone(), emit.clone())));
    // Az önce kapanan ya da güncellenen program klasörü birkaç saniye tutabilir; bu sürede yeniden denenir.
    let mut attempt = 0;
    let (window, webview) = loop {
        let window = WindowBuilder::new()
            .with_title(TITLE)
            .with_window_icon(Icon::from_resource(1, None).ok())
            .with_inner_size(LogicalSize::new(1280.0, 820.0))
            .build(&event_loop)?;
        let origin = format!("http://{NAME}.localhost/");
        let popup_origin = origin.clone();
        let unloaded = event_loop.create_proxy();
        let (records, pipe, shell, notify) = (vault.clone(), vault.clone(), hub.clone(), emit.clone());
        let reset = hub.clone();
        let inner = origin.clone();
        let built = WebViewBuilder::new_with_web_context(&mut context)
            .with_incognito(true)
            .with_ipc_handler(move |request: Request<String>| {
                if request.uri().to_string().starts_with(&inner) {
                    handle(request.body(), &pipe, &mut shell.lock().unwrap(), &*notify);
                }
            })
            .with_asynchronous_custom_protocol(NAME.into(), move |_, request, responder| {
                let path = asset_path(&request);
                if path == "kayit.json" {
                    let body = serde_json::to_vec(&records.all()).unwrap_or_default();
                    return responder.respond(reply(&path, Cow::Owned(body)));
                }
                let prefix = env!("APP_REMOTE_PREFIX");
                match path.strip_prefix(prefix) {
                    Some(rest) if !prefix.is_empty() => {
                        let url = format!("{}{rest}", env!("APP_REMOTE_URL"));
                        std::thread::spawn(move || {
                            let mut body = Vec::new();
                            responder.respond(match net::get(&url, &mut body) {
                                Ok(()) => reply(&path, Cow::Owned(body)),
                                // İnternet yoksa derleme anındaki kopya verilir.
                                Err(_) => asset(&path),
                            });
                        });
                    }
                    _ => responder.respond(asset(&path)),
                }
            })
            .with_url(format!("{NAME}://localhost/index.html"))
            .with_on_page_load_handler(move |event, url| {
                if matches!(event, PageLoadEvent::Started) {
                    reset.lock().unwrap().reset();
                }
                if matches!(event, PageLoadEvent::Finished) && url == "about:blank" {
                    let _ = unloaded.send_event(Signal::Unloaded);
                }
            })
            .with_clipboard(true)
            .with_initialization_script(BRIDGE)
            .with_hotkeys_zoom(true)
            .with_navigation_handler(move |url| inside(&url, &origin) || open_outside(&url))
            .with_new_window_req_handler(move |url, _| {
                if inside(&url, &popup_origin) {
                    return NewWindowResponse::Allow;
                }
                open_outside(&url);
                NewWindowResponse::Deny
            })
            .build(&window);
        match built {
            Ok(webview) => break (window, webview),
            Err(error) if busy(&error.to_string()) && attempt < 20 => attempt += 1,
            Err(error) => return Err(error.into()),
        }
        drop(window);
        std::thread::sleep(Duration::from_millis(250));
    };

    // Güncellemeye her açılışta bir kez, arayüzü bekletmeden ve sessizce bakılır.
    if let Some(exe) = exe {
        std::thread::spawn(move || {
            update::cleanup("collab-editor", &exe);
            let mut fetch = |url: &str, sink: &mut dyn Write| net::get(url, sink);
            let _ = update::update("collab-editor", &exe, env!("CARGO_PKG_VERSION"), &mut fetch, &update::starts);
        });
    }

    let mut closing: Option<Instant> = None;
    event_loop.run(move |event, _, control| {
        *control = closing.map_or(ControlFlow::Wait, ControlFlow::WaitUntil);
        match event {
            // Sekme kapanırken olduğu gibi sayfaya "pagehide" gelsin, bekleyen kaydını yazsın.
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                if closing.is_some() || webview.load_url("about:blank").is_err() {
                    *control = ControlFlow::Exit;
                } else {
                    window.set_visible(false);
                    closing = Some(Instant::now() + Duration::from_secs(2));
                    *control = ControlFlow::WaitUntil(closing.unwrap());
                }
            }
            // Sayfa boşaldı; başlattığı IndexedDB yazmaları diske insin diye kısa bir süre daha beklenir.
            Event::UserEvent(Signal::Page(value)) if closing.is_none() => {
                let _ = webview.evaluate_script(&format!("window.__beraber?.event({value})"));
            }
            Event::UserEvent(Signal::Unloaded) if closing.is_some() => {
                closing = Some(Instant::now() + Duration::from_millis(500));
                *control = ControlFlow::WaitUntil(closing.unwrap());
            }
            Event::NewEvents(StartCause::ResumeTimeReached { .. }) if closing.is_some() => *control = ControlFlow::Exit,
            _ => {}
        }
    })
}

fn inside(url: &str, origin: &str) -> bool {
    url.starts_with(origin) || url.starts_with("blob:") || url.starts_with("data:") || url.starts_with("about:")
}

/// Dış bağlantılar kullanıcının tarayıcısında açılır; dosya ve başka şemalar açılmaz.
/// Gezinmeyi durdurmak için hep `false` döner.
fn open_outside(url: &str) -> bool {
    if url.starts_with("https://") || url.starts_with("http://") || url.starts_with("mailto:") {
        unsafe {
            windows_sys::Win32::UI::Shell::ShellExecuteW(
                std::ptr::null_mut(),
                wide("open").as_ptr(),
                wide(url).as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
            );
        }
    }
    false
}

fn asset_path(request: &Request<Vec<u8>>) -> String {
    let mut path = decode(request.uri().path().trim_start_matches('/'));
    if path.is_empty() || path.ends_with('/') {
        path.push_str("index.html");
    }
    // Pages'te /<depo>/ altında duran derleme, dosyalarını aynı yoldan ister.
    if !FILES.iter().any(|(file, _)| *file == path)
        && let Some(rest) = path.strip_prefix(NAME).and_then(|rest| rest.strip_prefix('/'))
    {
        path = rest.to_owned();
    }
    path
}

fn decode(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = bytes.get(i + 1..i + 3).filter(|_| bytes[i] == b'%');
        match hex.and_then(|h| u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok()) {
            Some(byte) => {
                out.push(byte);
                i += 3;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Yalnızca exe'nin içine gömülü dosyalar verilir.
fn asset(path: &str) -> Reply {
    let find = |name: &str| FILES.iter().find(|(file, _)| *file == name);
    let empty = |status: u16| Response::builder().status(status);
    match find(path) {
        Some((_, body)) => reply(path, Cow::Borrowed(*body)),
        // "en" gibi sonunda eğik çizgi olmayan klasör adresleri.
        None if find(&format!("{path}/index.html")).is_some() => {
            empty(301).header("Location", format!("/{path}/")).body(Cow::Borrowed(&[][..])).unwrap()
        }
        None => empty(404).body(Cow::Borrowed(&[][..])).unwrap(),
    }
}

fn reply(path: &str, body: Cow<'static, [u8]>) -> Reply {
    let mime = match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "wasm" => "application/wasm",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "woff2" => "font/woff2",
        "txt" | "py" | "sql" => "text/plain; charset=utf-8",
        "xml" => "application/xml",
        "zip" => "application/zip",
        "gz" => "application/gzip",
        _ => "application/octet-stream",
    };
    Response::builder().header("Content-Type", mime).body(body).unwrap()
}

fn message(text: &str) {
    unsafe {
        windows_sys::Win32::UI::WindowsAndMessaging::MessageBoxW(std::ptr::null_mut(), wide(text).as_ptr(), wide(TITLE).as_ptr(), 0x10);
    }
}
