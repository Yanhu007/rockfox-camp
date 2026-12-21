#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    rockfox_camp::build()
        .expect("Unable to start Rockfox Camp")
        .run(|_, _| {});
}
