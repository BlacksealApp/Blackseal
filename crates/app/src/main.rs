#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod client;
mod desk;
mod mac;
mod media;
#[cfg(target_os = "macos")]
mod menu;
mod relay;
mod update;
mod vault;
mod voice;

use std::{error::Error, path::PathBuf, sync::Arc};

use tauri::{
    Manager, RunEvent, State, WindowEvent,
    ipc::{Channel, InvokeResponseBody, Response},
};

use desk::Desk;

#[tauri::command]
async fn action(desk: State<'_, Arc<Desk>>, op: String, args: String) -> Result<Response, String> {
    let desk = Arc::clone(&desk);
    tauri::async_runtime::spawn_blocking(move || desk.perform(&op, &args))
        .await
        .map_err(|error| error.to_string())?
        .map(Response::new)
}

#[tauri::command]
fn write(desk: State<'_, Arc<Desk>>, id: &str, text: &str) {
    desk.notify("write", &serde_json::json!({ "id": id, "text": text }));
}

#[tauri::command]
fn resize(desk: State<'_, Arc<Desk>>, id: &str, cols: u32, rows: u32) {
    desk.notify(
        "resize",
        &serde_json::json!({ "id": id, "cols": cols, "rows": rows }),
    );
}

#[tauri::command]
fn listen(desk: State<'_, Arc<Desk>>, channel: Channel<InvokeResponseBody>) {
    desk.listen(channel);
}

#[tauri::command]
fn seen(desk: State<'_, Arc<Desk>>, on: bool) {
    desk.seen(on);
}

fn resolve_data(live: bool, verify_only: bool) -> Result<PathBuf, Box<dyn Error>> {
    if verify_only {
        return Ok(std::env::temp_dir().join("blackseal-verify-startup"));
    }
    std::env::var_os("BLACKSEAL_DATA")
        .map(PathBuf::from)
        .or_else(|| {
            if !live {
                return None;
            }
            #[cfg(target_os = "windows")]
            {
                std::env::var_os("LOCALAPPDATA")
                    .map(PathBuf::from)
                    .or_else(|| std::env::home_dir().map(|home| home.join("AppData/Local")))
                    .map(|dir| dir.join("Blackseal"))
            }
            #[cfg(not(target_os = "windows"))]
            {
                std::env::home_dir().map(|home| home.join("Library/Application Support/Blackseal"))
            }
        })
        .ok_or_else(|| {
            "Set BLACKSEAL_DATA to a test folder. This preview never opens live data.".into()
        })
}

fn build_app(
    context: tauri::Context<tauri::Wry>,
    data: PathBuf,
    single_instance: bool,
) -> Result<tauri::App<tauri::Wry>, tauri::Error> {
    let updater_enabled = update::config_pubkey(context.config()).is_some();
    let builder = tauri::Builder::default();
    let builder = if single_instance {
        builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            app.state::<Arc<Desk>>().show();
        }))
    } else {
        builder
    };
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            action, write, resize, listen, seen
        ])
        .setup(move |app| {
            let desk = Arc::new(Desk::new(app.handle().clone(), data));
            app.manage(Arc::clone(&desk));
            #[cfg(target_os = "macos")]
            {
                app.set_menu(menu::build(app.handle())?)?;
                app.on_menu_event(menu::chosen);
                if let Ok(status) = menu::build_tray(app.handle()) {
                    desk.set_tray_status(status);
                }
            }
            desk.create()?;
            desk.guard();
            Ok(())
        })
        .on_window_event(|window, event| {
            let desk = window.state::<Arc<Desk>>();
            match event {
                #[cfg(target_os = "macos")]
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    window.hide().ok();
                    desk.hush();
                }
                #[cfg(not(target_os = "macos"))]
                WindowEvent::CloseRequested { .. } => {
                    desk.hush();
                }
                WindowEvent::Resized(_) => desk.sync_fullscreen(),
                WindowEvent::Focused(false) => desk.hush_if_minimized(),
                _ => {}
            }
        });
    let builder = if updater_enabled {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    } else {
        builder
    };
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|page| {
        let desk = Arc::clone(&page.state::<Arc<Desk>>());
        std::thread::spawn(move || desk.crashed());
        page.reload().ok();
    });
    builder.build(context)
}

fn main() -> Result<(), Box<dyn Error>> {
    let verify_only = std::env::args_os().any(|arg| arg == "--verify-startup");
    let context = tauri::generate_context!();
    let live = context.config().identifier == desk::LIVE;
    let data = resolve_data(live, verify_only)?;
    let app = build_app(context, data, !verify_only)?;
    if verify_only {
        return Ok(());
    }
    app.run(|app, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => app.state::<Arc<Desk>>().show(),
        RunEvent::Exit => app.state::<Arc<Desk>>().close(),
        _ => {}
    });
    Ok(())
}
