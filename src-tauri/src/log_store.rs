use crate::SerialData;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

const MAX_LOG_ROWS: usize = 20_000;

#[derive(Debug, Default, Clone)]
pub struct LogStore {
    rows: Arc<Mutex<VecDeque<SerialData>>>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct LogFilter {
    pub direction: Option<String>,
    pub text: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct LogSnapshot {
    pub rows: Vec<SerialData>,
    pub total: usize,
}

impl LogStore {
    pub fn push(&self, row: SerialData) {
        let mut rows = self.rows.lock().unwrap();
        rows.push_back(row);
        while rows.len() > MAX_LOG_ROWS {
            rows.pop_front();
        }
    }

    pub fn clear(&self) {
        self.rows.lock().unwrap().clear();
    }

    pub fn snapshot(&self, filter: LogFilter) -> LogSnapshot {
        let rows = self.rows.lock().unwrap();
        let direction = filter.direction.as_deref().map(str::to_ascii_lowercase);
        let text = filter.text.as_deref().map(str::to_ascii_lowercase);
        let limit = filter.limit.unwrap_or(rows.len()).min(rows.len());

        let mut matched = rows
            .iter()
            .filter(|row| {
                if let Some(direction) = direction.as_deref() {
                    if direction != "all" && row.direction != direction {
                        return false;
                    }
                }

                if let Some(text) = text.as_deref() {
                    return row.hex.to_ascii_lowercase().contains(text)
                        || row.ascii.to_ascii_lowercase().contains(text)
                        || row.timestamp.contains(text);
                }

                true
            })
            .cloned()
            .collect::<Vec<_>>();

        let total = matched.len();
        if matched.len() > limit {
            matched = matched.split_off(matched.len() - limit);
        }

        LogSnapshot {
            rows: matched,
            total,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(direction: &str, ascii: &str) -> SerialData {
        SerialData {
            direction: direction.to_string(),
            hex: "41".to_string(),
            ascii: ascii.to_string(),
            timestamp: "12:00:00.000".to_string(),
        }
    }

    #[test]
    fn filters_direction_and_text() {
        let store = LogStore::default();
        store.push(row("rx", "boot ok"));
        store.push(row("tx", "reset"));

        let snapshot = store.snapshot(LogFilter {
            direction: Some("rx".into()),
            text: Some("boot".into()),
            limit: None,
        });

        assert_eq!(snapshot.total, 1);
        assert_eq!(snapshot.rows[0].ascii, "boot ok");
    }

    #[test]
    fn returns_latest_rows_when_limited() {
        let store = LogStore::default();
        store.push(row("rx", "one"));
        store.push(row("rx", "two"));
        store.push(row("rx", "three"));

        let snapshot = store.snapshot(LogFilter {
            limit: Some(2),
            ..Default::default()
        });

        assert_eq!(snapshot.total, 3);
        assert_eq!(
            snapshot
                .rows
                .iter()
                .map(|row| row.ascii.as_str())
                .collect::<Vec<_>>(),
            vec!["two", "three"]
        );
    }
}
