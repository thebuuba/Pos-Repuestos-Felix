fn main() {
    println!("cargo:rerun-if-env-changed=POS_WINDOW_TITLE");
    println!("cargo:rerun-if-env-changed=POS_DATA_FOLDER");
    tauri_build::build();
}
