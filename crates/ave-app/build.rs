//! Puts `Info.plist` into the program. macOS ends apps that ask for the camera
//! or the microphone without saying what for. There is no bundle identifier in
//! it, as the system then expects a whole app folder and ends this program.

fn main() {
    println!("cargo::rerun-if-changed=Info.plist");
    if std::env::var("CARGO_CFG_TARGET_OS").is_ok_and(|os| os == "macos") {
        let folder = std::env::var("CARGO_MANIFEST_DIR").expect("set by Cargo");
        let section = "-Wl,-sectcreate,__TEXT,__info_plist";
        println!("cargo::rustc-link-arg-bins={section},{folder}/Info.plist");
    }
}
