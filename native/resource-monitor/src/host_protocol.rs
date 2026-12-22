//! Wire types only this fork sends: host samples, host totals and GPU totals.

use serde::{Deserialize, Serialize};

use crate::PROTOCOL_VERSION;
use crate::gpu::{GpuDeviceSample, GpuError, GpuProcessSample};

/// What one `hostSample` carries.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostSampleOptions {
    #[serde(default)]
    pub(crate) processes: bool,
    #[serde(default)]
    pub(crate) gpus: bool,
    #[serde(default)]
    pub(crate) gpu_processes: bool,
}

/// Index-aligned columns, one entry per sampled process.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostProcessColumns {
    pub(crate) pid: Vec<u32>,
    pub(crate) ppid: Vec<u32>,
    pub(crate) start_time_ms: Vec<u64>,
    pub(crate) cpu_percent: Vec<f32>,
    pub(crate) resident_bytes: Vec<u64>,
}

/// Static fields, sent once per process identity until the next `staticReset`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostProcessAdded {
    pub(crate) pid: u32,
    pub(crate) start_time_ms: u64,
    pub(crate) name: String,
    pub(crate) user: String,
    pub(crate) command: String,
    pub(crate) exe: String,
    pub(crate) cwd: String,
    pub(crate) cgroup: String,
    pub(crate) container_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostSampleEvent {
    pub(crate) version: u32,
    #[serde(rename = "type")]
    pub(crate) event_type: &'static str,
    pub(crate) sequence: u64,
    pub(crate) sampled_at_unix_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) request_id: Option<String>,
    pub(crate) collection_duration_micros: u64,
    pub(crate) scanned_process_count: usize,
    pub(crate) inaccessible_process_count: usize,
    /// The receiver drops every static field it holds before applying `added`.
    pub(crate) static_reset: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) processes: Option<HostProcessColumns>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) added: Option<Vec<HostProcessAdded>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) gpus: Option<Vec<GpuDeviceSample>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) gpu_processes: Option<Vec<GpuProcessSample>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) gpu_process_devices: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostTotalsEvent<'a> {
    pub(crate) version: u32,
    #[serde(rename = "type")]
    pub(crate) event_type: &'static str,
    pub(crate) request_id: &'a str,
    /// "normal", "warn" or "critical".
    pub(crate) memory_pressure: Option<&'static str>,
    pub(crate) memory_available_bytes: Option<u64>,
    pub(crate) swap_total_bytes: Option<u64>,
    pub(crate) swap_used_bytes: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GpuTotalsEvent<'a> {
    pub(crate) version: u32,
    #[serde(rename = "type")]
    pub(crate) event_type: &'static str,
    pub(crate) request_id: &'a str,
    /// None when this one query failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) gpus: Option<Vec<GpuDeviceSample>>,
}

impl<'a> GpuTotalsEvent<'a> {
    /// The reply to `gpuTotals`, plus the `gpu-unavailable` message to send after it, if any.
    /// A failed query omits `gpus`; disabled GPUs answer empty once and say why.
    pub(crate) fn reply(
        request_id: &'a str,
        result: Result<Vec<GpuDeviceSample>, GpuError>,
    ) -> (Self, Option<String>) {
        let (gpus, disabled) = match result {
            Ok(devices) => (Some(devices), None),
            Err(GpuError::Failed(_)) => (None, None),
            Err(GpuError::Disabled(message)) => (Some(Vec::new()), Some(message)),
        };
        let event = GpuTotalsEvent {
            version: PROTOCOL_VERSION,
            event_type: "gpuTotals",
            request_id,
            gpus,
        };
        (event, disabled)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Capabilities, Command, ExternalProcess, ProcessTableEntry, SnapshotEvent};

