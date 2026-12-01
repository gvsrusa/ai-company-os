use log::{Level, LevelFilter, Log, Metadata, Record};
use serde_json::json;

struct Logger;
impl Log for Logger {
    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        metadata.target().starts_with("aicos_private_worker")
            && metadata.level() <= log::max_level()
    }
    fn log(&self, record: &Record<'_>) {
        if self.enabled(record.metadata()) {
            let level = match record.level() {
                Level::Trace => 10,
                Level::Debug => 20,
                Level::Info => 30,
                Level::Warn => 40,
                Level::Error => 50,
            };
            eprintln!(
                "{}",
                json!({"level":level,"time":chrono::Utc::now().timestamp_millis(),"msg":record.args().to_string()})
            );
        }
    }
    fn flush(&self) {}
}
pub fn init(config: &str) {
    let level = match config {
        "trace" => LevelFilter::Trace,
        "debug" => LevelFilter::Debug,
        "info" => LevelFilter::Info,
        "warn" => LevelFilter::Warn,
        "error" => LevelFilter::Error,
        _ => LevelFilter::Off,
    };
    static LOGGER: Logger = Logger;
    log::set_logger(&LOGGER).expect("private worker logger initialized once");
    log::set_max_level(level);
}
