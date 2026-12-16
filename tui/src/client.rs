//! Reconnecting client used by local Unix-socket and remote WebSocket modes.

use crate::layout::{layout_graph, GraphLayout};
use crate::protocol::{
    encode_request, parse_server_message, ClientRequest, PageKind, ServerMessage, PROTOCOL_ID,
};
use crate::state::types::{
    as_artifact_ref, ArtifactRef, ChildConversationSelector, DefinitionSnapshot, Manifest,
    RunState, SessionSegmentAttemptLink, SessionSegmentSummary, StepRecord, WorkflowDisplay,
};
use anyhow::{Context, Result};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
#[cfg(windows)]
use tokio::net::windows::named_pipe::ClientOptions;
#[cfg(unix)]
use tokio::net::UnixStream;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

#[derive(Debug, Clone, PartialEq)]
pub struct RemotePageData {
    pub start: u64,
    pub total: u64,
    pub items: Vec<Value>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ChildConversationPages {
    pub entries: Option<RemotePageData>,
    pub events: Option<RemotePageData>,
    pub replay_checkpoint: Option<Value>,
    pub unavailable: Option<String>,
}

pub struct RemoteView {
    pub revision: u64,
    pub graph_revision: u64,
    generation: u64,
    pub manifest: Manifest,
    pub state: RunState,
    pub display: WorkflowDisplay,
    pub graph_steps: Vec<StepRecord>,
    pub taken_transitions: Vec<String>,
    pub graph_cursor: u64,
    pub step_start: u64,
    pub step_total: u64,
    pub snapshot: Option<DefinitionSnapshot>,
    pub graph_layout: Option<GraphLayout>,
    pub events: Vec<Value>,
    pub trace_start: u64,
    pub trace_total: u64,
    pub session_binding: Option<Value>,
    pub session_entries: Vec<Value>,
    pub session_entry_start: u64,
    pub session_entry_total: u64,
    pub session_events: Vec<Value>,
    pub session_event_start: u64,
    pub session_event_total: u64,
    pub session_events_malformed: bool,
    pub session_events_torn_tail: bool,
    pub session_capture: Option<Value>,
    pub session_replay_checkpoint: Option<Value>,
    pub session_segments: Vec<SessionSegmentSummary>,
    pub child_pages: BTreeMap<ChildConversationSelector, ChildConversationPages>,
    pub settings_scopes: Vec<Value>,
    pub settings_start: u64,
    pub settings_total: u64,
    pub follow_up_queue: Option<Value>,
    pub follow_up_start: u64,
    pub follow_up_total: u64,
    pub update_start: u64,
    pub update_total: u64,
    pub live: bool,
    pub possibly_interrupted: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
enum ContentState {
    #[default]
    Absent,
    Pending,
    Ready(String),
    Invalid(String),
}

impl ContentState {
    fn as_deref(&self) -> Option<&str> {
        match self {
            Self::Ready(content) => Some(content),
            Self::Absent | Self::Pending | Self::Invalid(_) => None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct ViewContent {
    definition: ContentState,
    graph_history: ContentState,
    display_reason: ContentState,
}

enum DecodeOutcome {
    Ready(Box<RemoteView>),
    PendingContent,
    Invalid(String),
}

fn decode_view(
    revision: u64,
    generation: u64,
    raw: &Value,
    content: &ViewContent,
) -> DecodeOutcome {
    let graph_revision = raw
        .get("graphRevision")
        .and_then(Value::as_u64)
        .unwrap_or(revision);
    let Some(manifest_value) = raw.get("manifest") else {
        return DecodeOutcome::Invalid("manifest is missing".to_string());
    };
    let Ok(manifest) = serde_json::from_value::<Manifest>(manifest_value.clone()) else {
        return DecodeOutcome::Invalid("manifest has invalid required fields".to_string());
    };
    let Some(state_value) = raw.get("state") else {
        return DecodeOutcome::Invalid("state is missing".to_string());
    };
    let Ok(state) = serde_json::from_value::<RunState>(state_value.clone()) else {
        return DecodeOutcome::Invalid("state has invalid required fields".to_string());
    };
    let Some(display_value) = raw.get("display") else {
        return DecodeOutcome::Invalid("display is missing".to_string());
    };
    let Ok(mut display) = serde_json::from_value::<WorkflowDisplay>(display_value.clone()) else {
        return DecodeOutcome::Invalid("display has invalid required fields".to_string());
    };

    for item in [
        &content.definition,
        &content.graph_history,
        &content.display_reason,
    ] {
        if let ContentState::Invalid(error) = item {
            return DecodeOutcome::Invalid(error.clone());
        }
    }
    if [
        &content.definition,
        &content.graph_history,
        &content.display_reason,
    ]
    .iter()
    .any(|item| matches!(item, ContentState::Pending))
    {
        return DecodeOutcome::PendingContent;
    }
    if display_reason_artifact(raw).is_some() {
        let Some(reason_content) = display_reason_value(raw, content.display_reason.as_deref())
        else {
            return DecodeOutcome::Invalid("display reason content is invalid".to_string());
        };
        display.reason_content = Some(reason_content);
    }
    let graph_history = graph_history_value(raw, content.graph_history.as_deref());
    if graph_history_artifact(raw).is_some() && graph_history.is_none() {
        return DecodeOutcome::Invalid("workflow graph history is invalid".to_string());
    }
    let graph_steps = graph_history
        .as_ref()
        .and_then(|value| value.get("steps"))
        .and_then(|value| serde_json::from_value(value.clone()).ok())
        .or_else(|| {
            raw.get("graphSteps")
                .and_then(|value| serde_json::from_value(value.clone()).ok())
        })
        .unwrap_or_else(|| state.steps.clone());
    let taken_transitions = graph_history
        .as_ref()
        .and_then(|value| value.get("transitions"))
        .and_then(|value| serde_json::from_value(value.clone()).ok())
        .or_else(|| {
            raw.get("takenTransitions")
                .and_then(|value| serde_json::from_value(value.clone()).ok())
        })
        .unwrap_or_default();
    let graph_cursor = raw
        .get("graphCursor")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| state.steps.len().saturating_sub(1) as u64);
    let step_start = raw.get("stepStart").and_then(Value::as_u64).unwrap_or(0);
    let step_total = raw
        .get("stepTotal")
        .and_then(Value::as_u64)
        .unwrap_or(state.steps.len() as u64);
    let Some(workflow_value) = workflow_definition_value(raw, content.definition.as_deref()) else {
        return DecodeOutcome::Invalid("workflow definition is missing or invalid".to_string());
    };
    let Ok(snapshot) = serde_json::from_value::<DefinitionSnapshot>(workflow_value) else {
        return DecodeOutcome::Invalid(
            "workflow definition has invalid required fields".to_string(),
        );
    };
    let snapshot = Some(snapshot);
    let graph_layout = raw
        .get("graphScene")
        .and_then(|value| serde_json::from_value(value.clone()).ok())
        .or_else(|| snapshot.as_ref().map(layout_graph));
    let events = page_items(raw, "/tracePage/items");
    let trace_start = pointer_u64(raw, "/tracePage/start");
    let trace_total = pointer_u64(raw, "/tracePage/total").max(events.len() as u64);
    let session_binding = raw
        .pointer("/session/binding")
        .cloned()
        .filter(|v| !v.is_null());
    let session_entries = page_items(raw, "/session/entryPage/items");
    let session_entry_start = pointer_u64(raw, "/session/entryPage/start");
    let session_entry_total =
        pointer_u64(raw, "/session/entryPage/total").max(session_entries.len() as u64);
    let session_events = page_items(raw, "/session/eventPage/items");
    let session_event_start = pointer_u64(raw, "/session/eventPage/start");
    let session_event_total =
        pointer_u64(raw, "/session/eventPage/total").max(session_events.len() as u64);
    let settings_scopes = raw
        .get("settingsScopes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let follow_up_queue = raw.get("followUpQueue").cloned().filter(|v| !v.is_null());
    let session_segments = match decode_session_segments(raw.pointer("/session/segments")) {
        Ok(segments) => segments,
        Err(()) => {
            return DecodeOutcome::Invalid("session segments are invalid".to_string());
        }
    };
    let child_pages = decode_child_pages(raw.get("childPages"));
    let update_total = raw
        .get("updateTotal")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| {
            state
                .updates
                .as_ref()
                .map_or(0, |updates| updates.len() as u64)
        });
    DecodeOutcome::Ready(Box::new(RemoteView {
        revision,
        graph_revision,
        generation,
        manifest,
        state,
        display,
        graph_steps,
        taken_transitions,
        graph_cursor,
        step_start,
        step_total,
        snapshot,
        graph_layout,
        events,
        trace_start,
        trace_total,
        session_binding,
        session_entries,
        session_entry_start,
        session_entry_total,
        session_events,
        session_event_start,
        session_event_total,
        session_events_malformed: raw
            .pointer("/session/integrity/malformed")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        session_events_torn_tail: raw
            .pointer("/session/integrity/tornTail")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        session_capture: raw
            .pointer("/session/capture")
            .cloned()
            .filter(|v| !v.is_null()),
        session_replay_checkpoint: raw
            .pointer("/session/replayCheckpoint")
            .cloned()
            .filter(|v| !v.is_null()),
        session_segments,
        child_pages,
        settings_start: raw
            .get("settingsStart")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        settings_total: raw
            .get("settingsTotal")
            .and_then(Value::as_u64)
            .unwrap_or(settings_scopes.len() as u64),
        settings_scopes,
        follow_up_start: raw
            .get("followUpStart")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        follow_up_total: raw
            .get("followUpTotal")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        follow_up_queue,
        update_start: raw.get("updateStart").and_then(Value::as_u64).unwrap_or(0),
        update_total,
        live: raw.get("live").and_then(Value::as_bool).unwrap_or(false),
        possibly_interrupted: raw
            .get("possiblyInterrupted")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    }))
}

fn decode_session_segments(value: Option<&Value>) -> Result<Vec<SessionSegmentSummary>, ()> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = value.as_array() else {
        return Err(());
    };
    items.iter().map(decode_session_segment).collect()
}

fn decode_session_segment(value: &Value) -> Result<SessionSegmentSummary, ()> {
    let object = value.as_object().ok_or(())?;
    let kind = object
        .get("kind")
        .and_then(Value::as_str)
        .filter(|kind| matches!(*kind, "origin" | "child" | "postWorkflow"))
        .ok_or(())?
        .to_string();
    let capture_key = optional_string_field(object, "captureKey")?;
    if kind == "child" && !capture_key.as_deref().is_some_and(valid_child_capture_key) {
        return Err(());
    }
    let attempt_id = optional_string_field(object, "attemptId")?;
    let node_id = optional_string_field(object, "nodeId")?;
    let session_id = object
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or("")
        .to_string();
    let session_key = string_field(object, "sessionKey");
    let session_file = string_field(object, "sessionFile");
    let session_file_available = object
        .get("sessionFileAvailable")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let session_resume_command = string_field(object, "sessionResumeCommand");
    let (capture_status, capture_failure_code, capture_failure_message) =
        decode_segment_capture(object.get("session").or_else(|| object.get("capture")));
    let (integrity_status, integrity_diagnostics) =
        decode_segment_integrity(object.get("integrity"), &capture_status);
    let attempts = decode_segment_attempts(object.get("attempts"))?;
    Ok(SessionSegmentSummary {
        kind,
        capture_key,
        attempt_id,
        node_id,
        session_id,
        session_key,
        session_file,
        session_file_available,
        session_resume_command,
        capture_status,
        capture_failure_code,
        capture_failure_message,
        integrity_status,
        integrity_diagnostics,
        attempts,
    })
}

fn valid_child_capture_key(key: &str) -> bool {
    if let Some(session_key) = key.strip_prefix("child-session:") {
        return valid_session_key(session_key);
    }
    key.strip_prefix("child:").is_some_and(|attempt_id| {
        !attempt_id.is_empty() && !attempt_id.chars().any(char::is_whitespace)
    })
}

fn valid_session_key(value: &str) -> bool {
    if value.is_empty() || value.len() > 200 || value == "." || value == ".." {
        return false;
    }
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

fn optional_string_field(
    object: &serde_json::Map<String, Value>,
    key: &str,
) -> Result<Option<String>, ()> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if !value.is_empty() => Ok(Some(value.clone())),
        Some(Value::String(_)) => Err(()),
        Some(_) => Err(()),
    }
}

fn string_field(object: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn decode_segment_capture(value: Option<&Value>) -> (String, Option<String>, Option<String>) {
    let Some(value) = value else {
        return ("unavailable".to_string(), None, None);
    };
    if value.is_null() {
        return ("unavailable".to_string(), None, None);
    }
    let Some(object) = value.as_object() else {
        return ("invalid".to_string(), None, None);
    };
    let status = match object.get("status").and_then(Value::as_str) {
        Some("recording") => "recording",
        Some("complete") => "complete",
        Some("failed") => "failed",
        _ => "invalid",
    };
    let failure = object.get("failure").and_then(Value::as_object);
    let code = failure
        .and_then(|failure| failure.get("code"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let message = failure
        .and_then(|failure| failure.get("message"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    (status.to_string(), code, message)
}

fn decode_segment_integrity(value: Option<&Value>, capture_status: &str) -> (String, Vec<String>) {
    let Some(value) = value else {
        return (
            if capture_status == "failed" {
                "failed"
            } else {
                "unavailable"
            }
            .to_string(),
            Vec::new(),
        );
    };
    if value.is_null() {
        return (
            if capture_status == "failed" {
                "failed"
            } else {
                "unavailable"
            }
            .to_string(),
            Vec::new(),
        );
    }
    let Some(object) = value.as_object() else {
        return (
            "invalid".to_string(),
            vec!["session integrity summary is malformed".to_string()],
        );
    };
    let status = match object.get("status").and_then(Value::as_str) {
        Some("unavailable" | "recording" | "complete" | "failed" | "invalid") => object
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("invalid"),
        _ => "invalid",
    };
    let diagnostics = match object.get("diagnostics").and_then(Value::as_array) {
        Some(items) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect::<Vec<_>>(),
        None => Vec::new(),
    };
    (status.to_string(), diagnostics)
}

fn decode_segment_attempts(value: Option<&Value>) -> Result<Vec<SessionSegmentAttemptLink>, ()> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = value.as_array() else {
        return Err(());
    };
    items
        .iter()
        .map(|item| {
            let object = item.as_object().ok_or(())?;
            let attempt_id = object
                .get("attemptId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or(())?
                .to_string();
            let node_id = object
                .get("nodeId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or(())?
                .to_string();
            Ok(SessionSegmentAttemptLink {
                attempt_id,
                node_id,
                first_entry_id: optional_string_field(object, "firstEntryId")?,
                last_entry_id: optional_string_field(object, "lastEntryId")?,
                prompt_entry_id: optional_string_field(object, "promptEntryId")?,
                response_entry_id: optional_string_field(object, "responseEntryId")?,
            })
        })
        .collect()
}

fn decode_page_data(value: Option<&Value>) -> Option<RemotePageData> {
    let object = value?.as_object()?;
    let start = object.get("start")?.as_u64()?;
    let total = object.get("total")?.as_u64()?;
    let items = object.get("items")?.as_array()?.clone();
    Some(RemotePageData {
        start,
        total,
        items,
    })
}

fn decode_child_pages(
    value: Option<&Value>,
) -> BTreeMap<ChildConversationSelector, ChildConversationPages> {
    let mut pages = BTreeMap::new();
    let Some(items) = value.and_then(Value::as_array) else {
        return pages;
    };
    for item in items {
        let Some(object) = item.as_object() else {
            continue;
        };
        let Some(segment_key) = object
            .get("segmentKey")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        let attempt_id = match object.get("attemptId") {
            None | Some(Value::Null) => None,
            Some(Value::String(value)) if !value.is_empty() => Some(value.clone()),
            Some(_) => continue,
        };
        let selector = ChildConversationSelector {
            segment_key: segment_key.to_string(),
            attempt_id,
        };
        pages.insert(
            selector,
            ChildConversationPages {
                entries: decode_page_data(object.get("entries")),
                events: decode_page_data(object.get("events")),
                replay_checkpoint: object
                    .get("replayCheckpoint")
                    .cloned()
                    .filter(|value| !value.is_null()),
                unavailable: object
                    .get("unavailable")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string),
            },
        );
    }
    pages
}

fn page_items(raw: &Value, pointer: &str) -> Vec<Value> {
    raw.pointer(pointer)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn pointer_u64(raw: &Value, pointer: &str) -> u64 {
    raw.pointer(pointer).and_then(Value::as_u64).unwrap_or(0)
}

fn workflow_definition_artifact(raw: &Value) -> Option<ArtifactRef> {
    let workflow = raw.get("workflow")?;
    as_artifact_ref(workflow).or_else(|| workflow.get("content").and_then(as_artifact_ref))
}

fn workflow_definition_value(raw: &Value, content: Option<&str>) -> Option<Value> {
    let workflow = raw.get("workflow")?;
    if workflow_definition_artifact(raw).is_some() {
        return serde_json::from_str(content?).ok();
    }
    Some(workflow.clone())
}

fn graph_history_artifact(raw: &Value) -> Option<ArtifactRef> {
    raw.get("graphHistory").and_then(as_artifact_ref)
}

fn graph_history_value(raw: &Value, content: Option<&str>) -> Option<Value> {
    let history = raw.get("graphHistory")?;
    if graph_history_artifact(raw).is_some() {
        return serde_json::from_str(content?).ok();
    }
    Some(history.clone())
}

fn display_reason_artifact(raw: &Value) -> Option<ArtifactRef> {
    raw.pointer("/display/reasonContent")
        .and_then(as_artifact_ref)
}

fn display_reason_value(raw: &Value, content: Option<&str>) -> Option<Value> {
    let reason = raw.pointer("/display/reasonContent")?;
    let Some(artifact) = display_reason_artifact(raw) else {
        return Some(reason.clone());
    };
    match artifact.media_type.as_str() {
        "text/plain" => Some(Value::String(content?.to_string())),
        "application/json" => serde_json::from_str(content?).ok(),
        _ => None,
    }
}

fn workflow_definition_content(
    state: &mut Shared,
    run_id: &str,
    raw: &Value,
) -> (ContentState, bool) {
    let Some(artifact) = workflow_definition_artifact(raw) else {
        return (ContentState::Absent, false);
    };
    referenced_content(
        state,
        run_id,
        artifact,
        &["application/json"],
        "workflow definition",
    )
}

fn graph_history_content(state: &mut Shared, run_id: &str, raw: &Value) -> (ContentState, bool) {
    let Some(artifact) = graph_history_artifact(raw) else {
        return (ContentState::Absent, false);
    };
    referenced_content(
        state,
        run_id,
        artifact,
        &["application/json"],
        "workflow graph history",
    )
}

fn display_reason_content(state: &mut Shared, run_id: &str, raw: &Value) -> (ContentState, bool) {
    let Some(artifact) = display_reason_artifact(raw) else {
        return (ContentState::Absent, false);
    };
    referenced_content(
        state,
        run_id,
        artifact,
        &["text/plain", "application/json"],
        "workflow display reason",
    )
}

fn referenced_content(
    state: &mut Shared,
    run_id: &str,
    artifact: ArtifactRef,
    accepted_media_types: &[&str],
    label: &str,
) -> (ContentState, bool) {
    let key = (run_id.to_string(), artifact.path.clone());
    match state.artifacts.get(&key).cloned() {
        Some(ArtifactEntry::Ready(content)) => {
            let valid = accepted_media_types.contains(&artifact.media_type.as_str())
                && content.len() as u64 == artifact.bytes
                && hex_sha256(content.as_bytes()) == artifact.sha256;
            if valid {
                return (ContentState::Ready(content), false);
            }
            let artifact_error = format!("{label} content does not match its reference");
            state
                .artifacts
                .insert(key, ArtifactEntry::Error(artifact_error));
            (
                ContentState::Invalid(format!("{label} content is invalid")),
                false,
            )
        }
        Some(ArtifactEntry::Error(_)) => (
            ContentState::Invalid(format!("{label} content is invalid")),
            false,
        ),
        Some(ArtifactEntry::Loading(_)) => (ContentState::Pending, false),
        None => {
            state
                .artifacts
                .insert(key.clone(), ArtifactEntry::Loading(Vec::new()));
            state.content_requests.insert(key, 0);
            (ContentState::Pending, true)
        }
    }
}

#[derive(Debug, Clone)]
enum ArtifactEntry {
    Loading(Vec<u8>),
    Ready(String),
    Error(String),
}

struct RunListAssembly {
    revision: String,
    total: u64,
    items: Vec<Value>,
}

#[derive(Debug, Clone)]
struct PageRequestMeta {
    run_id: String,
    kind: PageKind,
    cursor: u64,
    segment_key: Option<String>,
    attempt_id: Option<String>,
}

#[derive(Default)]
struct Shared {
    connected: bool,
    connecting: bool,
    reconnect_attempt: u32,
    error: Option<String>,
    summaries: Vec<Value>,
    run_list: Option<RunListAssembly>,
    run_list_request: Option<(String, u64)>,
    raw_views: HashMap<String, (u64, u64, u64, Value)>,
    next_view_generation: u64,
    watched: HashSet<String>,
    page_requests: HashMap<(String, PageKind), u64>,
    child_page_requests: HashMap<(String, String, Option<String>, PageKind), u64>,
    page_request_ids: HashMap<String, PageRequestMeta>,
    content_requests: HashMap<(String, String), u64>,
    artifacts: HashMap<(String, String), ArtifactEntry>,
}

#[derive(Clone)]
enum Endpoint {
    WebSocket(String),
    Local(PathBuf),
}

fn discard_run_state(shared: &mut Shared, run_id: &str) {
    shared.raw_views.remove(run_id);
    shared
        .page_requests
        .retain(|(candidate, _), _| candidate != run_id);
    shared
        .child_page_requests
        .retain(|(candidate, _, _, _), _| candidate != run_id);
    shared
        .page_request_ids
        .retain(|_, meta| meta.run_id != run_id);
    shared
        .content_requests
        .retain(|(candidate, _), _| candidate != run_id);
    shared
        .artifacts
        .retain(|(candidate, _), _| candidate != run_id);
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum CachedDecodeState {
    PendingContent,
    Invalid(String),
}

pub struct RemoteRuns {
    shared: Arc<Mutex<Shared>>,
    wake: Option<mpsc::UnboundedSender<()>>,
    worker: Option<JoinHandle<()>>,
    decoded: HashMap<String, RemoteView>,
    decode_states: HashMap<String, (u64, CachedDecodeState)>,
}

impl RemoteRuns {
    pub fn connect(url: &str) -> Result<Self> {
        Self::start(Endpoint::WebSocket(url.to_string()))
    }

    pub fn connect_local(path: &Path) -> Result<Self> {
        Self::start(Endpoint::Local(path.to_path_buf()))
    }

    fn start(endpoint: Endpoint) -> Result<Self> {
        let shared = Arc::new(Mutex::new(Shared {
            connecting: true,
            ..Shared::default()
        }));
        let (wake_tx, wake_rx) = mpsc::unbounded_channel();
        let task_shared = Arc::clone(&shared);
        let worker = std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");
            runtime.block_on(run_reconnecting(endpoint, task_shared, wake_rx));
        });
        let _ = wake_tx.send(());
        Ok(Self {
            shared,
            wake: Some(wake_tx),
            worker: Some(worker),
            decoded: HashMap::new(),
            decode_states: HashMap::new(),
        })
    }

    pub fn connected(&self) -> bool {
        self.shared.lock().unwrap().connected
    }

    pub fn status_label(&self) -> &'static str {
        let shared = self.shared.lock().unwrap();
        if shared.connected {
            "connected"
        } else if shared.reconnect_attempt > 0 {
            "reconnecting"
        } else if shared.connecting {
            "connecting"
        } else {
            "disconnected"
        }
    }

    pub fn error(&self) -> Option<String> {
        self.shared.lock().unwrap().error.clone()
    }

    pub fn summaries(&self) -> Vec<Value> {
        self.shared.lock().unwrap().summaries.clone()
    }

    pub fn watch(&mut self, run_id: &str) {
        let mut shared = self.shared.lock().unwrap();
        let old: Vec<String> = shared.watched.drain().collect();
        for old_id in old {
            if old_id != run_id {
                discard_run_state(&mut shared, &old_id);
                self.decoded.remove(&old_id);
                self.decode_states.remove(&old_id);
            }
        }
        shared.watched.insert(run_id.to_string());
        drop(shared);
        self.wake();
    }

    pub fn request_page(&self, run_id: &str, kind: PageKind, cursor: u64) {
        self.shared
            .lock()
            .unwrap()
            .page_requests
            .insert((run_id.to_string(), kind), cursor);
        self.wake();
    }

    pub fn request_child_page(
        &self,
        run_id: &str,
        selector: &ChildConversationSelector,
        kind: PageKind,
        cursor: u64,
    ) {
        let mut state = self.shared.lock().unwrap();
        state
            .child_page_requests
            .retain(|(candidate_run, segment, attempt, _), _| {
                candidate_run != run_id
                    || (segment == &selector.segment_key && attempt == &selector.attempt_id)
            });
        state.child_page_requests.insert(
            (
                run_id.to_string(),
                selector.segment_key.clone(),
                selector.attempt_id.clone(),
                kind,
            ),
            cursor,
        );
        drop(state);
        self.wake();
    }

    pub fn request_artifact(&self, run_id: &str, path: &str) {
        let key = (run_id.to_string(), path.to_string());
        let mut shared = self.shared.lock().unwrap();
        if shared.artifacts.contains_key(&key) {
            return;
        }
        shared
            .artifacts
            .insert(key.clone(), ArtifactEntry::Loading(Vec::new()));
        shared.content_requests.insert(key, 0);
        drop(shared);
        self.wake();
    }

    pub fn artifact_snapshot(
        &self,
        run_id: &str,
    ) -> HashMap<String, std::result::Result<String, String>> {
        self.shared
            .lock()
            .unwrap()
            .artifacts
            .iter()
            .filter(|((candidate, _), _)| candidate == run_id)
            .filter_map(|((_, path), entry)| {
                let value = match entry {
                    ArtifactEntry::Loading(_) => return None,
                    ArtifactEntry::Ready(content) => Ok(content.clone()),
                    ArtifactEntry::Error(error) => Err(error.clone()),
                };
                Some((path.clone(), value))
            })
            .collect()
    }

    pub fn view(&mut self, run_id: &str) -> Option<&RemoteView> {
        let raw = self.shared.lock().unwrap().raw_views.get(run_id).cloned();
        let Some((_, revision, generation, raw)) = raw else {
            self.decoded.remove(run_id);
            self.decode_states.remove(run_id);
            return None;
        };
        if self
            .decoded
            .get(run_id)
            .is_some_and(|view| view.generation == generation)
        {
            self.decode_states.remove(run_id);
            return self.decoded.get(run_id);
        }
        if self
            .decode_states
            .get(run_id)
            .is_some_and(|(cached_generation, _)| *cached_generation == generation)
        {
            return self.decoded.get(run_id);
        }

        let (content, requested) = {
            let mut shared = self.shared.lock().unwrap();
            let (definition, definition_requested) =
                workflow_definition_content(&mut shared, run_id, &raw);
            let (graph_history, graph_requested) = graph_history_content(&mut shared, run_id, &raw);
            let (display_reason, display_reason_requested) =
                display_reason_content(&mut shared, run_id, &raw);
            (
                ViewContent {
                    definition,
                    graph_history,
                    display_reason,
                },
                definition_requested || graph_requested || display_reason_requested,
            )
        };
        if requested {
            self.wake();
        }
        match decode_view(revision, generation, &raw, &content) {
            DecodeOutcome::Ready(decoded) => {
                self.decoded.insert(run_id.to_string(), *decoded);
                self.decode_states.remove(run_id);
            }
            DecodeOutcome::PendingContent => {
                self.decode_states.insert(
                    run_id.to_string(),
                    (generation, CachedDecodeState::PendingContent),
                );
            }
            DecodeOutcome::Invalid(reason) => {
                self.decoded.remove(run_id);
                self.decode_states.insert(
                    run_id.to_string(),
                    (
                        generation,
                        CachedDecodeState::Invalid(format!(
                            "Workflow run snapshot is invalid: {reason}."
                        )),
                    ),
                );
            }
        }
        self.decoded.get(run_id)
    }

    pub fn view_error(&self, run_id: &str) -> Option<String> {
        self.decode_states
            .get(run_id)
            .and_then(|(_, state)| match state {
                CachedDecodeState::Invalid(error) => Some(error.clone()),
                CachedDecodeState::PendingContent => None,
            })
    }

    fn wake(&self) {
        if let Some(wake) = &self.wake {
            let _ = wake.send(());
        }
    }
}

impl Drop for RemoteRuns {
    fn drop(&mut self) {
        self.wake.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

async fn run_reconnecting(
    endpoint: Endpoint,
    shared: Arc<Mutex<Shared>>,
    mut wake: mpsc::UnboundedReceiver<()>,
) {
    let mut attempt = 0u32;
    loop {
        {
            let mut state = shared.lock().unwrap();
            state.connected = false;
            state.connecting = true;
            state.reconnect_attempt = attempt;
        }
        let result = match &endpoint {
            Endpoint::WebSocket(url) => run_websocket(url, Arc::clone(&shared), &mut wake).await,
            Endpoint::Local(path) => run_local(path, Arc::clone(&shared), &mut wake).await,
        };
        if wake.is_closed() {
            return;
        }
        {
            let mut state = shared.lock().unwrap();
            state.connected = false;
            state.connecting = false;
            state.error = Some(match result {
                Ok(()) => "connection closed".to_string(),
                Err(error) => format!("{error:#}"),
            });
        }
        attempt = attempt.saturating_add(1);
        let delay = (250u64.saturating_mul(1u64 << attempt.min(5))).min(10_000);
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(delay)) => {}
            message = wake.recv() => if message.is_none() { return; }
        }
    }
}

async fn run_websocket(
    url: &str,
    shared: Arc<Mutex<Shared>>,
    wake: &mut mpsc::UnboundedReceiver<()>,
) -> Result<()> {
    let (socket, _) = tokio_tungstenite::connect_async(url)
        .await
        .with_context(|| format!("connecting to {url}"))?;
    let (mut sink, mut stream) = socket.split();
    let mut sent = HashSet::new();
    let mut counter = 0u64;
    loop {
        for request in reconcile_requests(&shared, &mut sent, &mut counter) {
            let text = encode_request(&request).map_err(anyhow::Error::msg)?;
            sink.send(Message::Text(text.into())).await?;
        }
        tokio::select! {
            message = stream.next() => {
                let Some(message) = message else { return Ok(()) };
                match message? {
                    Message::Text(text) => handle_server_message(text.as_ref(), &shared)?,
                    Message::Close(_) => return Ok(()),
                    Message::Ping(payload) => sink.send(Message::Pong(payload)).await?,
                    Message::Pong(_) => {}
                    Message::Binary(_) | Message::Frame(_) => anyhow::bail!("server frame must be text"),
                }
            }
            message = wake.recv() => {
                if message.is_none() { return Ok(()); }
            }
            _ = tokio::time::sleep(Duration::from_millis(250)) => {}
        }
    }
}

async fn run_local(
    path: &Path,
    shared: Arc<Mutex<Shared>>,
    wake: &mut mpsc::UnboundedReceiver<()>,
) -> Result<()> {
    #[cfg(unix)]
    {
        let socket = UnixStream::connect(path)
            .await
            .with_context(|| format!("connecting to workflow server {}", path.display()))?;
        run_local_connection(socket, shared, wake).await
    }
    #[cfg(windows)]
    {
        let socket = ClientOptions::new()
            .open(path)
            .with_context(|| format!("connecting to workflow server {}", path.display()))?;
        run_local_connection(socket, shared, wake).await
    }
    #[cfg(not(any(unix, windows)))]
    anyhow::bail!("local workflow server transport is not supported on this platform");
}

async fn run_local_connection<S>(
    socket: S,
    shared: Arc<Mutex<Shared>>,
    wake: &mut mpsc::UnboundedReceiver<()>,
) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (read, mut write) = tokio::io::split(socket);
    let mut lines = BufReader::new(read).lines();
    let mut sent = HashSet::new();
    let mut counter = 0u64;
    loop {
        for request in reconcile_requests(&shared, &mut sent, &mut counter) {
            let text = encode_request(&request).map_err(anyhow::Error::msg)?;
            write.write_all(text.as_bytes()).await?;
            write.write_all(b"\n").await?;
            write.flush().await?;
        }
        tokio::select! {
            line = lines.next_line() => {
                let Some(line) = line? else { return Ok(()) };
                handle_server_message(&line, &shared)?;
            }
            message = wake.recv() => {
                if message.is_none() { return Ok(()); }
            }
            _ = tokio::time::sleep(Duration::from_millis(250)) => {}
        }
    }
}

fn reconcile_requests(
    shared: &Arc<Mutex<Shared>>,
    sent: &mut HashSet<String>,
    counter: &mut u64,
) -> Vec<ClientRequest> {
    let (watched, pages, child_pages, contents, revisions, run_list_request) = {
        let state = shared.lock().unwrap();
        (
            state.watched.clone(),
            state.page_requests.clone(),
            state.child_page_requests.clone(),
            state.content_requests.clone(),
            state
                .raw_views
                .iter()
                .map(|(run_id, (_, revision, _, _))| (run_id.clone(), *revision))
                .collect::<HashMap<_, _>>(),
            state.run_list_request.clone(),
        )
    };
    let mut requests = Vec::new();
    let mut page_metas: Vec<(String, PageRequestMeta)> = Vec::new();
    if !sent.contains("runs") {
        requests.push(request(
            counter,
            "view.runs.watch",
            None,
            json!({"subscriptionId":"runs"}),
        ));
        sent.insert("runs".to_string());
    }
    sent.retain(|key| {
        !key.starts_with("runs-page:")
            || run_list_request
                .as_ref()
                .is_some_and(|(revision, cursor)| key == &format!("runs-page:{revision}:{cursor}"))
    });
    if let Some((revision, cursor)) = run_list_request {
        let key = format!("runs-page:{revision}:{cursor}");
        if sent.insert(key) {
            requests.push(request(
                counter,
                "view.runs.page",
                None,
                json!({"revision":revision,"cursor":cursor}),
            ));
        }
    }
    let removals: Vec<String> = sent
        .iter()
        .filter_map(|id| id.strip_prefix("run:").map(str::to_string))
        .filter(|run_id| !watched.contains(run_id))
        .collect();
    for run_id in removals {
        requests.push(request(
            counter,
            "view.run.unwatch",
            Some(&run_id),
            json!({"subscriptionId":format!("run:{run_id}")}),
        ));
        sent.remove(&format!("run:{run_id}"));
    }
    for run_id in watched {
        let subscription = format!("run:{run_id}");
        if sent.insert(subscription.clone()) {
            requests.push(request(
                counter,
                "view.run.watch",
                Some(&run_id),
                json!({"subscriptionId":subscription}),
            ));
        }
    }
    let desired_page_keys = pages
        .iter()
        .map(|((run_id, kind), cursor)| {
            let revision = revisions.get(run_id).copied().unwrap_or(0);
            format!("page:{run_id}:{}:{cursor}:{revision}", page_name(*kind))
        })
        .collect::<HashSet<_>>();
    sent.retain(|key| !key.starts_with("page:") || desired_page_keys.contains(key));
    for ((run_id, kind), cursor) in pages {
        let revision = revisions.get(&run_id).copied().unwrap_or(0);
        let key = format!("page:{run_id}:{}:{cursor}:{revision}", page_name(kind));
        if sent.insert(key) {
            let page_request = request(
                counter,
                "view.page",
                Some(&run_id),
                json!({"kind":page_name(kind),"cursor":cursor}),
            );
            page_metas.push((
                page_request.request_id.clone(),
                PageRequestMeta {
                    run_id: run_id.clone(),
                    kind,
                    cursor,
                    segment_key: None,
                    attempt_id: None,
                },
            ));
            requests.push(page_request);
        }
    }
    let desired_child_page_keys = child_pages
        .iter()
        .map(|((run_id, segment, attempt, kind), cursor)| {
            let revision = revisions.get(run_id).copied().unwrap_or(0);
            format!(
                "child-page:{run_id}:{segment}:{}:{}:{cursor}:{revision}",
                attempt.as_deref().unwrap_or(""),
                page_name(*kind)
            )
        })
        .collect::<HashSet<_>>();
    sent.retain(|key| !key.starts_with("child-page:") || desired_child_page_keys.contains(key));
    for ((run_id, segment, attempt, kind), cursor) in child_pages {
        let revision = revisions.get(&run_id).copied().unwrap_or(0);
        let key = format!(
            "child-page:{run_id}:{segment}:{}:{}:{cursor}:{revision}",
            attempt.as_deref().unwrap_or(""),
            page_name(kind)
        );
        if sent.insert(key) {
            let mut payload = json!({
                "kind": page_name(kind),
                "cursor": cursor,
                "segmentKey": segment
            });
            if let Some(attempt_id) = attempt.as_ref() {
                payload["attemptId"] = json!(attempt_id);
            }
            let page_request = request(counter, "view.page", Some(&run_id), payload);
            page_metas.push((
                page_request.request_id.clone(),
                PageRequestMeta {
                    run_id: run_id.clone(),
                    kind,
                    cursor,
                    segment_key: Some(segment),
                    attempt_id: attempt,
                },
            ));
            requests.push(page_request);
        }
    }
    if !page_metas.is_empty() {
        let mut state = shared.lock().unwrap();
        for (request_id, meta) in page_metas {
            state.page_request_ids.insert(request_id, meta);
        }
    }
    let desired_content_keys = contents
        .iter()
        .map(|((run_id, path), offset)| format!("content:{run_id}:{path}:{offset}"))
        .collect::<HashSet<_>>();
    sent.retain(|key| !key.starts_with("content:") || desired_content_keys.contains(key));
    for ((run_id, path), offset) in contents {
        let key = format!("content:{run_id}:{path}:{offset}");
        if sent.insert(key) {
            requests.push(request(
                counter,
                "view.content",
                Some(&run_id),
                json!({"path":path,"offset":offset}),
            ));
        }
    }
    requests
}

fn request(
    counter: &mut u64,
    operation: &str,
    run_id: Option<&str>,
    payload: Value,
) -> ClientRequest {
    *counter = counter.wrapping_add(1);
    let id = format!("piw-{}-{counter}", std::process::id());
    ClientRequest {
        schema: PROTOCOL_ID.to_string(),
        message_type: "request".to_string(),
        request_id: id.clone(),
        client_id: format!("piw-{}", std::process::id()),
        operation: operation.to_string(),
        idempotency_key: id,
        run_id: run_id.map(str::to_string),
        expected_revision: None,
        payload,
    }
}

fn handle_server_message(text: &str, shared: &Arc<Mutex<Shared>>) -> Result<()> {
    match parse_server_message(text).map_err(anyhow::Error::msg)? {
        ServerMessage::Hello(_) => {
            // The protocol schema is the compatibility contract, so a server from another package
            // version still connects. `parse_server_message` validates the schema and requires a
            // non-empty `packageVersion`, which stays available as a diagnostic.
            let mut state = shared.lock().unwrap();
            state.connected = true;
            state.connecting = false;
            state.reconnect_attempt = 0;
            state.error = None;
        }
        ServerMessage::Event(event) => match event.event.as_str() {
            "runs" => {
                start_run_list(&mut shared.lock().unwrap(), &event.payload)?;
            }
            "run_snapshot" => {
                let Some(run_id) = event.run_id else {
                    return Ok(());
                };
                store_snapshot(
                    &mut shared.lock().unwrap(),
                    run_id,
                    event.revision.unwrap_or(0),
                    event.payload,
                );
            }
            _ => {}
        },
        ServerMessage::Response(response) => {
            let page_meta = shared
                .lock()
                .unwrap()
                .page_request_ids
                .remove(&response.request_id);
            if response.outcome == "unavailable"
                || response.outcome == "rejected"
                || response.outcome == "notFound"
            {
                let message = response
                    .error
                    .unwrap_or_else(|| format!("workflow request was {}", response.outcome));
                let child_page = page_meta
                    .as_ref()
                    .is_some_and(|meta| meta.segment_key.is_some());
                if child_page {
                    if let Some(meta) = page_meta.as_ref() {
                        let mut state = shared.lock().unwrap();
                        mark_child_page_unavailable(&mut state, meta, message);
                    }
                } else {
                    shared.lock().unwrap().error = Some(message);
                }
            } else if let Some(receipt) = response.receipt {
                match receipt.get("schema").and_then(Value::as_str) {
                    Some("pi-workflows.run-list-page.v1") => {
                        if response.outcome == "accepted" {
                            merge_run_list(&mut shared.lock().unwrap(), &receipt)?;
                        } else {
                            shared.lock().unwrap().run_list_request = None;
                        }
                    }
                    Some("pi-workflows.run-page.v1") => {
                        if response.outcome == "accepted" {
                            merge_page_with_request(
                                &mut shared.lock().unwrap(),
                                &receipt,
                                page_meta.as_ref(),
                            )?;
                        }
                    }
                    Some("pi-workflows.content-chunk.v1") => {
                        merge_content(&mut shared.lock().unwrap(), &receipt)?;
                    }
                    _ => {}
                }
            }
        }
    }
    Ok(())
}

fn start_run_list(state: &mut Shared, page: &Value) -> Result<()> {
    let revision = page
        .get("revision")
        .and_then(Value::as_str)
        .context("run list page has no revision")?
        .to_string();
    let start = page
        .get("start")
        .and_then(Value::as_u64)
        .context("run list page has no start")?;
    let total = page
        .get("total")
        .and_then(Value::as_u64)
        .context("run list page has no total")?;
    let items = page
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .context("run list page items are not an array")?;
    anyhow::ensure!(start == 0, "run list snapshot does not start at zero");
    anyhow::ensure!(
        items.len() as u64 <= total,
        "run list page exceeds its total"
    );
    if items.len() as u64 == total {
        state.summaries = items;
        state.run_list = None;
        state.run_list_request = None;
    } else {
        anyhow::ensure!(!items.is_empty(), "run list page made no progress");
        let cursor = items.len() as u64;
        state.run_list = Some(RunListAssembly {
            revision: revision.clone(),
            total,
            items,
        });
        state.run_list_request = Some((revision, cursor));
    }
    Ok(())
}

fn merge_run_list(state: &mut Shared, page: &Value) -> Result<()> {
    let revision = page
        .get("revision")
        .and_then(Value::as_str)
        .context("run list page has no revision")?;
    let start = page
        .get("start")
        .and_then(Value::as_u64)
        .context("run list page has no start")?;
    let total = page
        .get("total")
        .and_then(Value::as_u64)
        .context("run list page has no total")?;
    let items = page
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .context("run list page items are not an array")?;
    let Some(assembly) = state.run_list.as_mut() else {
        return Ok(());
    };
    if assembly.revision != revision {
        return Ok(());
    }
    let expected = assembly.items.len() as u64;
    anyhow::ensure!(
        start == expected,
        "run list page does not continue the snapshot"
    );
    anyhow::ensure!(
        total == assembly.total,
        "run list total changed while paging"
    );
    anyhow::ensure!(!items.is_empty(), "run list page made no progress");
    assembly.items.extend(items);
    anyhow::ensure!(
        assembly.items.len() as u64 <= assembly.total,
        "run list page exceeds its total"
    );
    if assembly.items.len() as u64 == assembly.total {
        state.summaries = std::mem::take(&mut assembly.items);
        state.run_list = None;
        state.run_list_request = None;
    } else {
        state.run_list_request = Some((revision.to_string(), assembly.items.len() as u64));
    }
    Ok(())
}

fn merge_content(state: &mut Shared, receipt: &Value) -> Result<()> {
    let run_id = receipt
        .get("runId")
        .and_then(Value::as_str)
        .context("content chunk has no runId")?;
    let path = receipt
        .get("path")
        .and_then(Value::as_str)
        .context("content chunk has no path")?;
    let offset = receipt
        .get("offset")
        .and_then(Value::as_u64)
        .context("content chunk has no offset")?;
    let next_offset = receipt
        .get("nextOffset")
        .and_then(Value::as_u64)
        .context("content chunk has no nextOffset")?;
    let total = receipt
        .get("bytes")
        .and_then(Value::as_u64)
        .context("content chunk has no byte total")?;
    let sha256 = receipt
        .get("sha256")
        .and_then(Value::as_str)
        .context("content chunk has no digest")?;
    let complete = receipt
        .get("complete")
        .and_then(Value::as_bool)
        .context("content chunk has no completion marker")?;
    let data = BASE64
        .decode(
            receipt
                .get("data")
                .and_then(Value::as_str)
                .context("content chunk has no data")?,
        )
        .context("content chunk is not valid base64")?;
    let key = (run_id.to_string(), path.to_string());
    let Some(entry) = state.artifacts.remove(&key) else {
        return Ok(());
    };
    let ArtifactEntry::Loading(mut bytes) = entry else {
        state.artifacts.insert(key, entry);
        return Ok(());
    };
    if bytes.len() as u64 != offset || offset.saturating_add(data.len() as u64) != next_offset {
        state.artifacts.insert(
            key.clone(),
            ArtifactEntry::Error("workflow content chunk offset is invalid".to_string()),
        );
        state.content_requests.remove(&key);
        bump_view_generation(state, run_id);
        return Ok(());
    }
    bytes.extend_from_slice(&data);
    if complete {
        let digest = hex_sha256(&bytes);
        if bytes.len() as u64 != total || next_offset != total || digest != sha256 {
            state.artifacts.insert(
                key.clone(),
                ArtifactEntry::Error("workflow content digest does not match".to_string()),
            );
        } else {
            match String::from_utf8(bytes) {
                Ok(content) => {
                    state
                        .artifacts
                        .insert(key.clone(), ArtifactEntry::Ready(content));
                }
                Err(_) => {
                    state.artifacts.insert(
                        key.clone(),
                        ArtifactEntry::Error("workflow content is not UTF-8".to_string()),
                    );
                }
            }
        }
        state.content_requests.remove(&key);
        bump_view_generation(state, run_id);
    } else {
        state
            .artifacts
            .insert(key.clone(), ArtifactEntry::Loading(bytes));
        state.content_requests.insert(key, next_offset);
    }
    Ok(())
}

fn hex_sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(test)]
fn merge_page(state: &mut Shared, receipt: &Value) -> Result<()> {
    merge_page_with_request(state, receipt, None)
}

fn merge_page_with_request(
    state: &mut Shared,
    receipt: &Value,
    meta: Option<&PageRequestMeta>,
) -> Result<()> {
    anyhow::ensure!(
        receipt.get("schema").and_then(Value::as_str) == Some("pi-workflows.run-page.v1"),
        "run page schema is invalid"
    );
    let run_id = receipt
        .get("runId")
        .and_then(Value::as_str)
        .context("run page has no runId")?;
    let kind = receipt
        .get("kind")
        .and_then(Value::as_str)
        .context("run page has no kind")?;
    let page_kind = page_kind(kind).context("run page kind is invalid")?;
    let cursor = receipt
        .get("cursor")
        .and_then(Value::as_u64)
        .context("run page has no cursor")?;
    let revision = receipt
        .get("revision")
        .and_then(Value::as_u64)
        .context("run page has no revision")?;
    let start = receipt
        .get("start")
        .and_then(Value::as_u64)
        .context("run page has no start")?;
    let total = receipt
        .get("total")
        .and_then(Value::as_u64)
        .context("run page has no total")?;
    let items = receipt
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .context("run page items are not an array")?;
    anyhow::ensure!(
        start.saturating_add(items.len() as u64) <= total,
        "run page items are outside its total"
    );
    let selector = receipt_selector(receipt, page_kind)?;
    if let Some(meta) = meta {
        anyhow::ensure!(
            meta.run_id == run_id && meta.kind == page_kind && meta.cursor == cursor,
            "run page response does not match its request"
        );
        let expected = meta
            .segment_key
            .as_ref()
            .map(|segment| (segment.clone(), meta.attempt_id.clone()));
        anyhow::ensure!(
            selector == expected,
            "run page selector echo does not match its request"
        );
        if meta.segment_key.is_some() {
            let selector = selector.context("child run page has no selector")?;
            let key = (
                run_id.to_string(),
                selector.0.clone(),
                selector.1.clone(),
                page_kind,
            );
            if state.child_page_requests.get(&key) != Some(&cursor) {
                return Ok(());
            }
            let Some((_, view_revision, generation, view)) = state.raw_views.get_mut(run_id) else {
                return Ok(());
            };
            if *view_revision != revision {
                return Ok(());
            }
            merge_child_page_in_view(
                view,
                &selector,
                kind,
                start,
                total,
                items,
                receipt.get("replayCheckpoint"),
            )?;
            *generation = generation.wrapping_add(1);
            return Ok(());
        }
        if state.page_requests.get(&(run_id.to_string(), page_kind)) != Some(&cursor) {
            return Ok(());
        }
        let Some((_, view_revision, generation, view)) = state.raw_views.get_mut(run_id) else {
            return Ok(());
        };
        if *view_revision != revision {
            return Ok(());
        }
        apply_origin_page(view, kind, start, total, items, receipt)?;
        *generation = generation.wrapping_add(1);
        return Ok(());
    }
    anyhow::ensure!(
        selector.is_none(),
        "run page selector echo has no matching request"
    );
    if state.page_requests.get(&(run_id.to_string(), page_kind)) != Some(&cursor) {
        return Ok(());
    }
    let Some((_, view_revision, generation, view)) = state.raw_views.get_mut(run_id) else {
        return Ok(());
    };
    if *view_revision != revision {
        return Ok(());
    }
    apply_origin_page(view, kind, start, total, items, receipt)?;
    *generation = generation.wrapping_add(1);
    Ok(())
}

fn receipt_selector(receipt: &Value, kind: PageKind) -> Result<Option<(String, Option<String>)>> {
    let segment = match receipt.get("segmentKey") {
        None => None,
        Some(Value::String(value)) if !value.is_empty() => Some(value.clone()),
        Some(_) => anyhow::bail!("run page segmentKey is invalid"),
    };
    let attempt = match receipt.get("attemptId") {
        None => None,
        Some(Value::String(value)) if !value.is_empty() => Some(value.clone()),
        Some(_) => anyhow::bail!("run page attemptId is invalid"),
    };
    if attempt.is_some() && segment.is_none() {
        anyhow::bail!("run page attemptId requires segmentKey");
    }
    if (segment.is_some() || attempt.is_some())
        && kind != PageKind::SessionEntries
        && kind != PageKind::SessionEvents
    {
        anyhow::bail!("run page selector is only valid for session pages");
    }
    Ok(segment.map(|segment| (segment, attempt)))
}

fn apply_origin_page(
    view: &mut Value,
    kind: &str,
    start: u64,
    total: u64,
    items: Vec<Value>,
    receipt: &Value,
) -> Result<()> {
    match kind {
        "steps" => {
            view["graphSteps"] = receipt
                .get("graphSteps")
                .cloned()
                .unwrap_or_else(|| Value::Array(items.clone()));
            view["stepStart"] = json!(start);
            view["stepTotal"] = json!(total);
            view["graphCursor"] = receipt.get("graphCursor").cloned().unwrap_or(json!(0));
            view["takenTransitions"] = receipt
                .get("takenTransitions")
                .cloned()
                .unwrap_or_else(|| json!([]));
            if let Some(workflow_state) = view.get_mut("state").and_then(Value::as_object_mut) {
                workflow_state.insert("steps".to_string(), Value::Array(items));
            }
        }
        "trace" | "trace_at_step" => {
            view["tracePage"] = json!({"start":start,"total":total,"items":items});
        }
        "session_entries" | "session_events" => {
            let session = view
                .get_mut("session")
                .and_then(Value::as_object_mut)
                .context("run view has no session object")?;
            session.insert(
                if kind == "session_entries" {
                    "entryPage".to_string()
                } else {
                    "eventPage".to_string()
                },
                json!({"start":start,"total":total,"items":items}),
            );
            if kind == "session_events" {
                session.insert(
                    "replayCheckpoint".to_string(),
                    receipt
                        .get("replayCheckpoint")
                        .cloned()
                        .unwrap_or(Value::Null),
                );
            }
        }
        "settings" => {
            view["settingsScopes"] = Value::Array(items);
            view["settingsStart"] = json!(start);
            view["settingsTotal"] = json!(total);
        }
        "follow_ups" => {
            if !view.get("followUpQueue").is_some_and(Value::is_object) {
                view["followUpQueue"] = json!({});
            }
            if let Some(queue) = view.get_mut("followUpQueue").and_then(Value::as_object_mut) {
                queue.insert("items".to_string(), Value::Array(items));
            }
            view["followUpStart"] = json!(start);
            view["followUpTotal"] = json!(total);
        }
        "updates" => {
            view["updates"] = Value::Array(items.clone());
            view["updateStart"] = json!(start);
            view["updateTotal"] = json!(total);
            if let Some(workflow_state) = view.get_mut("state").and_then(Value::as_object_mut) {
                workflow_state.insert("updates".to_string(), Value::Array(items));
            }
        }
        _ => anyhow::bail!("unsupported run page kind {kind}"),
    }
    Ok(())
}

fn merge_child_page_in_view(
    view: &mut Value,
    selector: &(String, Option<String>),
    kind: &str,
    start: u64,
    total: u64,
    items: Vec<Value>,
    replay_checkpoint: Option<&Value>,
) -> Result<()> {
    let root = view
        .as_object_mut()
        .context("run view is not an object for child pages")?;
    if !root.get("childPages").is_some_and(Value::is_array) {
        root.insert("childPages".to_string(), json!([]));
    }
    let pages = root
        .get_mut("childPages")
        .and_then(Value::as_array_mut)
        .context("run view child page cache is invalid")?;
    let index = pages.iter().position(|entry| {
        let Some(object) = entry.as_object() else {
            return false;
        };
        object.get("segmentKey").and_then(Value::as_str) == Some(selector.0.as_str())
            && match (&selector.1, object.get("attemptId")) {
                (None, None | Some(Value::Null)) => true,
                (Some(expected), Some(Value::String(actual))) => expected == actual,
                _ => false,
            }
    });
    let entry_index = match index {
        Some(index) => index,
        None => {
            pages.push(json!({
                "segmentKey":selector.0,
                "attemptId":selector.1
            }));
            pages.len() - 1
        }
    };
    let entry = pages
        .get_mut(entry_index)
        .and_then(Value::as_object_mut)
        .context("run view child page cache entry is invalid")?;
    entry.insert("unavailable".to_string(), Value::Null);
    if kind == "session_entries" {
        entry.insert(
            "entries".to_string(),
            json!({"start":start,"total":total,"items":items}),
        );
    } else if kind == "session_events" {
        entry.insert(
            "events".to_string(),
            json!({"start":start,"total":total,"items":items}),
        );
        entry.insert(
            "replayCheckpoint".to_string(),
            replay_checkpoint.cloned().unwrap_or(Value::Null),
        );
    } else {
        anyhow::bail!("unsupported child run page kind {kind}");
    }
    Ok(())
}

fn mark_child_page_unavailable(state: &mut Shared, meta: &PageRequestMeta, message: String) {
    let Some(segment_key) = meta.segment_key.as_ref() else {
        return;
    };
    let Some((_, _, generation, view)) = state.raw_views.get_mut(&meta.run_id) else {
        return;
    };
    let Some(root) = view.as_object_mut() else {
        return;
    };
    if !root.get("childPages").is_some_and(Value::is_array) {
        root.insert("childPages".to_string(), json!([]));
    }
    let Some(pages) = root.get_mut("childPages").and_then(Value::as_array_mut) else {
        return;
    };
    let index = pages.iter().position(|entry| {
        let Some(object) = entry.as_object() else {
            return false;
        };
        object.get("segmentKey").and_then(Value::as_str) == Some(segment_key.as_str())
            && match (&meta.attempt_id, object.get("attemptId")) {
                (None, None | Some(Value::Null)) => true,
                (Some(expected), Some(Value::String(actual))) => expected == actual,
                _ => false,
            }
    });
    let entry_index = match index {
        Some(index) => index,
        None => {
            pages.push(json!({
                "segmentKey":segment_key,
                "attemptId":meta.attempt_id
            }));
            pages.len() - 1
        }
    };
    let Some(entry) = pages.get_mut(entry_index).and_then(Value::as_object_mut) else {
        return;
    };
    let bounded: String = message.chars().take(300).collect();
    entry.insert("unavailable".to_string(), json!(bounded));
    *generation = generation.wrapping_add(1);
}

fn bump_view_generation(state: &mut Shared, run_id: &str) {
    if let Some((_, _, generation, _)) = state.raw_views.get_mut(run_id) {
        *generation = generation.wrapping_add(1);
    }
}

fn store_snapshot(state: &mut Shared, run_id: String, event_revision: u64, value: Value) {
    state.next_view_generation = state.next_view_generation.wrapping_add(1);
    let generation = state.next_view_generation;
    let view_revision = value
        .get("revision")
        .and_then(Value::as_u64)
        .unwrap_or(event_revision);
    state
        .raw_views
        .insert(run_id, (event_revision, view_revision, generation, value));
}

fn page_kind(value: &str) -> Option<PageKind> {
    match value {
        "steps" => Some(PageKind::Steps),
        "trace" => Some(PageKind::Trace),
        "trace_at_step" => Some(PageKind::TraceAtStep),
        "session_entries" => Some(PageKind::SessionEntries),
        "session_events" => Some(PageKind::SessionEvents),
        "settings" => Some(PageKind::Settings),
        "follow_ups" => Some(PageKind::FollowUps),
        "updates" => Some(PageKind::Updates),
        _ => None,
    }
}

fn page_name(kind: PageKind) -> &'static str {
    match kind {
        PageKind::Steps => "steps",
        PageKind::Trace => "trace",
        PageKind::TraceAtStep => "trace_at_step",
        PageKind::SessionEntries => "session_entries",
        PageKind::SessionEvents => "session_events",
        PageKind::Settings => "settings",
        PageKind::FollowUps => "follow_ups",
        PageKind::Updates => "updates",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{apply_patch, PatchOp};
    use crate::render::{render_graph, render_graph_lines, GraphNodeStyle, GraphView};

    fn ready(outcome: DecodeOutcome) -> RemoteView {
        match outcome {
            DecodeOutcome::Ready(view) => *view,
            DecodeOutcome::PendingContent => panic!("view should not need content"),
            DecodeOutcome::Invalid(error) => panic!("view should decode: {error}"),
        }
    }

    fn control_fixture() -> Value {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("repository root")
            .join("protocol/fixtures/run-view-controls-v1.json");
        serde_json::from_slice(&std::fs::read(path).expect("control fixture"))
            .expect("valid control fixture")
    }

    fn agent_snapshot() -> Value {
        control_fixture()["agentSnapshot"].clone()
    }

    fn remote_runs(shared: Arc<Mutex<Shared>>) -> RemoteRuns {
        RemoteRuns {
            shared,
            wake: None,
            worker: None,
            decoded: HashMap::new(),
            decode_states: HashMap::new(),
        }
    }

    fn hello_message() -> String {
        hello_message_with(PROTOCOL_ID, "0.0.1-other-package")
    }

    fn hello_message_with(schema: &str, package_version: &str) -> String {
        crate::protocol::canonical_json(&json!({
            "schema":schema,
            "type":"hello",
            "connectionId":"test-connection",
            "packageVersion":package_version
        }))
        .unwrap()
    }

    fn snapshot_message(snapshot: Value) -> String {
        crate::protocol::canonical_json(&json!({
            "schema":PROTOCOL_ID,
            "type":"event",
            "subscriptionId":"run:run-agent-controls",
            "event":"run_snapshot",
            "revision":4,
            "runId":"run-agent-controls",
            "payload":snapshot
        }))
        .unwrap()
    }

    #[test]
    fn accepts_a_hello_from_another_package_version() {
        let shared = Arc::new(Mutex::new(Shared::default()));
        handle_server_message(&hello_message_with(PROTOCOL_ID, "99.0.0"), &shared).unwrap();

        let state = shared.lock().unwrap();
        assert!(state.connected);
        assert!(!state.connecting);
        assert!(state.error.is_none());
    }

    #[test]
    fn rejects_a_hello_from_another_protocol_schema_or_without_a_version() {
        for message in [
            hello_message_with("pi-workflows.client.v2", "0.1.0"),
            hello_message_with(PROTOCOL_ID, ""),
        ] {
            let shared = Arc::new(Mutex::new(Shared::default()));
            let error = handle_server_message(&message, &shared).unwrap_err();
            assert_eq!(error.to_string(), "invalid client hello");
            assert!(!shared.lock().unwrap().connected);
        }
    }

    #[test]
    fn missing_run_watch_sets_a_visible_client_error() {
        let shared = Arc::new(Mutex::new(Shared::default()));
        let message = crate::protocol::canonical_json(&json!({
            "schema": PROTOCOL_ID,
            "type": "response",
            "requestId": "watch-missing",
            "outcome": "notFound",
            "error": "Workflow run not found"
        }))
        .unwrap();
        handle_server_message(&message, &shared).unwrap();
        assert_eq!(
            shared.lock().unwrap().error.as_deref(),
            Some("Workflow run not found")
        );
    }

    #[test]
    fn decodes_the_exact_agent_control_snapshot() {
        let raw = agent_snapshot();
        let view = ready(decode_view(4, 1, &raw, &ViewContent::default()));

        assert_eq!(
            view.display.controls,
            vec!["pause", "cancel", "update", "submit"]
        );
        assert_eq!(view.display.active_node(&view.state), None);
    }

    #[test]
    fn malformed_required_snapshot_sections_are_invalid() {
        for (section, reason) in [
            ("manifest", "manifest has invalid required fields"),
            ("state", "state has invalid required fields"),
            ("display", "display has invalid required fields"),
            (
                "workflow",
                "workflow definition has invalid required fields",
            ),
        ] {
            let mut raw = agent_snapshot();
            raw[section] = json!({});
            assert!(matches!(
                decode_view(4, 1, &raw, &ViewContent::default()),
                DecodeOutcome::Invalid(error) if error == reason
            ));
        }
    }

    #[test]
    fn invalid_inline_snapshot_fields_take_priority_over_pending_content() {
        let mut raw = agent_snapshot();
        raw["display"]["controls"] = json!([42]);
        let content = ViewContent {
            definition: ContentState::Pending,
            ..ViewContent::default()
        };

        assert!(matches!(
            decode_view(4, 1, &raw, &content),
            DecodeOutcome::Invalid(error) if error == "display has invalid required fields"
        ));
    }

    #[test]
    fn caches_invalid_snapshots_by_generation_and_recovers_on_a_new_snapshot() {
        let shared = Arc::new(Mutex::new(Shared::default()));
        store_snapshot(
            &mut shared.lock().unwrap(),
            "run-agent-controls".to_string(),
            4,
            agent_snapshot(),
        );
        let mut remote = remote_runs(Arc::clone(&shared));
        assert!(remote.view("run-agent-controls").is_some());
        assert!(remote.view_error("run-agent-controls").is_none());

        let private_value = "private-session-content".repeat(1_000);
        let mut invalid = agent_snapshot();
        invalid["display"]["controls"] = json!([{"private":private_value}]);
        store_snapshot(
            &mut shared.lock().unwrap(),
            "run-agent-controls".to_string(),
            5,
            invalid,
        );
        assert!(remote.view("run-agent-controls").is_none());
        let error = remote
            .view_error("run-agent-controls")
            .expect("invalid snapshot should have a visible error");
        assert_eq!(
            error,
            "Workflow run snapshot is invalid: display has invalid required fields."
        );
        assert!(error.len() < 128);
        let cached_generation = remote.decode_states["run-agent-controls"].0;
        assert!(remote.view("run-agent-controls").is_none());
        assert_eq!(
            remote.decode_states["run-agent-controls"].0,
            cached_generation
        );

        store_snapshot(
            &mut shared.lock().unwrap(),
            "run-agent-controls".to_string(),
            6,
            agent_snapshot(),
        );
        assert!(remote.view("run-agent-controls").is_some());
        assert!(remote.view_error("run-agent-controls").is_none());
    }

    #[test]
    fn referenced_content_is_pending_until_the_verified_artifact_arrives() {
        let shared = Arc::new(Mutex::new(Shared::default()));
        let mut raw = agent_snapshot();
        let definition = serde_json::to_string(&raw["workflow"]).unwrap();
        let path = "artifacts/sha256/agent-definition.json";
        raw["workflow"]["content"] = json!({
            "$artifact": {
                "path":path,
                "mediaType":"application/json",
                "bytes":definition.len(),
                "sha256":hex_sha256(definition.as_bytes())
            }
        });
        store_snapshot(
            &mut shared.lock().unwrap(),
            "run-agent-controls".to_string(),
            4,
            raw,
        );
        let mut remote = remote_runs(Arc::clone(&shared));

        assert!(remote.view("run-agent-controls").is_none());
        assert!(remote.view_error("run-agent-controls").is_none());
        assert!(matches!(
            remote.decode_states["run-agent-controls"].1,
            CachedDecodeState::PendingContent
        ));
        assert_eq!(
            shared
                .lock()
                .unwrap()
                .content_requests
                .get(&("run-agent-controls".to_string(), path.to_string())),
            Some(&0)
        );

        {
            let mut state = shared.lock().unwrap();
            state.artifacts.insert(
                ("run-agent-controls".to_string(), path.to_string()),
                ArtifactEntry::Ready(definition),
            );
            bump_view_generation(&mut state, "run-agent-controls");
        }
        assert!(remote.view("run-agent-controls").is_some());
        assert!(remote.view_error("run-agent-controls").is_none());
    }

    #[tokio::test]
    async fn local_transport_uses_the_shared_snapshot_decoder() {
        for (snapshot, ready_expected) in [
            (agent_snapshot(), true),
            (
                {
                    let mut invalid = agent_snapshot();
                    invalid.as_object_mut().unwrap().remove("manifest");
                    invalid
                },
                false,
            ),
        ] {
            let shared = Arc::new(Mutex::new(Shared::default()));
            shared
                .lock()
                .unwrap()
                .watched
                .insert("run-agent-controls".to_string());
            let (client, mut server) = tokio::io::duplex(1_048_576);
            let (wake_tx, mut wake_rx) = mpsc::unbounded_channel();
            let hello = hello_message();
            let event = snapshot_message(snapshot);
            let server_task = tokio::spawn(async move {
                server.write_all(hello.as_bytes()).await.unwrap();
                server.write_all(b"\n").await.unwrap();
                server.write_all(event.as_bytes()).await.unwrap();
                server.write_all(b"\n").await.unwrap();
                server.shutdown().await.unwrap();
            });

            run_local_connection(client, Arc::clone(&shared), &mut wake_rx)
                .await
                .unwrap();
            drop(wake_tx);
            server_task.await.unwrap();
            let mut remote = remote_runs(shared);
            assert_eq!(remote.view("run-agent-controls").is_some(), ready_expected);
            assert_eq!(
                remote.view_error("run-agent-controls").is_some(),
                !ready_expected
            );
        }
    }

    #[tokio::test]
    async fn websocket_transport_uses_the_shared_snapshot_decoder() {
        for (snapshot, ready_expected) in [
            (agent_snapshot(), true),
            (
                {
                    let mut invalid = agent_snapshot();
                    invalid["state"] = json!({"status":"waiting"});
                    invalid
                },
                false,
            ),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let hello = hello_message();
            let event = snapshot_message(snapshot);
            let server_task = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                socket.send(Message::Text(hello.into())).await.unwrap();
                socket.send(Message::Text(event.into())).await.unwrap();
                let _ = socket.next().await;
                socket.close(None).await.unwrap();
            });
            let shared = Arc::new(Mutex::new(Shared::default()));
            shared
                .lock()
                .unwrap()
                .watched
                .insert("run-agent-controls".to_string());
            let (wake_tx, mut wake_rx) = mpsc::unbounded_channel();

            run_websocket(
                &format!("ws://{address}"),
                Arc::clone(&shared),
                &mut wake_rx,
            )
            .await
            .unwrap();
            drop(wake_tx);
            server_task.await.unwrap();
            let mut remote = remote_runs(shared);
            assert_eq!(remote.view("run-agent-controls").is_some(), ready_expected);
            assert_eq!(
                remote.view_error("run-agent-controls").is_some(),
                !ready_expected
            );
        }
    }

    #[test]
    fn decodes_the_server_owned_run_view_contract() {
        let source = json!({"kind":"file","path":"/tmp/smoke.workflow.ts","hash":"abc"});
        let raw = json!({
            "manifest": {
                "schema":"pi-workflows.run-manifest.v1",
                "runId":"run-1",
                "workflowName":"smoke",
                "workflowSource":source,
                "startedAt":"2026-01-01T00:00:00.000Z",
                "finishedAt":"2026-01-01T00:00:01.000Z",
                "status":"completed",
                "traceSchema":"pi-workflows.trace-event.v1",
                "paths":{"workflow":"server","state":"server","trace":"server"}
            },
            "state": {
                "schema":"pi-workflows.run-state.v1",
                "traceSeq":1,
                "runId":"run-1",
                "workflowName":"smoke",
                "workflowSource":source,
                "startedAt":"2026-01-01T00:00:00.000Z",
                "finishedAt":"2026-01-01T00:00:01.000Z",
                "updatedAt":"2026-01-01T00:00:01.000Z",
                "status":"completed",
                "input":{},
                "outputs":{},
                "results":{},
                "steps":[],
                "updates":[{"seq":299}]
            },
            "workflow": {
                "schema":"pi-workflows.definition-snapshot.v1",
                "name":"smoke",
                "startAt":"done",
                "nodes":{"done":{"nodeType":"compute"}},
                "edges":[]
            },
            "display": {
                "status":"completed",
                "activity":null,
                "controls":[],
                "reason":null
            },
            "graphSteps":[],
            "takenTransitions":[],
            "graphCursor":0,
            "stepStart":0,
            "stepTotal":0,
            "tracePage":{"start":0,"total":0,"items":[]},
            "session":{
                "binding":null,
                "entryPage":{"start":0,"total":0,"items":[]},
                "eventPage":{"start":0,"total":0,"items":[]},
                "capture":null,
                "integrity":null
            },
            "settingsScopes":[],
            "settingsStart":0,
            "settingsTotal":0,
            "followUpQueue":null,
            "followUpStart":0,
            "followUpTotal":0,
            "updateStart":299,
            "updateTotal":300,
            "live":false,
            "possiblyInterrupted":false
        });

        let view = ready(decode_view(4, 1, &raw, &ViewContent::default()));
        assert_eq!(view.manifest.workflow_name, "smoke");
        assert_eq!(view.state.status, crate::state::types::RunStatus::Completed);
        assert_eq!(view.update_total, 300);

        let mut missing_display = raw;
        missing_display.as_object_mut().unwrap().remove("display");
        assert!(matches!(
            decode_view(4, 1, &missing_display, &ViewContent::default()),
            DecodeOutcome::Invalid(error) if error == "display is missing"
        ));
    }

    #[test]
    fn uses_the_server_display_status_during_an_origin_turn() {
        let source = json!({"kind":"file","path":"/tmp/smoke.workflow.ts","hash":"abc"});
        let reason_content = "The origin-session model turn is active.";
        let raw = json!({
            "manifest": {
                "schema":"pi-workflows.run-manifest.v1",
                "runId":"run-1",
                "workflowName":"smoke",
                "workflowSource":source,
                "startedAt":"2026-01-01T00:00:00.000Z",
                "finishedAt":null,
                "status":"running",
                "traceSchema":"pi-workflows.trace-event.v1",
                "paths":{"workflow":"server","state":"server","trace":"server"}
            },
            "state": {
                "schema":"pi-workflows.run-state.v1",
                "traceSeq":1,
                "runId":"run-1",
                "workflowName":"smoke",
                "workflowSource":source,
                "startedAt":"2026-01-01T00:00:00.000Z",
                "finishedAt":"2026-01-01T00:00:01.000Z",
                "updatedAt":"2026-01-01T00:00:01.000Z",
                "status":"waiting",
                "input":{},
                "outputs":{},
                "results":{},
                "steps":[],
                "waitingOn":"work"
            },
            "display": {
                "status":"running",
                "activity":"origin_turn",
                "controls":["pause","cancel"],
                "reason":"The model is running.",
                "reasonContent": {
                    "$artifact": {
                        "path":"artifacts/sha256/display-reason.txt",
                        "mediaType":"text/plain",
                        "bytes":reason_content.len(),
                        "sha256":hex_sha256(reason_content.as_bytes())
                    }
                }
            },
            "workflow": {
                "schema":"pi-workflows.definition-snapshot.v1",
                "name":"smoke",
                "startAt":"work",
                "nodes":{"work":{"nodeType":"agent"}},
                "edges":[]
            }
        });

        let view = ready(decode_view(
            4,
            1,
            &raw,
            &ViewContent {
                display_reason: ContentState::Ready(reason_content.to_string()),
                ..ViewContent::default()
            },
        ));

        assert_eq!(view.state.status, crate::state::types::RunStatus::Waiting);
        assert_eq!(view.display.status, crate::state::types::RunStatus::Running);
        assert_eq!(
            view.display.reason_content,
            Some(Value::String(reason_content.to_string()))
        );
        assert_eq!(view.display.active_node(&view.state), Some("work"));

        let graph = GraphView {
            state: &view.state,
            display: &view.display,
            snapshot: view.snapshot.as_ref(),
            graph_steps: Some(&view.graph_steps),
            taken_transitions: Some(&view.taken_transitions),
        };
        let rendered =
            render_graph_lines(&graph, -1, 1_767_225_660_000, GraphNodeStyle::Line).join("\n");
        assert!(rendered.contains("◐ work"), "{rendered}");
        assert!(!rendered.contains("⏸ work"), "{rendered}");

        let replayed = render_graph(&graph, -1, false, 1_767_225_660_000, GraphNodeStyle::Line)
            .expect("graph should render")
            .canvas
            .render_plain()
            .join("\n");
        assert!(!replayed.contains("◐ work"), "{replayed}");
    }

    #[test]
    fn display_only_patch_changes_the_live_status_without_changing_durable_state() {
        let mut raw = json!({
            "display": {
                "status":"waiting",
                "activity":null,
                "controls":["pause","cancel","answer"],
                "reason":"The workflow is waiting for origin-session input."
            },
            "state":{"status":"waiting"}
        });

        apply_patch(
            &mut raw,
            &[
                PatchOp::Replace {
                    path: "/display/status".into(),
                    value: json!("running"),
                },
                PatchOp::Replace {
                    path: "/display/activity".into(),
                    value: json!("origin_turn"),
                },
            ],
        )
        .unwrap();

        assert_eq!(raw["display"]["status"], "running");
        assert_eq!(raw["display"]["activity"], "origin_turn");
        assert_eq!(raw["state"]["status"], "waiting");
    }

    #[test]
    fn large_workflow_definitions_load_before_layout() {
        let nodes = (0..300)
            .map(|index| (format!("node-{index}"), json!({"nodeType":"compute"})))
            .collect::<serde_json::Map<_, _>>();
        let full = json!({
            "schema":"pi-workflows.definition-snapshot.v1",
            "name":"large",
            "startAt":"node-0",
            "nodes":nodes,
            "edges":[]
        });
        let content = serde_json::to_string(&full).unwrap();
        let path = "artifacts/sha256/definition.json";
        let raw = json!({
            "workflow": {
                "schema":"pi-workflows.definition-snapshot.v1",
                "name":"large",
                "startAt":"node-0",
                "nodes":{"node-0":{"nodeType":"compute"}},
                "edges":[],
                "content": {
                    "$artifact": {
                        "path":path,
                        "mediaType":"application/json",
                        "bytes":content.len(),
                        "sha256":hex_sha256(content.as_bytes()),
                        "opaque":true
                    }
                }
            }
        });
        let mut state = Shared::default();
        let (missing, requested) = workflow_definition_content(&mut state, "run-1", &raw);
        assert_eq!(missing, ContentState::Pending);
        assert!(requested);
        assert_eq!(
            state
                .content_requests
                .get(&("run-1".to_string(), path.to_string())),
            Some(&0)
        );
        state.artifacts.insert(
            ("run-1".to_string(), path.to_string()),
            ArtifactEntry::Ready(content),
        );
        let (loaded, requested) = workflow_definition_content(&mut state, "run-1", &raw);
        assert!(!requested);
        let snapshot: DefinitionSnapshot =
            serde_json::from_value(workflow_definition_value(&raw, loaded.as_deref()).unwrap())
                .unwrap();
        assert_eq!(snapshot.nodes.len(), 300);
        assert_eq!(layout_graph(&snapshot).rank_of_node.len(), 300);

        let mut invalid = raw;
        invalid["workflow"]["content"]["$artifact"]["sha256"] = json!("0".repeat(64));
        let (loaded, requested) = workflow_definition_content(&mut state, "run-1", &invalid);
        assert!(matches!(loaded, ContentState::Invalid(_)));
        assert!(!requested);
        assert!(state.error.is_none());
    }

    #[test]
    fn complete_graph_history_uses_the_shared_content_loader() {
        let history = json!({
            "steps":[],
            "transitions":(0..300).map(|index| format!("node-{index}->node-{}", index + 1)).collect::<Vec<_>>()
        });
        let content = serde_json::to_string(&history).unwrap();
        let path = "artifacts/sha256/graph-history.json";
        let raw = json!({
            "graphSteps":[],
            "takenTransitions":["node-0->node-1"],
            "graphHistory": {
                "$artifact": {
                    "path":path,
                    "mediaType":"application/json",
                    "bytes":content.len(),
                    "sha256":hex_sha256(content.as_bytes()),
                    "opaque":true
                }
            }
        });
        let mut state = Shared::default();
        let (missing, requested) = graph_history_content(&mut state, "run-1", &raw);
        assert_eq!(missing, ContentState::Pending);
        assert!(requested);
        state.artifacts.insert(
            ("run-1".to_string(), path.to_string()),
            ArtifactEntry::Ready(content),
        );
        let (loaded, requested) = graph_history_content(&mut state, "run-1", &raw);
        assert!(!requested);
        let complete = graph_history_value(&raw, loaded.as_deref()).unwrap();
        assert_eq!(complete["transitions"].as_array().map(Vec::len), Some(300));
    }

    #[test]
    fn complete_display_reason_uses_the_shared_content_loader() {
        let content = "complete workflow failure reason";
        let path = "artifacts/sha256/display-reason.txt";
        let raw = json!({
            "display": {
                "status":"failed",
                "activity":null,
                "controls":[],
                "reason":"Complete workflow failure details are available.",
                "reasonContent": {
                    "$artifact": {
                        "path":path,
                        "mediaType":"text/plain",
                        "bytes":content.len(),
                        "sha256":hex_sha256(content.as_bytes())
                    }
                }
            }
        });
        let mut state = Shared::default();
        let (missing, requested) = display_reason_content(&mut state, "run-1", &raw);
        assert_eq!(missing, ContentState::Pending);
        assert!(requested);
        state.artifacts.insert(
            ("run-1".to_string(), path.to_string()),
            ArtifactEntry::Ready(content.to_string()),
        );
        let (loaded, requested) = display_reason_content(&mut state, "run-1", &raw);
        assert!(!requested);
        assert_eq!(
            display_reason_value(&raw, loaded.as_deref()),
            Some(Value::String(content.to_string()))
        );
    }

    #[test]
    fn a_run_page_updates_only_its_selected_window() {
        let mut state = Shared::default();
        state.raw_views.insert(
            "run-1".to_string(),
            (
                3,
                3,
                1,
                json!({
                    "state":{"steps":[],"updates":[]},
                    "session":{"entryPage":{"items":[]},"eventPage":{"items":[]}},
                    "settingsScopes":[{"change":1}],
                    "settingsStart":0,
                    "settingsTotal":1
                }),
            ),
        );
        state
            .page_requests
            .insert(("run-1".to_string(), PageKind::Settings), 44);
        state
            .page_requests
            .insert(("run-1".to_string(), PageKind::Steps), 0);
        state
            .page_requests
            .insert(("run-1".to_string(), PageKind::FollowUps), 2);
        state
            .page_requests
            .insert(("run-1".to_string(), PageKind::SessionEvents), 256);
        merge_page(
            &mut state,
            &json!({
                "schema":"pi-workflows.run-page.v1",
                "runId":"run-1",
                "revision":3,
                "kind":"settings",
                "cursor":44,
                "start":44,
                "total":300,
                "items":[{"change":299}]
            }),
        )
        .unwrap();
        merge_page(
            &mut state,
            &json!({
                "schema":"pi-workflows.run-page.v1",
                "runId":"run-1",
                "revision":3,
                "kind":"steps",
                "cursor":0,
                "start":0,
                "total":1,
                "items":[{"step":0}],
                "graphSteps":[{"node":"one"}],
                "graphCursor":0,
                "takenTransitions":[]
            }),
        )
        .unwrap();
        merge_page(
            &mut state,
            &json!({
                "schema":"pi-workflows.run-page.v1",
                "runId":"run-1",
                "revision":3,
                "kind":"follow_ups",
                "cursor":2,
                "start":2,
                "total":3,
                "items":[{"followUpId":"follow-3"}]
            }),
        )
        .unwrap();
        merge_page(
            &mut state,
            &json!({
                "schema":"pi-workflows.run-page.v1",
                "runId":"run-1",
                "revision":3,
                "kind":"session_events",
                "cursor":256,
                "start":256,
                "total":300,
                "items":[{"seq":257}],
                "replayCheckpoint":{"throughSeq":256}
            }),
        )
        .unwrap();
        let (_, _, generation, view) = state.raw_views.get("run-1").unwrap();
        assert_eq!(*generation, 5);
        assert_eq!(view["settingsStart"], 44);
        assert_eq!(view["settingsScopes"], json!([{"change":299}]));
        assert_eq!(view["graphSteps"], json!([{"node":"one"}]));
        assert_eq!(view["state"]["steps"], json!([{"step":0}]));
        assert_eq!(
            view["followUpQueue"]["items"],
            json!([{"followUpId":"follow-3"}])
        );
        assert_eq!(view["session"]["replayCheckpoint"]["throughSeq"], 256);
    }

    #[test]
    fn stale_run_pages_cannot_replace_the_requested_window() {
        let mut state = Shared::default();
        state.raw_views.insert(
            "run-1".to_string(),
            (
                1,
                3,
                1,
                json!({"state":{"steps":[]},"graphSteps":[],"takenTransitions":[]}),
            ),
        );
        state
            .page_requests
            .insert(("run-1".to_string(), PageKind::Steps), 20);
        let receipt = |cursor: u64, revision: u64, item: u64| {
            json!({
                "schema":"pi-workflows.run-page.v1",
                "runId":"run-1",
                "revision":revision,
                "kind":"steps",
                "cursor":cursor,
                "start":cursor,
                "total":100,
                "items":[{"step":item}],
                "graphSteps":[],
                "graphCursor":cursor,
                "takenTransitions":[]
            })
        };
        merge_page(&mut state, &receipt(10, 3, 10)).unwrap();
        merge_page(&mut state, &receipt(20, 2, 2)).unwrap();
        assert_eq!(state.raw_views["run-1"].2, 1);
        merge_page(&mut state, &receipt(20, 3, 20)).unwrap();
        assert_eq!(state.raw_views["run-1"].2, 2);
        assert_eq!(
            state.raw_views["run-1"].3["state"]["steps"],
            json!([{"step":20}])
        );
    }

    #[test]
    fn paged_run_lists_publish_only_complete_matching_revisions() {
        let mut state = Shared::default();
        start_run_list(
            &mut state,
            &json!({
                "schema":"pi-workflows.run-list-page.v1",
                "revision":"3:10:20",
                "start":0,
                "total":3,
                "items":[{"runId":"run-1"},{"runId":"run-2"}]
            }),
        )
        .unwrap();
        assert!(state.summaries.is_empty());
        assert_eq!(state.run_list_request, Some(("3:10:20".to_string(), 2)));
        merge_run_list(
            &mut state,
            &json!({
                "schema":"pi-workflows.run-list-page.v1",
                "revision":"stale",
                "start":2,
                "total":3,
                "items":[{"runId":"stale"}]
            }),
        )
        .unwrap();
        assert!(state.summaries.is_empty());
        merge_run_list(
            &mut state,
            &json!({
                "schema":"pi-workflows.run-list-page.v1",
                "revision":"3:10:20",
                "start":2,
                "total":3,
                "items":[{"runId":"run-3"}]
            }),
        )
        .unwrap();
        assert_eq!(state.summaries.len(), 3);
        assert!(state.run_list_request.is_none());
    }

    #[test]
    fn switching_runs_discards_old_pages_content_and_artifacts() {
        let mut state = Shared::default();
        state
            .raw_views
            .insert("old".to_string(), (1, 1, 1, json!({})));
        state
            .page_requests
            .insert(("old".to_string(), PageKind::Steps), 10);
        state
            .content_requests
            .insert(("old".to_string(), "old.json".to_string()), 0);
        state.artifacts.insert(
            ("old".to_string(), "old.json".to_string()),
            ArtifactEntry::Ready("old".to_string()),
        );
        state
            .page_requests
            .insert(("current".to_string(), PageKind::Steps), 20);

        discard_run_state(&mut state, "old");

        assert!(!state.raw_views.contains_key("old"));
        assert!(state
            .page_requests
            .keys()
            .all(|(run_id, _)| run_id != "old"));
        assert!(state
            .content_requests
            .keys()
            .all(|(run_id, _)| run_id != "old"));
        assert!(state.artifacts.keys().all(|(run_id, _)| run_id != "old"));
        assert!(state
            .page_requests
            .contains_key(&("current".to_string(), PageKind::Steps)));
    }

    #[test]
    fn page_requests_can_return_to_an_earlier_window() {
        let shared = Arc::new(Mutex::new(Shared::default()));
        shared
            .lock()
            .unwrap()
            .raw_views
            .insert("run-1".to_string(), (7, 7, 1, json!({})));
        let mut sent = HashSet::new();
        let mut counter = 0;
        let request_at = |cursor: u64,
                          shared: &Arc<Mutex<Shared>>,
                          sent: &mut HashSet<String>,
                          counter: &mut u64| {
            shared
                .lock()
                .unwrap()
                .page_requests
                .insert(("run-1".to_string(), PageKind::Steps), cursor);
            reconcile_requests(shared, sent, counter)
                .into_iter()
                .filter(|request| request.operation == "view.page")
                .count()
        };
        assert_eq!(request_at(10, &shared, &mut sent, &mut counter), 1);
        assert_eq!(request_at(20, &shared, &mut sent, &mut counter), 1);
        assert_eq!(request_at(10, &shared, &mut sent, &mut counter), 1);
    }

    #[test]
    fn content_chunks_are_reassembled_and_verified() {
        let content = br#"{"complete":true}"#.to_vec();
        let path = "artifacts/sha256/content.json";
        let key = ("run-1".to_string(), path.to_string());
        let mut state = Shared::default();
        state
            .raw_views
            .insert("run-1".to_string(), (1, 1, 1, json!({"workflow":null})));
        state
            .artifacts
            .insert(key.clone(), ArtifactEntry::Loading(Vec::new()));
        state.content_requests.insert(key.clone(), 0);
        merge_content(
            &mut state,
            &json!({
                "schema":"pi-workflows.content-chunk.v1",
                "runId":"run-1",
                "path":path,
                "mediaType":"application/json",
                "bytes":content.len(),
                "sha256":hex_sha256(&content),
                "offset":0,
                "nextOffset":content.len(),
                "complete":true,
                "data":BASE64.encode(&content)
            }),
        )
        .unwrap();
        assert!(
            matches!(state.artifacts.get(&key), Some(ArtifactEntry::Ready(value)) if value == "{\"complete\":true}")
        );
        assert!(!state.content_requests.contains_key(&key));
        assert_eq!(state.raw_views["run-1"].2, 2);
    }

    #[test]
    fn bad_content_offsets_and_digests_become_bounded_run_errors() {
        let content = b"{}";
        for (offset, next_offset, digest) in [(1, 3, hex_sha256(content)), (0, 2, "0".repeat(64))] {
            let path = "artifacts/sha256/content.json";
            let key = ("run-1".to_string(), path.to_string());
            let mut state = Shared::default();
            state
                .raw_views
                .insert("run-1".to_string(), (1, 1, 1, json!({})));
            state
                .artifacts
                .insert(key.clone(), ArtifactEntry::Loading(Vec::new()));
            state.content_requests.insert(key.clone(), 0);

            merge_content(
                &mut state,
                &json!({
                    "schema":"pi-workflows.content-chunk.v1",
                    "runId":"run-1",
                    "path":path,
                    "mediaType":"application/json",
                    "bytes":content.len(),
                    "sha256":digest,
                    "offset":offset,
                    "nextOffset":next_offset,
                    "complete":true,
                    "data":BASE64.encode(content)
                }),
            )
            .unwrap();
            assert!(matches!(
                state.artifacts.get(&key),
                Some(ArtifactEntry::Error(_))
            ));
            let (resolved, requested) = referenced_content(
                &mut state,
                "run-1",
                ArtifactRef {
                    path: path.to_string(),
                    media_type: "application/json".to_string(),
                    bytes: content.len() as u64,
                    sha256: hex_sha256(content),
                },
                &["application/json"],
                "workflow definition",
            );
            assert_eq!(
                resolved,
                ContentState::Invalid("workflow definition content is invalid".to_string())
            );
            assert!(!requested);
            assert!(state.error.is_none());
        }
    }

    #[test]
    fn decodes_child_segment_summaries_and_degrades_bad_capture_metadata() {
        let mut raw = agent_snapshot();
        raw["session"]["segments"] = json!([
            {
                "kind":"child",
                "captureKey":"child-session:build",
                "attemptId":null,
                "nodeId":"build",
                "sessionId":"child-session-id",
                "sessionKey":"build",
                "sessionFile":"/tmp/child.jsonl",
                "sessionFileAvailable":true,
                "sessionResumeCommand":"pi --session /tmp/child.jsonl",
                "session":{"schema":"pi-workflows.session-capture.v1","eventSchema":"pi-workflows.session-event.v1","status":"failed","eventCount":4,"entryCount":2,"lastEventSeq":4,"failure":"corrupt"},
                "integrity":"not-an-object",
                "attempts":[
                    {
                        "attemptId":"attempt-a",
                        "nodeId":"build",
                        "firstEntryId":"a-prompt",
                        "lastEntryId":"a-response",
                        "promptEntryId":"a-prompt",
                        "responseEntryId":"a-response"
                    },
                    {
                        "attemptId":"attempt-b",
                        "nodeId":"build",
                        "firstEntryId":null,
                        "lastEntryId":null,
                        "promptEntryId":null,
                        "responseEntryId":null
                    }
                ]
            },
            {
                "kind":"child",
                "captureKey":"child:attempt-missing",
                "attemptId":"attempt-missing",
                "nodeId":"review",
                "sessionId":"other-session",
                "session":null
            }
        ]);
        let view = ready(decode_view(4, 1, &raw, &ViewContent::default()));
        assert_eq!(view.session_segments.len(), 2);
        let first = &view.session_segments[0];
        assert_eq!(first.capture_status, "failed");
        assert_eq!(first.capture_failure_code, None);
        assert_eq!(first.integrity_status, "invalid");
        assert!(!first.integrity_diagnostics.is_empty());
        assert_eq!(first.attempts.len(), 2);
        assert_eq!(
            first.attempts[0].first_entry_id.as_deref(),
            Some("a-prompt")
        );
        assert_eq!(first.attempts[1].first_entry_id, None);
        assert_eq!(first.session_file_label(), "/tmp/child.jsonl");
        assert!(first.session_file_available);
        assert_eq!(first.session_file_status_label(), "available");
        assert_eq!(first.resume_label(), "pi --session /tmp/child.jsonl");
        assert_eq!(view.session_segments[1].capture_status, "unavailable");
        assert_eq!(view.session_segments[1].session_file_label(), "unavailable");
        assert!(!view.session_segments[1].session_file_available);
        assert_eq!(
            view.session_segments[1].session_file_status_label(),
            "unavailable"
        );

        raw["session"]["segments"][1]["sessionFileAvailable"] = json!("not-bool");
        let degraded = ready(decode_view(4, 1, &raw, &ViewContent::default()));
        assert!(!degraded.session_segments[1].session_file_available);

        raw["session"]["segments"] = json!({"not":"an-array"});
        assert!(matches!(
            decode_view(4, 1, &raw, &ViewContent::default()),
            DecodeOutcome::Invalid(error) if error == "session segments are invalid"
        ));
        raw["session"]["segments"] = json!([{"kind":"child","captureKey":null,"sessionId":"bad"}]);
        assert!(matches!(
            decode_view(4, 1, &raw, &ViewContent::default()),
            DecodeOutcome::Invalid(error) if error == "session segments are invalid"
        ));
    }

    #[test]
    fn child_page_receipts_merge_only_into_their_selector_cache_with_exact_echo() {
        let mut state = Shared::default();
        state.raw_views.insert(
            "run-1".to_string(),
            (
                3,
                3,
                1,
                json!({
                    "state":{"steps":[]},
                    "session":{
                        "entryPage":{"start":0,"total":1,"items":[{"seq":1,"origin":true}]},
                        "eventPage":{"start":0,"total":1,"items":[{"seq":1,"origin":true}]},
                        "replayCheckpoint":{"throughSeq":0}
                    }
                }),
            ),
        );
        state.child_page_requests.insert(
            (
                "run-1".to_string(),
                "child-session:build".to_string(),
                Some("attempt-a".to_string()),
                PageKind::SessionEvents,
            ),
            0,
        );
        let meta = PageRequestMeta {
            run_id: "run-1".to_string(),
            kind: PageKind::SessionEvents,
            cursor: 0,
            segment_key: Some("child-session:build".to_string()),
            attempt_id: Some("attempt-a".to_string()),
        };
        let receipt = |segment: &str, attempt: Option<&str>, checkpoint: u64| {
            let mut value = json!({
                "schema":"pi-workflows.run-page.v1",
                "runId":"run-1",
                "revision":3,
                "kind":"session_events",
                "cursor":0,
                "segmentKey":segment,
                "start":0,
                "total":1,
                "items":[{"seq":7,"owner":{"kind":"step","nodeId":"build","attemptId":"attempt-a"}}],
                "replayCheckpoint":{"throughSeq":checkpoint}
            });
            if let Some(attempt) = attempt {
                value["attemptId"] = json!(attempt);
            }
            value
        };
        merge_page_with_request(
            &mut state,
            &receipt("child-session:build", Some("attempt-a"), 6),
            Some(&meta),
        )
        .unwrap();
        let view = &state.raw_views["run-1"].3;
        assert_eq!(view["session"]["eventPage"]["items"][0]["origin"], true);
        assert_eq!(view["session"]["replayCheckpoint"]["throughSeq"], 0);
        assert_eq!(view["childPages"][0]["events"]["items"][0]["seq"], 7);
        assert_eq!(view["childPages"][0]["replayCheckpoint"]["throughSeq"], 6);

        let mut missing_echo = receipt("child-session:build", Some("attempt-a"), 6);
        missing_echo.as_object_mut().unwrap().remove("segmentKey");
        missing_echo.as_object_mut().unwrap().remove("attemptId");
        let error = merge_page_with_request(&mut state, &missing_echo, Some(&meta)).unwrap_err();
        assert!(error.to_string().contains("selector echo"));
        let error = merge_page_with_request(
            &mut state,
            &receipt("child-session:build", Some("attempt-b"), 6),
            Some(&meta),
        )
        .unwrap_err();
        assert!(error.to_string().contains("selector echo"));
        let mut origin_state = Shared::default();
        origin_state.raw_views.insert(
            "run-1".to_string(),
            (
                3,
                3,
                1,
                json!({"state":{"steps":[]},"session":{"entryPage":{"items":[]}}}),
            ),
        );
        origin_state
            .page_requests
            .insert(("run-1".to_string(), PageKind::SessionEntries), 0);
        let origin_meta = PageRequestMeta {
            run_id: "run-1".to_string(),
            kind: PageKind::SessionEntries,
            cursor: 0,
            segment_key: None,
            attempt_id: None,
        };
        let mut stray = receipt("child-session:build", None, 0);
        stray["kind"] = json!("session_entries");
        stray.as_object_mut().unwrap().remove("replayCheckpoint");
        let error =
            merge_page_with_request(&mut origin_state, &stray, Some(&origin_meta)).unwrap_err();
        assert!(error.to_string().contains("selector echo"));
    }

    #[test]
    fn child_page_requests_carry_the_selector_and_register_the_request_meta() {
        let shared = Arc::new(Mutex::new(Shared::default()));
        {
            let mut state = shared.lock().unwrap();
            state
                .raw_views
                .insert("run-1".to_string(), (7, 7, 1, json!({})));
            state.child_page_requests.insert(
                (
                    "run-1".to_string(),
                    "child-session:build".to_string(),
                    Some("attempt-b".to_string()),
                    PageKind::SessionEvents,
                ),
                12,
            );
        }
        let mut sent = HashSet::new();
        let mut counter = 0;
        let requests = reconcile_requests(&shared, &mut sent, &mut counter);
        let page = requests
            .iter()
            .find(|request| request.operation == "view.page")
            .unwrap();
        assert_eq!(
            page.payload,
            json!({
                "kind":"session_events",
                "cursor":12,
                "segmentKey":"child-session:build",
                "attemptId":"attempt-b"
            })
        );
        let meta = shared
            .lock()
            .unwrap()
            .page_request_ids
            .get(&page.request_id)
            .cloned()
            .unwrap();
        assert_eq!(meta.segment_key.as_deref(), Some("child-session:build"));
        assert_eq!(meta.attempt_id.as_deref(), Some("attempt-b"));
    }
}
