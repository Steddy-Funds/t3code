mod collector;
mod gpu;
mod history;
mod host;
mod io;
mod protocol;
#[cfg(target_os = "windows")]
mod windows_processes;

use std::io::{BufWriter, Write};
use std::sync::mpsc::RecvTimeoutError;
use std::time::{Duration, Instant};

use crate::collector::{
    Collector, CollectorConfig, claimed_identities, identity_map, unix_time_ms,
};
use crate::gpu::Gpus;
use crate::history::HistoryRecorder;
use crate::host::{HOST_TOTALS_SUPPORTED, HostCollector, HostSampleOutcome, host_totals};
use crate::io::{Input, spawn_input_reader, write_error, write_event, write_history};
use crate::protocol::{
    Capabilities, Command, GpuTotalsEvent, HelloEvent, HostTotalsEvent, PROTOCOL_VERSION,
    ProcessTableEvent,
};

const MIN_SAMPLE_INTERVAL_MS: u64 = 250;
const MAX_SAMPLE_INTERVAL_MS: u64 = 60_000;

fn write_host_sample(writer: &mut impl Write, outcome: HostSampleOutcome) -> std::io::Result<()> {
    write_event(writer, &outcome.event)?;
    match outcome.gpus_disabled {
        Some(message) => write_error(writer, "gpu-unavailable", message, true),
        None => Ok(()),
    }
}

fn clamp_sample_interval(sample_interval_ms: u64) -> Option<Duration> {
    (sample_interval_ms > 0).then(|| {
        Duration::from_millis(
            sample_interval_ms.clamp(MIN_SAMPLE_INTERVAL_MS, MAX_SAMPLE_INTERVAL_MS),
        )
    })
}

fn sample_now_deadline(
    current: Option<Instant>,
    interval: Option<Duration>,
    now: Instant,
) -> Option<Instant> {
    current.or_else(|| interval.map(|duration| now + duration))
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct MemoryPressureEvent<'a> {
    version: u32,
    #[serde(rename = "type")]
    event_type: &'static str,
    request_id: &'a str,
    /// macOS `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical.
    level: Option<u32>,
}
#[cfg(target_os = "macos")]
mod mac_process_identities {
    use serde::Serialize;
    use std::ffi::{CStr, c_char, c_void};

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Identity {
        pid: i32,
        ppid: i32,
        pgid: i32,
        start_time_micros: i64,
        name: String,
    }

    unsafe extern "C" {
        fn t3_process_identities(
            context: *mut c_void,
            visit: extern "C" fn(*mut c_void, i32, i32, i32, i64, *const c_char),
        ) -> i32;
    }

    extern "C" fn visit(
        context: *mut c_void,
        pid: i32,
        ppid: i32,
        pgid: i32,
        start_time_micros: i64,
        name: *const c_char,
    ) {
        // The C function calls back synchronously with the vector passed by read().
        let rows = unsafe { &mut *context.cast::<Vec<Identity>>() };
        rows.push(Identity {
            pid,
            ppid,
            pgid,
            start_time_micros,
            name: unsafe { CStr::from_ptr(name) }
                .to_string_lossy()
                .into_owned(),
        });
    }

