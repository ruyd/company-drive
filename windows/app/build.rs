// Links the app's icon (assets/app.res, made by windows/scripts/make-icon.py) into the exe.
fn main() {
    println!("cargo:rerun-if-changed=assets/app.res");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let res = std::path::Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("assets/app.res");
        println!("cargo:rustc-link-arg-bins={}", res.display());
    }
}
