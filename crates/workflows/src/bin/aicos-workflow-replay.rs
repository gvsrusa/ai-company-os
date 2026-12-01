#[path = "replay/remote.rs"]
mod remote;
use aicos_workflows::{AgentRun, BaselineCheck, PlanDraft};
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
            .register_workflow::<AgentRun>()?
            .register_workflow::<PlanDraft>()?
            .register_workflow::<BaselineCheck>()?
            .build(),
    )?;
    // The TypeScript and CLI exports use protobuf JSON, including camelCase fields and enum names.
    let descriptor =
        DescriptorPool::decode(include_bytes!(env!("TEMPORAL_DESCRIPTOR_SET")).as_ref())?
            .get_message_by_name("temporal.api.history.v1.History")
            .expect("Temporal history descriptor");
    if files.first().is_some_and(|arg| arg == "--workflow") {
        let request = remote::Read::parse(&files[1..])?;
        request.configure()?;
        let (history, run_id, pages, smaller, closed) = request.history().await?;
        let message = DynamicMessage::decode(
            descriptor,
            prost::Message::encode_to_vec(&history).as_slice(),
        )?;
        let bytes = serde_json::to_vec(&message)?;
        println!(
            "read {} events ({} JSON bytes) of {} run {run_id} in {pages} pages ({smaller} smaller retries); {}",
            history.events.len(),
            bytes.len(),
            request.id,
            if closed { "closed" } else { "still running" }
        );
        if let Some(path) = request.out {
            fs::write(&path, bytes)?;
            println!("wrote {}", path.display());
        }
        replayer.replay_workflow(history.into()).await?;
        println!("replayed: the current workflow code makes the recorded decisions");
        return Ok(());
    }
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
