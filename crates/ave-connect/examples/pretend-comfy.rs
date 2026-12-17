//! Acts like ComfyUI, to try the app without one. Every run takes a few
//! seconds and gives the same files.
//!
//! `cargo run -p ave-connect --features pretend --example pretend-comfy -- 8199 clip.mp4`

use std::path::Path;
use std::time::Duration;

use ave_connect::pretend::Server;
use serde_json::json;

fn main() {
    let mut args = std::env::args().skip(1);
    let port = args.next().expect("a port, and files that every run makes");
    let files = args.map(|path| {
        let name = Path::new(&path).file_name().expect("a file");
        let name = name.to_string_lossy().into_owned();
        (name, std::fs::read(&path).expect("a file that can be read"))
    });
    let files: Vec<_> = files.collect();
    let makes: Vec<_> = files
        .iter()
        .map(|(n, f)| (n.as_str(), f.as_slice()))
        .collect();
    let server = Server::at(&format!("127.0.0.1:{port}"), &makes);
    server.state().takes = Duration::from_secs(4);
    // What making zooms sharper needs.
    let model =
        |name: &str| json!({"input": {"required": {"model": [[name]], "device": [["cuda:0"]]}}});
    server.state().memory = 32 << 30;
    server.state().nodes = json!({
        "SeedVR2VideoUpscaler": {}, "VHS_LoadVideo": {}, "VHS_VideoCombine": {},
        "SeedVR2LoadDiTModel": model("seedvr2_ema_3b_fp16.safetensors"),
        "SeedVR2LoadVAEModel": model("vae.safetensors"),
    });
    println!("Listening on {}", server.address);
    loop {
        std::thread::park();
    }
}
