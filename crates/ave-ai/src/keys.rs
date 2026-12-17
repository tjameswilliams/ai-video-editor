//! API keys. They are kept apart from the library, so that copying or sharing a
//! library never includes them.

use std::collections::HashMap;
use std::sync::Mutex;

/// Where keys are kept, by the id of the model they belong to.
pub trait Keys: Send + Sync {
    /// An empty text if there is none.
    fn get(&self, model: &str) -> Result<String, String>;
    /// An empty key removes it.
    fn set(&self, model: &str, key: &str) -> Result<(), String>;
}

/// The keychain of the computer.
pub struct Keychain;

#[cfg(target_os = "macos")]
mod keychain {
    use security_framework::base::Error;
    use security_framework::passwords;

    const SERVICE: &str = "AI Video Editor";
    const NOT_FOUND: i32 = -25300;

    fn explain(e: &Error) -> String {
        format!("The keychain could not be used: {e}")
    }

    impl super::Keys for super::Keychain {
        fn get(&self, model: &str) -> Result<String, String> {
            match passwords::get_generic_password(SERVICE, model) {
                Ok(key) => String::from_utf8(key).map_err(|e| e.to_string()),
                Err(e) if e.code() == NOT_FOUND => Ok(String::new()),
                Err(e) => Err(explain(&e)),
            }
        }

        fn set(&self, model: &str, key: &str) -> Result<(), String> {
            let done = if key.is_empty() {
                passwords::delete_generic_password(SERVICE, model)
            } else {
                passwords::set_generic_password(SERVICE, model, key.as_bytes())
            };
            match done {
                Err(e) if e.code() != NOT_FOUND => Err(explain(&e)),
                _ => Ok(()),
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
impl Keys for Keychain {
    fn get(&self, _: &str) -> Result<String, String> {
        Ok(String::new())
    }

    fn set(&self, _: &str, key: &str) -> Result<(), String> {
        match key {
            "" => Ok(()),
            _ => Err("Saving API keys is not possible on this system yet".into()),
        }
    }
}

/// Forgets every key when the app stops. For tests.
#[derive(Default)]
pub struct MemoryKeys(Mutex<HashMap<String, String>>);

impl Keys for MemoryKeys {
    fn get(&self, model: &str) -> Result<String, String> {
        let keys = self.0.lock().unwrap();
        Ok(keys.get(model).cloned().unwrap_or_default())
    }

    fn set(&self, model: &str, key: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(model.into(), key.into());
        Ok(())
    }
}
