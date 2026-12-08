//! ADR-0221 addendum: `startRun` moved to its own queue behind the `start-run-queue-v1` patch.
//! Every recorded `agentRun` history must still replay: those recorded before the split carry no
//! marker and scheduled `startRun` elsewhere; the one recorded after it carries the marker and
//! scheduled `startRun` on `<workflow queue>-start-activities-v1`.
use aicos_workflows::AgentRun;
use prost_reflect::{DescriptorPool, DynamicMessage};
use std::path::PathBuf;
use temporalio_common::protos::temporal::api::history::v1::{History, history_event::Attributes};
use temporalio_sdk::workflow_replayer::{WorkflowReplayer, WorkflowReplayerOptions};

const MARKER: &str = "start-run-queue-v1";
const AFTER_SPLIT: &str = "agent-run-start-queue.json";

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/histories")
}

fn load(path: &PathBuf) -> History {
    let descriptor =
        DescriptorPool::decode(include_bytes!(env!("TEMPORAL_DESCRIPTOR_SET")).as_ref())
            .unwrap()
            .get_message_by_name("temporal.api.history.v1.History")
            .unwrap();
    let bytes = std::fs::read(path).unwrap();
    let mut json = serde_json::Deserializer::from_slice(&bytes);
    let message = DynamicMessage::deserialize(descriptor, &mut json).unwrap();
    message.transcode_to().unwrap()
}

/// The `startRun` task queue and the patch ids recorded before it was scheduled.
fn start(history: &History) -> (String, Vec<String>) {
    let mut patches = Vec::new();
    for event in &history.events {
        match &event.attributes {
            Some(Attributes::MarkerRecordedEventAttributes(m)) if m.marker_name == "core_patch" => {
                for payload in m.details.values().flat_map(|p| &p.payloads) {
                    let data: serde_json::Value = serde_json::from_slice(&payload.data).unwrap();
                    patches.push(data["id"].as_str().unwrap_or_default().to_owned());
                }
            }
            Some(Attributes::ActivityTaskScheduledEventAttributes(a))
                if a.activity_type
                    .as_ref()
                    .is_some_and(|t| t.name == "startRun") =>
            {
                let queue = a.task_queue.as_ref().unwrap().name.clone();
                return (queue, patches);
            }
            _ => {}
        }
    }
    panic!("the history never scheduled startRun")
}

#[tokio::test]
async fn agent_run_histories_replay_across_the_start_queue_split() {
    let replayer = WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<AgentRun>()
            .unwrap()
            .build(),
    )
    .unwrap();
    let mut files: Vec<_> = std::fs::read_dir(fixtures())
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("agent-run-") && n.ends_with(".json"))
        })
        .collect();
    files.sort();
    let mut before = 0;
    let mut after = 0;
    for file in files {
        let history = load(&file);
        let (queue, patches) = start(&history);
        if file.file_name().unwrap() == AFTER_SPLIT {
            assert_eq!(patches, [MARKER], "{}", file.display());
            assert!(
                queue.ends_with("-start-activities-v1"),
                "{}: {queue}",
                file.display()
            );
            after += 1;
        } else {
            assert!(patches.is_empty(), "{}: {patches:?}", file.display());
            assert!(
                !queue.ends_with("-start-activities-v1"),
                "{}: {queue}",
                file.display()
            );
            before += 1;
        }
        replayer
            .replay_workflow(history.into())
            .await
            .unwrap_or_else(|e| panic!("{} does not replay: {e:?}", file.display()));
    }
    assert!(before > 0, "no history recorded before the split");
    assert_eq!(after, 1, "the history recorded after the split is missing");
}
