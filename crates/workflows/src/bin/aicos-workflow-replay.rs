use aicos_workflows::{BaselineCheck, PlanDraft};
use anyhow::{Result, ensure};
use prost_reflect::{DescriptorPool, DynamicMessage};
use std::{env, fs};
use temporalio_common::protos::temporal::api::history::v1::History;
use temporalio_sdk::workflow_replayer::{WorkflowReplayer, WorkflowReplayerOptions};

#[tokio::main]
async fn main() -> Result<()> {
    let files: Vec<_> = env::args_os().skip(1).collect();
    ensure!(
        !files.is_empty(),
        "usage: aicos-workflow-replay HISTORY.json [...]"
    );
    let replayer = WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<PlanDraft>()?
            .register_workflow::<BaselineCheck>()?
            .build(),
    )?;
    // The TypeScript and CLI exports use protobuf JSON, including camelCase fields and enum names.
    let descriptor =
        DescriptorPool::decode(include_bytes!(env!("TEMPORAL_DESCRIPTOR_SET")).as_ref())?
            .get_message_by_name("temporal.api.history.v1.History")
            .expect("Temporal history descriptor");
    for file in files {
        let bytes = fs::read(&file)?;
        let mut json = serde_json::Deserializer::from_slice(&bytes);
        let message = DynamicMessage::deserialize(descriptor.clone(), &mut json)?;
        json.end()?;
        let history: History = message.transcode_to()?;
        replayer.replay_workflow(history.into()).await?;
        println!("replayed {}", file.to_string_lossy());
    }
    Ok(())
}
