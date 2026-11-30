use aicos_stop_reports::Store;
use napi::{Env, Error, Result, Task, bindgen_prelude::AsyncTask};
use napi_derive::napi;

pub struct ReportTask {
    store: Store,
    now: i64,
    operation: String,
}

impl Task for ReportTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<String> {
        let op = serde_json::from_str(&self.operation)
            .map_err(|_| Error::from_reason("invalid stop report request"))?;
        let result = self
            .store
            .execute(op, self.now)
            .map_err(|err| Error::from_reason(err.to_string()))?;
        serde_json::to_string(&result).map_err(|err| Error::from_reason(err.to_string()))
    }

    fn resolve(&mut self, _: Env, result: String) -> Result<String> {
        Ok(result)
    }
}

#[napi]
pub fn stop_report_operation(
    dir: String,
    platform: String,
    pool_id: String,
    now: i64,
    operation: String,
) -> AsyncTask<ReportTask> {
    AsyncTask::new(ReportTask {
        store: Store {
            dir: dir.into(),
            platform,
            pool_id,
        },
        now,
        operation,
    })
}
