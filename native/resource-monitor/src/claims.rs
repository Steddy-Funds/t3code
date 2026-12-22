//! Processes other owners claimed, tracked beside T3's own tree.

use std::collections::HashMap;

use crate::{ExternalProcess, matches_external_identity};

/// Claims past this many are dropped, so a runaway claimer cannot grow every sample's walk.
pub(crate) const MAX_CLAIMED_PROCESSES: usize = 256;

/// Process identities keyed by pid; a later duplicate pid wins.
pub(crate) fn identity_map(processes: Vec<ExternalProcess>) -> HashMap<u32, Option<u64>> {
    processes
        .into_iter()
        .map(|process| (process.pid, process.start_time_ms))
        .collect()
}

/// The claimed set from a `setClaimedProcesses` command: the first 256, in the order sent.
pub(crate) fn claimed_identities(mut processes: Vec<ExternalProcess>) -> HashMap<u32, Option<u64>> {
    processes.truncate(MAX_CLAIMED_PROCESSES);
    identity_map(processes)
}

pub(crate) fn live_external_processes(
    start_time_ms_by_pid: &HashMap<u32, u64>,
    expected: &HashMap<u32, Option<u64>>,
) -> Vec<ExternalProcess> {
    expected
        .iter()
        .filter_map(|(pid, expected_start_time_ms)| {
            let actual_start_time_ms = *start_time_ms_by_pid.get(pid)?;
            matches_external_identity(actual_start_time_ms, *expected_start_time_ms).then_some(
                ExternalProcess {
                    pid: *pid,
                    start_time_ms: Some(actual_start_time_ms),
                },
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::*;

    fn external(pid: u32, start_time_ms: Option<u64>) -> ExternalProcess {
        ExternalProcess { pid, start_time_ms }
    }

    #[test]
    fn claims_keep_the_first_256_in_send_order() {
        let processes: Vec<_> = (1..=300)
            .map(|pid| external(pid, Some(u64::from(pid))))
            .collect();
        let claimed = claimed_identities(processes.clone());
        assert_eq!(claimed.len(), MAX_CLAIMED_PROCESSES);
        assert!(claimed.contains_key(&256));
        assert!(!claimed.contains_key(&257));
        assert_eq!(identity_map(processes).len(), 300);

        let reversed: Vec<_> = (1..=300).rev().map(|pid| external(pid, None)).collect();
        let claimed = claimed_identities(reversed);
        assert!(claimed.contains_key(&300));
        assert!(claimed.contains_key(&45));
        assert!(!claimed.contains_key(&44));
    }

    #[test]
    fn a_repeated_claim_keeps_its_later_start_time() {
        let claimed = claimed_identities(vec![
            external(7, Some(1_000)),
            external(8, None),
            external(7, Some(2_000)),
        ]);
        assert_eq!(claimed.len(), 2);
        assert_eq!(claimed[&7], Some(2_000));
        assert_eq!(claimed[&8], None);
    }

    #[cfg(unix)]
    #[test]
    fn reports_the_whole_claimed_subtree_sorted() {
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn child");
        let own = std::process::id();
        let mut collector = Collector::new();
        let mut config = CollectorConfig {
            root_pid: u32::MAX,
            sample_interval: None,
            external_processes: HashMap::new(),
            claimed_processes: HashMap::new(),
        };

        let unclaimed = collector.sample(&config, None);
        assert!(unclaimed.claimed_pids.is_none());
        assert!(unclaimed.claimed_processes.is_none());

        config.claimed_processes.insert(own, None);
        let claimed = collector.sample(&config, None);
        let _ = child.kill();
        let _ = child.wait();

        let claimed_pids = claimed.claimed_pids.expect("claimed pids");
        assert!(claimed_pids.contains(&own));
        assert!(
            claimed_pids.contains(&child.id()),
            "descendants are claimed"
        );
        assert!(claimed_pids.windows(2).all(|pair| pair[0] < pair[1]));
        let roots = claimed.claimed_processes.expect("claimed roots");
        assert_eq!(roots.len(), 1);
        assert_eq!(roots[0].pid, own);
        assert!(roots[0].start_time_ms.is_some_and(|start| start > 0));
        assert!(
            claimed.processes.iter().any(|process| process.pid == own),
            "claimed roots are sampled so the server can attribute them"
        );
    }

    #[test]
    fn keeps_claimed_fields_while_claims_are_set_even_when_none_are_alive() {
        let mut collector = Collector::new();
        let config = CollectorConfig {
            root_pid: u32::MAX,
            sample_interval: None,
            external_processes: HashMap::new(),
            claimed_processes: HashMap::from([
                (u32::MAX - 1, None),
                // Our own pid with a start time it never had: a reused pid, not a claim.
                (std::process::id(), Some(1_000)),
            ]),
        };
        let snapshot = collector.sample(&config, None);

        assert_eq!(snapshot.claimed_pids, Some(Vec::new()));
        assert!(
            snapshot
                .claimed_processes
                .is_some_and(|roots| roots.is_empty())
        );
        assert!(snapshot.processes.is_empty());
    }

    #[test]
    fn keeps_claimed_subtrees_out_of_history() {
        let mut history = HistoryRecorder::default();
        let process = |pid: u32| ProcessSample {
            pid,
            ppid: 1,
            start_time_ms: 0,
            run_time_ms: 0,
            name: "process".to_owned(),
            command: String::new(),
            ownership_command: Some("process --private".to_owned()),
            electron_role: None,
            status: "Run".to_owned(),
            cpu_percent: 0.0,
            cpu_time_ms: 0,
            resident_bytes: 0,
            virtual_bytes: 0,
            io_read_bytes: 0,
            io_write_bytes: 0,
            io_semantics: IoSemantics::Storage,
        };
        history.record(&SnapshotEvent {
            version: PROTOCOL_VERSION,
            event_type: "snapshot",
            sequence: 1,
            sampled_at_unix_ms: 1_000,
            collection_duration_micros: 1,
            scanned_process_count: 5,
            retained_process_count: 5,
            inaccessible_process_count: 0,
            request_id: None,
            external_processes: Vec::new(),
            processes: [3, 5, 8, 13, 21].map(process).to_vec(),
            claimed_processes: Some(vec![ExternalProcess {
                pid: 5,
                start_time_ms: Some(0),
            }]),
            claimed_pids: Some(vec![5, 13, 99]),
        });

        let retained = history.read(10_000, 1_000);
        assert_eq!(retained.len(), 1);
        assert!(
            retained[0]
                .processes
                .iter()
                .all(|process| process.ownership_command.is_none())
        );
        assert!(retained[0].claimed_processes.is_none());
        assert!(retained[0].claimed_pids.is_none());
        assert_eq!(
            retained[0]
                .processes
                .iter()
                .map(|process| process.pid)
                .collect::<Vec<_>>(),
            vec![3, 8, 21]
        );
        assert_eq!(history.retained_entry_count, 3);
    }
}
