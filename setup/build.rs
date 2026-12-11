use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=setup.rc");
    println!("cargo:rerun-if-changed=../assets/icon.ico");
    println!("cargo:rerun-if-changed=payload.tar.gz");

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let res_obj = out_dir.join("setup_res.o");

    let status = Command::new("windres")
        .args(["setup.rc", "-O", "coff", "-o"])
        .arg(&res_obj)
        .status()
        .expect("Failed to run windres");

    if !status.success() {
        panic!("windres failed");
    }

    println!("cargo:rustc-link-arg-bins={}", res_obj.display());
}
