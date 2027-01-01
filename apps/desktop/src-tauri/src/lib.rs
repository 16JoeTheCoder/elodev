mod commands;
mod contracts;
mod db;
mod elo_engine;
mod pack_loader;
mod python_worker;
mod sync_client;
mod updater;

pub fn run() {
    commands::plugins(tauri::Builder::default())
        .setup(|app| commands::setup(app))
        .invoke_handler(tauri::generate_handler![
            commands::cmd_run_code,
            commands::cmd_submit_rating,
            commands::cmd_next_problem,
            commands::cmd_get_skill_tree,
            commands::cmd_set_placement,
            commands::cmd_recalibrate_difficulty,
            commands::cmd_sync_packs,
            commands::cmd_autocomplete_python,
            commands::cmd_get_profile,
            commands::cmd_start_loopback_claim,
            commands::cmd_get_reference_solution,
            commands::cmd_save_draft,
            commands::cmd_load_draft,
            commands::cmd_get_preferences,
            commands::cmd_set_preferences,
            commands::cmd_check_update
        ])
        .run(tauri::generate_context!())
        .expect("error while running Elodev");
}
