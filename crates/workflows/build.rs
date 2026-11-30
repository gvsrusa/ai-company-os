fn main() {
    let descriptor = std::env::var("DEP_TEMPORALIO_PROTOS_DESCRIPTOR_PATH")
        .expect("Temporal exports the protobuf descriptor set");
    println!("cargo:rerun-if-env-changed=DEP_TEMPORALIO_PROTOS_DESCRIPTOR_PATH");
    println!("cargo:rerun-if-changed={descriptor}");
    println!("cargo:rustc-env=TEMPORAL_DESCRIPTOR_SET={descriptor}");
}