    pub fn read() -> Vec<Identity> {
        let mut rows = Vec::<Identity>::new();
        if unsafe { t3_process_identities((&raw mut rows).cast(), visit) } != 0 {
            rows.clear();
        }
        rows
    }
    #[test]
    fn reports_the_same_process_group_and_start_second_as_ps() {
        use std::process::{Command, id};
        let row = read()
            .into_iter()
            .find(|row| row.pid == id() as i32)
            .unwrap();
        let output = Command::new("ps")
            .env("TZ", "UTC0")
            .env("LC_ALL", "C")
            .args(["-p", &id().to_string(), "-o", "ppid=,pgid=,lstart="])
            .output()
            .unwrap();
        assert!(output.status.success());
        let text = String::from_utf8(output.stdout).unwrap();
        let mut fields = text.split_whitespace();
        assert_eq!(fields.next().unwrap().parse::<i32>().unwrap(), row.ppid);
        assert_eq!(fields.next().unwrap().parse::<i32>().unwrap(), row.pgid);
        let date = Command::new("date")
            .env("LC_ALL", "C")
            .args([
                "-u",
                "-r",
                &(row.start_time_micros / 1_000_000).to_string(),
                "+%a %b %e %T %Y",
            ])
            .output()
            .unwrap();
        assert!(date.status.success());
        let utc = String::from_utf8(date.stdout).unwrap();
        assert!(fields.eq(utc.split_whitespace()));
    }
}
#[cfg(target_os = "macos")]
fn memory_pressure_level() -> Option<u32> {
    use std::ffi::{c_char, c_int, c_void};
    unsafe extern "C" {
        fn sysctlbyname(
            name: *const c_char,
            oldp: *mut c_void,
            oldlenp: *mut usize,
            newp: *mut c_void,
            newlen: usize,
        ) -> c_int;
    }
    let mut level: c_int = 0;
    let mut size = std::mem::size_of::<c_int>();
    // SAFETY: the name is NUL-terminated and `level` is an int buffer of `size` bytes.
    let status = unsafe {
        sysctlbyname(
            c"kern.memorystatus_vm_pressure_level".as_ptr(),
            (&raw mut level).cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    (status == 0 && level > 0).then_some(level as u32)
}

#[cfg(not(target_os = "macos"))]
fn memory_pressure_level() -> Option<u32> {
    None
}

fn main() -> std::io::Result<()> {
    let mut writer = BufWriter::new(std::io::stdout().lock());
    let gpu_capabilities = crate::gpu::capabilities();
    write_event(
        &mut writer,
        &HelloEvent {
            version: PROTOCOL_VERSION,
            event_type: "hello",
            sidecar_version: env!("CARGO_PKG_VERSION"),
            sidecar_pid: std::process::id(),
            platform: std::env::consts::OS,
            arch: std::env::consts::ARCH,
            capabilities: Capabilities {
                cumulative_cpu_time: true,
                current_cpu_percent: true,
                resident_memory: true,
                virtual_memory: true,
                io_bytes: true,
                process_start_time: true,
                process_tree: true,
                process_identities: cfg!(target_os = "macos"),
                host_processes: true,
                gpu_nvidia: gpu_capabilities.nvidia,
                gpu_intel: gpu_capabilities.intel,
                host_totals: HOST_TOTALS_SUPPORTED,
            },
        },
    )?;

    let receiver = spawn_input_reader();
    let mut collector = Collector::new();
    let mut history = HistoryRecorder::default();
    let mut config: Option<CollectorConfig> = None;
    let mut next_sample_at: Option<Instant> = None;
    let mut streaming_enabled = false;
    let mut host = HostCollector::new();
    let mut gpus = Gpus::default();
    let mut next_host_sample_at: Option<Instant> = None;

    loop {
        if next_host_sample_at.is_some_and(|deadline| deadline <= Instant::now()) {
            let outcome = host.sample(host.streaming_options(), None, &mut gpus);
            write_host_sample(&mut writer, outcome)?;
            next_host_sample_at = host.interval().map(|interval| Instant::now() + interval);
            continue;
        }

        if next_sample_at.is_some_and(|deadline| deadline <= Instant::now()) {
            if let Some(current) = config.as_ref() {
                if let Some(interval) = current.sample_interval {
                    let event = collector.sample(current, None);
                    history.record(&event);
                    if streaming_enabled {
                        write_event(&mut writer, &event)?;
                    }
                    next_sample_at = Some(Instant::now() + interval);
                } else {
                    next_sample_at = None;
                }
            } else {
                next_sample_at = None;
            }
            continue;
        }

        let timeout = [next_sample_at, next_host_sample_at]
            .into_iter()
            .flatten()
            .min()
            .map(|deadline| deadline.saturating_duration_since(Instant::now()))
            .unwrap_or(Duration::from_secs(60));

        match receiver.recv_timeout(timeout) {
            Ok(Input::Invalid(message)) => {
                write_error(&mut writer, "invalid-command", message, true)?;
            }
            Ok(Input::Command(command)) => {
                if command.version() != PROTOCOL_VERSION {
                    write_error(
                        &mut writer,
                        "protocol-mismatch",
                        format!(
                            "unsupported protocol version {}; expected {PROTOCOL_VERSION}",
                            command.version()
                        ),
                        false,
                    )?;
                    continue;
                }

                match command {
                    Command::Configure {
                        root_pid,
                        sample_interval_ms,
                        external_processes,
                        ..
                    } => {
                        let sample_interval = clamp_sample_interval(sample_interval_ms);
                        config = Some(CollectorConfig {
                            root_pid,
                            sample_interval,
                            external_processes: identity_map(external_processes),
                            claimed_processes: config
                                .take()
                                .map(|previous| previous.claimed_processes)
                                .unwrap_or_default(),
                        });
                        if let Some(current) = config.as_ref() {
                            collector.prime_cpu_usage(current);
                        }
                        next_sample_at = sample_interval.map(|_| Instant::now());
                    }
                    Command::SetExternalProcesses { processes, .. } => {
                        if let Some(current) = config.as_mut() {
                            current.external_processes = identity_map(processes);
                        } else {
                            write_error(
                                &mut writer,
                                "not-configured",
                                "configure must be sent before external processes",
                                true,
                            )?;
                        }
                    }
                    Command::SetSampleInterval {
                        sample_interval_ms, ..
                    } => {
                        if let Some(current) = config.as_mut() {
                            current.sample_interval = clamp_sample_interval(sample_interval_ms);
                            next_sample_at = current
                                .sample_interval
                                .map(|interval| Instant::now() + interval);
                        } else {
                            write_error(
                                &mut writer,
                                "not-configured",
                                "configure must be sent before changing the sample interval",
                                true,
                            )?;
                        }
                    }
                    Command::SetStreaming { enabled, .. } => {
                        streaming_enabled = enabled;
                    }
                    Command::SampleNow { request_id, .. } => {
                        if let Some(current) = config.as_ref() {
                            let event = collector.sample(current, Some(request_id));
                            history.record(&event);
                            write_event(&mut writer, &event)?;
                            next_sample_at = sample_now_deadline(
                                next_sample_at,
                                current.sample_interval,
                                Instant::now(),
                            );
                        } else {
                            write_error(
                                &mut writer,
                                "not-configured",
                                "configure must be sent before sampling",
                                true,
                            )?;
                        }
                    }
                    #[cfg(target_os = "macos")]
                    Command::ProcessTable {
                        identities: true,
                        request_id,
                        ..
                    } => {
                        write_event(
                            &mut writer,
                            &ProcessTableEvent {
                                version: PROTOCOL_VERSION,
                                event_type: "processTable",
                                request_id: &request_id,
                                processes: mac_process_identities::read(),
                            },
                        )?;
                    }
                    Command::ProcessTable { request_id, .. } => {
                        let event = ProcessTableEvent {
                            version: PROTOCOL_VERSION,
                            event_type: "processTable",
                            request_id: &request_id,
                            processes: host.process_table(),
                        };
                        write_event(&mut writer, &event)?;
                    }
                    Command::SetClaimedProcesses { processes, .. } => {
                        if let Some(current) = config.as_mut() {
                            current.claimed_processes = claimed_identities(processes);
                        } else {
                            write_error(
                                &mut writer,
                                "not-configured",
                                "configure must be sent before claimed processes",
                                true,
                            )?;
                        }
                    }
                    Command::SetHostStreaming {
                        interval_ms,
                        options,
                        ..
                    } => {
                        host.set_streaming(interval_ms, options);
                        next_host_sample_at = host.interval().map(|_| Instant::now());
                    }
                    Command::HostSampleNow {
                        request_id,
                        options,
                        ..
                    } => {
                        let outcome = host.sample(options, Some(request_id), &mut gpus);
                        write_host_sample(&mut writer, outcome)?;
                    }
                    Command::HostTotals { request_id, .. } => {
                        let totals = host_totals();
                        write_event(
                            &mut writer,
                            &HostTotalsEvent {
                                version: PROTOCOL_VERSION,
                                event_type: "hostTotals",
                                request_id: &request_id,
                                memory_pressure: totals.memory_pressure,
                                memory_available_bytes: totals.memory_available_bytes,
                                swap_total_bytes: totals.swap_total_bytes,
                                swap_used_bytes: totals.swap_used_bytes,
                            },
                        )?;
                    }
                    Command::GpuTotals { request_id, .. } => {
                        let (event, disabled) = GpuTotalsEvent::reply(&request_id, gpus.totals());
                        write_event(&mut writer, &event)?;
                        if let Some(message) = disabled {
                            write_error(&mut writer, "gpu-unavailable", message, true)?;
                        }
                    }
                    Command::ReadHistory {
                        request_id,
                        window_ms,
                        ..
                    } => {
                        if config.is_some() {
                            let snapshots = history.read(window_ms, unix_time_ms());
                            write_history(&mut writer, &request_id, &snapshots)?;
                        } else {
                            write_error(
                                &mut writer,
                                "not-configured",
                                "configure must be sent before reading history",
                                true,
                            )?;
                        }
                    }
                    Command::MemoryPressure { request_id, .. } => {
                        write_event(
                            &mut writer,
                            &MemoryPressureEvent {
                                version: PROTOCOL_VERSION,
                                event_type: "memoryPressure",
                                request_id: &request_id,
                                level: memory_pressure_level(),
                            },
                        )?;
                    }
                    Command::Shutdown { .. } => return Ok(()),
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_memory_pressure_level_only_on_macos() {
        let command: Command = serde_json::from_str(
            r#"{"version":3,"type":"memoryPressure","requestId":"pressure-1"}"#,
        )
        .unwrap();
        assert!(
            matches!(command, Command::MemoryPressure { ref request_id, .. } if request_id == "pressure-1")
        );

        let level = memory_pressure_level();
        if cfg!(target_os = "macos") {
            assert!(
                matches!(level, Some(1 | 2 | 4)),
                "unexpected level {level:?}"
            );
        } else {
            assert_eq!(level, None);
        }
    }

    #[test]
    fn clamps_sample_interval() {
        assert_eq!(clamp_sample_interval(0), None);
        assert_eq!(clamp_sample_interval(1), Some(Duration::from_millis(250)));
        assert_eq!(
            clamp_sample_interval(100_000),
            Some(Duration::from_millis(60_000))
        );
    }

    #[test]
    fn sample_now_does_not_postpone_an_existing_periodic_deadline() {
        let now = Instant::now();
        let deadline = now + Duration::from_secs(1);

        assert_eq!(
            sample_now_deadline(
                Some(deadline),
                Some(Duration::from_secs(5)),
                now + Duration::from_millis(100)
            ),
            Some(deadline)
        );
    }
}
