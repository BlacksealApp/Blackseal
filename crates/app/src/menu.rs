use std::sync::Arc;

use tauri::{
    AppHandle, Manager, Wry,
    menu::{Menu, MenuBuilder, MenuEvent, MenuItemBuilder, SubmenuBuilder},
};

use crate::desk::Desk;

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
        .item(&item("updates", "Check for Updates…", "")?)
        .separator()
        .item(&item("settings", "Settings…", "CmdOrCtrl+,")?)
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .item(&item(
            "stop",
            "Quit and Stop All Agents",
            "CmdOrCtrl+Alt+Q",
        )?)
        .quit_with_text("Quit Blackseal")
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
        .item(&item("zoom-reset", "Actual Size", "CmdOrCtrl+Alt+0")?)
        .item(&item("zoom-in", "Zoom In", "CmdOrCtrl+Plus")?)
        .item(&item("zoom-out", "Zoom Out", "CmdOrCtrl+-")?)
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

pub fn chosen(app: &AppHandle, event: MenuEvent) {
    let desk = Arc::clone(&app.state::<Arc<Desk>>());
    match event.id().as_ref() {
        "settings" => {
            desk.show();
            desk.emit("navigate", r#"{"page":"settings"}"#);
        }
        "stop" => {
            std::thread::spawn(move || desk.stop_everything());
        }
        "zoom-reset" => desk.zoom(0.0),
        "zoom-in" => desk.zoom(0.5),
        "zoom-out" => desk.zoom(-0.5),
        _ => {}
    }
}
