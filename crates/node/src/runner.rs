use aicos_sandbox::report::{Output, Runner, classify};
use napi::{
    Error, Result,
    bindgen_prelude::{Either, Null},
};
use napi_derive::napi;

#[napi(object)]
pub struct TestOutput {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Either<i32, Null>,
    pub timed_out: bool,
}

#[napi]
pub fn sandbox_test_outcome(
    runner: String,
    result: Option<TestOutput>,
) -> Result<serde_json::Value> {
    let runner = match runner.as_str() {
        "node_test" => Runner::Node,
        "python_unittest" => Runner::Python,
        _ => return Err(Error::from_reason("unknown test runner")),
    };
    let output = result.as_ref().map(|r| Output {
        stdout: &r.stdout,
        stderr: &r.stderr,
        success: matches!(r.exit_code, Either::A(0)),
        timed_out: r.timed_out,
    });
    serde_json::to_value(classify(runner, output)).map_err(|e| Error::from_reason(e.to_string()))
}
