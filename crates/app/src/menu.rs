use std::sync::Arc;

use tauri::{
    AppHandle, Manager, Wry,
    image::Image,
    menu::{Menu, MenuBuilder, MenuEvent, MenuItem, MenuItemBuilder, SubmenuBuilder},
    tray::TrayIconBuilder,
};

use crate::desk::Desk;

const TRAY_ICON: &[u8] = include_bytes!("../icons/tray.png");
pub const TRAY_ID: &str = "blackseal-service";

pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let item = |id: &str, text: &str, keys: &str| {
        let item = MenuItemBuilder::with_id(id, text);
        if keys.is_empty() {
            item
        } else {
            item.accelerator(keys)
        }
        .build(app)
    };
    let main = SubmenuBuilder::new(app, "Blackseal")
        .about(None)
        .item(&item("updates", "Check for updates", "")?)
        .separator()
        .item(&item("settings", "Settings…", "CmdOrCtrl+,")?)
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .item(&item("close", "Close Blackseal", "CmdOrCtrl+Q")?)
        .item(&item(
            "stop",
            "Quit and stop all agents",
            "CmdOrCtrl+Alt+Q",
        )?)
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .item(&item("zoom-reset", "Actual size", "CmdOrCtrl+Alt+0")?)
        .item(&item("zoom-in", "Zoom in", "CmdOrCtrl+Plus")?)
        .item(&item("zoom-out", "Zoom out", "CmdOrCtrl+-")?)
        .separator()
        .fullscreen()
        .build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .separator()
        .close_window()
        .build()?;
    MenuBuilder::new(app)
        .items(&[&main, &edit, &view, &window])
        .build()
}

pub fn build_tray(app: &AppHandle) -> tauri::Result<MenuItem<Wry>> {
    let status = MenuItemBuilder::with_id("tray-status", "Connecting to Blackseal…")
        .enabled(false)
        .build(app)?;
    let open = MenuItemBuilder::with_id("tray-open", "Open Blackseal").build(app)?;
    let settings = MenuItemBuilder::with_id("settings", "Settings…").build(app)?;
    let updates = MenuItemBuilder::with_id("updates", "Check for updates").build(app)?;
    let stop = MenuItemBuilder::with_id("stop", "Quit and stop all agents").build(app)?;
    let menu = MenuBuilder::new(app)
        .item(&status)
        .separator()
        .item(&open)
        .item(&settings)
        .item(&updates)
        .separator()
        .item(&stop)
        .build()?;
    let icon = Image::from_bytes(TRAY_ICON)?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon_templated(icon)
        .tooltip("Blackseal")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .build(app)?;
    Ok(status)
}

pub fn chosen(app: &AppHandle, event: MenuEvent) {
    let desk = Arc::clone(&app.state::<Arc<Desk>>());
    match event.id().as_ref() {
        "tray-open" => desk.show(),
        "settings" => {
            desk.show();
            desk.emit("navigate", r#"{"page":"settings"}"#);
        }
        "updates" => {
            desk.show();
            desk.emit("navigate", r#"{"page":"settings","section":"updates"}"#);
        }
        "close" => desk.hide_to_tray(),
        "stop" => {
            std::thread::spawn(move || desk.stop_everything());
        }
        "zoom-reset" => desk.zoom(0.0),
        "zoom-in" => desk.zoom(0.5),
        "zoom-out" => desk.zoom(-0.5),
        _ => {}
    }
}
