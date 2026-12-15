use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=app.rc");
    println!("cargo:rerun-if-changed=assets/icon.ico");

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let res_obj = out_dir.join("app_res.o");

    let status = Command::new("windres")
        .args(["app.rc", "-O", "coff", "-o"])
        .arg(&res_obj)
        .status()
        .expect("Failed to run windres");

    if !status.success() {
        panic!("windres failed with status: {}", status);
    }

    println!("cargo:rustc-link-arg-bins={}", res_obj.display());
}
