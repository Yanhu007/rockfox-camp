#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    rockfox_camp::build(tauri::generate_context!(), rockfox_camp::notify)
        .expect("Unable to start Rockfox Camp")
        .run(rockfox_camp::on_event);
}
