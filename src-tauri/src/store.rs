//! Tiny persistent key/value JSON store (settings, aliases, groups, phrases, tasks).

use std::path::PathBuf;
use std::sync::Mutex;

use serde_json::{Map, Value};

pub struct Store {
    path: PathBuf,
    data: Mutex<Map<String, Value>>,
}

impl Store {
    pub fn open(path: PathBuf) -> Self {
        let data = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        Self { path, data: Mutex::new(data) }
    }

    pub fn get(&self, key: &str) -> Value {
        self.data.lock().unwrap().get(key).cloned().unwrap_or(Value::Null)
    }

    pub fn all(&self) -> Value {
        Value::Object(self.data.lock().unwrap().clone())
    }

    pub fn set(&self, key: &str, value: Value) -> anyhow::Result<()> {
        let snapshot = {
            let mut d = self.data.lock().unwrap();
            d.insert(key.to_string(), value);
            serde_json::to_string_pretty(&*d)?
        };
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, snapshot)?;
        std::fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn roundtrip() {
        let dir = std::env::temp_dir().join(format!("mirrorhub_store_test_{}", rand::random::<u32>()));
        let file = dir.join("store.json");
        {
            let st = Store::open(file.clone());
            st.set("aliases", json!({ "ser1": "测试机1" })).unwrap();
            assert_eq!(st.get("aliases")["ser1"], "测试机1");
        }
        let st2 = Store::open(file);
        assert_eq!(st2.get("aliases")["ser1"], "测试机1");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