    #[test]
    fn decodes_v4_host_commands_with_default_options() {
        let claims = serde_json::from_str::<Command>(
            r#"{"version":4,"type":"setClaimedProcesses","processes":[{"pid":9,"startTimeMs":5000},{"pid":10}]}"#,
        )
        .expect("set claimed processes");
        match claims {
            Command::SetClaimedProcesses { version, processes } => {
                assert_eq!(version, 4);
                assert_eq!(processes.len(), 2);
                assert_eq!(processes[0].start_time_ms, Some(5_000));
                assert_eq!(processes[1].start_time_ms, None);
            }
            _ => panic!("unexpected command"),
        }

        let streaming = serde_json::from_str::<Command>(
            r#"{"version":4,"type":"setHostStreaming","intervalMs":2000,"processes":true}"#,
        )
        .expect("set host streaming");
        assert!(matches!(
            streaming,
            Command::SetHostStreaming {
                version: 4,
                interval_ms: 2_000,
                options: HostSampleOptions {
                    processes: true,
                    gpus: false,
                    gpu_processes: false
                },
            }
        ));

        let off = serde_json::from_str::<Command>(
            r#"{"version":4,"type":"setHostStreaming","intervalMs":0}"#,
        )
        .expect("host streaming off");
        assert!(matches!(
            off,
            Command::SetHostStreaming { interval_ms: 0, options, .. } if options == HostSampleOptions::default()
        ));

        let sample_now = serde_json::from_str::<Command>(
            r#"{"version":4,"type":"hostSampleNow","requestId":"host-1","gpus":true,"gpuProcesses":true}"#,
        )
        .expect("host sample now");
        assert!(matches!(
            sample_now,
            Command::HostSampleNow {
                request_id,
                options: HostSampleOptions { processes: false, gpus: true, gpu_processes: true },
                ..
            } if request_id == "host-1"
        ));

        let totals = serde_json::from_str::<Command>(
            r#"{"version":4,"type":"hostTotals","requestId":"totals-1"}"#,
        )
        .expect("host totals");
        assert!(
            matches!(totals, Command::HostTotals { request_id, .. } if request_id == "totals-1")
        );

        let gpu_totals = serde_json::from_str::<Command>(
            r#"{"version":4,"type":"gpuTotals","requestId":"gpu-1"}"#,
        )
        .expect("gpu totals");
        assert_eq!(gpu_totals.version(), 4);
        assert!(
            matches!(gpu_totals, Command::GpuTotals { request_id, .. } if request_id == "gpu-1")
        );

        assert!(
            serde_json::from_str::<Command>(r#"{"version":4,"type":"hostTotals"}"#).is_err(),
            "requests need a requestId"
        );
        assert!(
            serde_json::from_str::<Command>(r#"{"version":4,"type":"setHostStreaming"}"#).is_err(),
            "setHostStreaming needs an interval"
        );
    }

    fn snapshot() -> SnapshotEvent {
        SnapshotEvent {
            version: PROTOCOL_VERSION,
            event_type: "snapshot",
            sequence: 1,
            sampled_at_unix_ms: 1_000,
            collection_duration_micros: 1,
            scanned_process_count: 0,
            retained_process_count: 0,
            inaccessible_process_count: 0,
            request_id: None,
            external_processes: Vec::new(),
            processes: Vec::new(),
            claimed_processes: None,
            claimed_pids: None,
        }
    }

    #[test]
    fn snapshots_carry_claimed_fields_only_while_claims_are_set() {
        let unclaimed = serde_json::to_value(snapshot()).expect("snapshot json");
        assert!(unclaimed.get("claimedProcesses").is_none());
        assert!(unclaimed.get("claimedPids").is_none());

        let claimed = serde_json::to_value(SnapshotEvent {
            claimed_processes: Some(vec![ExternalProcess {
                pid: 9,
                start_time_ms: Some(5_000),
            }]),
            claimed_pids: Some(vec![9, 12]),
            ..snapshot()
        })
        .expect("claimed snapshot json");
        assert_eq!(
            claimed["claimedProcesses"],
            serde_json::json!([{ "pid": 9, "startTimeMs": 5000 }])
        );
        assert_eq!(claimed["claimedPids"], serde_json::json!([9, 12]));

        let none_alive = serde_json::to_value(SnapshotEvent {
            claimed_processes: Some(Vec::new()),
            claimed_pids: Some(Vec::new()),
            ..snapshot()
        })
        .expect("empty claims json");
        assert_eq!(none_alive["claimedPids"], serde_json::json!([]));
    }

    #[test]
    fn serializes_host_events_in_camel_case() {
        let entry = serde_json::to_value(ProcessTableEntry {
            pid: 7,
            ppid: 1,
            name: "node".to_owned(),
            start_time_ms: 3_000,
        })
        .expect("process table entry");
        assert_eq!(
            entry,
            serde_json::json!({ "pid": 7, "ppid": 1, "name": "node", "startTimeMs": 3000 })
        );

        let bare = serde_json::to_value(HostSampleEvent {
            version: PROTOCOL_VERSION,
            event_type: "hostSample",
            sequence: 3,
            sampled_at_unix_ms: 9,
            request_id: None,
            collection_duration_micros: 1,
            scanned_process_count: 0,
            inaccessible_process_count: 0,
            static_reset: false,
            processes: None,
            added: None,
            gpus: None,
            gpu_processes: None,
            gpu_process_devices: None,
        })
        .expect("bare host sample");
        assert_eq!(
            bare,
            serde_json::json!({
                "version": 4,
                "type": "hostSample",
                "sequence": 3,
                "sampledAtUnixMs": 9,
                "collectionDurationMicros": 1,
                "scannedProcessCount": 0,
                "inaccessibleProcessCount": 0,
                "staticReset": false,
            })
        );

        let full = serde_json::to_value(HostSampleEvent {
            version: PROTOCOL_VERSION,
            event_type: "hostSample",
            sequence: 4,
            sampled_at_unix_ms: 9,
            request_id: Some("host-1".to_owned()),
            collection_duration_micros: 1,
            scanned_process_count: 1,
            inaccessible_process_count: 0,
            static_reset: true,
            processes: Some(HostProcessColumns {
                pid: vec![7],
                ppid: vec![1],
                start_time_ms: vec![3_000],
                cpu_percent: vec![12.5],
                resident_bytes: vec![4_096],
            }),
            added: Some(vec![HostProcessAdded {
                pid: 7,
                start_time_ms: 3_000,
                name: "node".to_owned(),
                user: "dev".to_owned(),
                command: "node server.js".to_owned(),
                exe: "/usr/bin/node".to_owned(),
                cwd: "/srv".to_owned(),
                cgroup: "/user.slice".to_owned(),
                container_id: String::new(),
            }]),
            gpus: Some(Vec::new()),
            gpu_processes: Some(Vec::new()),
            gpu_process_devices: Some(vec!["0000:01:00.0".to_owned()]),
        })
        .expect("full host sample");
        assert_eq!(full["requestId"], "host-1");
        assert_eq!(full["staticReset"], true);
        assert_eq!(
            full["processes"],
            serde_json::json!({
                "pid": [7],
                "ppid": [1],
                "startTimeMs": [3000],
                "cpuPercent": [12.5],
                "residentBytes": [4096],
            })
        );
        assert_eq!(full["added"][0]["containerId"], "");
        assert_eq!(full["added"][0]["startTimeMs"], 3000);
        assert_eq!(full["gpus"], serde_json::json!([]));
        assert_eq!(full["gpuProcesses"], serde_json::json!([]));
        assert_eq!(
            full["gpuProcessDevices"],
            serde_json::json!(["0000:01:00.0"])
        );
    }

    #[test]
    fn totals_replies_distinguish_unknown_from_failed() {
        let host = serde_json::to_value(HostTotalsEvent {
            version: PROTOCOL_VERSION,
            event_type: "hostTotals",
            request_id: "totals-1",
            memory_pressure: None,
            memory_available_bytes: None,
            swap_total_bytes: None,
            swap_used_bytes: None,
        })
        .expect("host totals");
        assert_eq!(
            host,
            serde_json::json!({
                "version": 4,
                "type": "hostTotals",
                "requestId": "totals-1",
                "memoryPressure": null,
                "memoryAvailableBytes": null,
                "swapTotalBytes": null,
                "swapUsedBytes": null,
            })
        );
    }

    #[test]
    fn gpu_totals_replies_map_query_results() {
        let device = crate::gpu::GpuDeviceSample {
            id: "0000:01:00.0".to_owned(),
            vendor: crate::gpu::GpuVendor::Nvidia,
            name: "Test GPU".to_owned(),
            status: crate::gpu::GpuStatus::Active,
            util_percent: Some(12.0),
            vram_total_bytes: Some(8_192),
            vram_used_bytes: None,
            shared_memory: false,
        };

        let (ok, disabled) = GpuTotalsEvent::reply("gpu-1", Ok(vec![device]));
        assert!(disabled.is_none());
        let ok = serde_json::to_value(ok).expect("gpu totals");
        assert_eq!(ok["version"], PROTOCOL_VERSION);
        assert_eq!(ok["type"], "gpuTotals");
        assert_eq!(ok["requestId"], "gpu-1");
        assert_eq!(ok["gpus"][0]["id"], "0000:01:00.0");
        assert_eq!(ok["gpus"][0]["vramUsedBytes"], serde_json::Value::Null);

        let (failed, disabled) =
            GpuTotalsEvent::reply("gpu-2", Err(GpuError::Failed("nvml timeout".to_owned())));
        assert!(disabled.is_none());
        let failed = serde_json::to_value(failed).expect("failed gpu totals");
        assert!(failed.get("gpus").is_none());
        assert_eq!(failed["requestId"], "gpu-2");

        let (off, disabled) = GpuTotalsEvent::reply(
            "gpu-3",
            Err(GpuError::Disabled("three failures".to_owned())),
        );
        assert_eq!(disabled.as_deref(), Some("three failures"));
        assert_eq!(
            serde_json::to_value(off).expect("disabled gpu totals")["gpus"],
            serde_json::json!([])
        );
    }

    #[test]
    fn capabilities_name_the_host_features() {
        let capabilities = serde_json::to_value(Capabilities {
            cumulative_cpu_time: true,
            current_cpu_percent: true,
            resident_memory: true,
            virtual_memory: true,
            io_bytes: true,
            process_start_time: true,
            process_tree: true,
            process_identities: false,
            process_footprints: false,
            host_processes: true,
            gpu_nvidia: false,
            gpu_intel: true,
            host_totals: false,
        })
        .expect("capabilities");
        assert_eq!(capabilities["hostProcesses"], true);
        assert_eq!(capabilities["gpuNvidia"], false);
        assert_eq!(capabilities["gpuIntel"], true);
        assert_eq!(capabilities["hostTotals"], false);
    }
}
