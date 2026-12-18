//! Spike: a window on a daemon URL, with tray, close-to-tray, notifications and autostart.
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

#[tauri::command]
fn report(line: String) {
    println!("SPIKE {line}");
}

#[tauri::command]
fn set_visible(window: tauri::WebviewWindow, visible: bool) {
    let _ = if visible { window.show() } else { window.hide() };
}

struct Target {
    url: tauri::Url,
    probe: Option<String>,
}

fn open(app: &AppHandle, url: tauri::Url) -> tauri::Result<()> {
    let mut window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url)).title("Sockseek").inner_size(1248.0, 758.0);
    if let Some(probe) = &app.state::<Target>().probe {
        window = window.initialization_script(probe);
    }
    window.build().map(|_| ())
}

fn epoch_ms() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis()
}

/// Measures the "no page while in the tray" design: drop the webview, idle, then open it again.
#[tauri::command]
fn tray_cycle(app: AppHandle) {
    std::thread::spawn(move || {
        let mut url = app.state::<Target>().url.clone();
        url.set_fragment(Some("spike-reopen"));
        for idle_seconds in [40, 6, 6] {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.destroy();
            }
            println!("SPIKE {{\"phase\":\"destroyed\"}}");
            std::thread::sleep(std::time::Duration::from_secs(idle_seconds));
            println!("SPIKE {{\"phase\":\"reopen-start\",\"at\":{}}}", epoch_ms());
            open(&app, url.clone()).expect("reopen");
            std::thread::sleep(std::time::Duration::from_secs(8));
        }
    });
}

fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn main() {
    let url: tauri::Url = std::env::args().nth(1).expect("pass the daemon URL").parse().expect("URL");
    let probe = std::env::var("SPIKE_PROBE").ok().map(|path| std::fs::read_to_string(path).expect("probe script"));
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
        .invoke_handler(tauri::generate_handler![report, set_visible, tray_cycle])
        .manage(Target { url: url.clone(), probe })
        .setup(move |app| {
            open(app.handle(), url.clone())?;

            let show_item = MenuItem::with_id(app, "show", "Show Sockseek", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().expect("window icon").clone())
                .tooltip("Sockseek")
                .menu(&Menu::with_items(app, &[&show_item, &quit_item])?)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app);
            println!("SPIKE {{\"phase\":\"tray\",\"ok\":{}}}", tray.is_ok());

            if std::env::var_os("SPIKE_AUTOSTART").is_some() {
                let autostart = app.autolaunch();
                let enabled = autostart.enable().and_then(|_| autostart.is_enabled());
                let entry = app.path().config_dir()?.join("autostart");
                let files: Vec<_> = std::fs::read_dir(&entry)
                    .map(|dir| dir.flatten().map(|file| file.file_name().to_string_lossy().into_owned()).collect())
                    .unwrap_or_default();
                let disabled = autostart.disable();
                println!("SPIKE {{\"phase\":\"autostart\",\"enabled\":\"{enabled:?}\",\"disabled\":\"{disabled:?}\",\"created\":{}}}", files.iter().any(|file| file == "Sockseek.desktop"));
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Close to tray: the page stays connected and keeps notifying.
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .build(tauri::generate_context!())
        .expect("build the shell")
        .run(|_, event| {
            // Having no window is the tray state, not the end of the app.
            if let tauri::RunEvent::ExitRequested { api, code: None, .. } = event {
                api.prevent_exit();
            }
        });
}
