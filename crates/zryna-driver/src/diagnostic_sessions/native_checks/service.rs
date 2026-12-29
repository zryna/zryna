use std::{
    collections::BTreeMap,
    path::Path,
    sync::{
        Arc, Condvar, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use crate::WorkspaceSourceRoot;

use super::{
    CHECK_DEADLINE, CheckError, CheckInput, CheckOutput, CheckRequest, MAX_CLIENTS, Versions,
    analysis,
};

/// One trusted workspace and a worker shared by entirely separate client connections.
pub struct CheckService {
    shared: Arc<Shared>,
    worker: Option<JoinHandle<()>>,
}

struct Shared {
    state: Mutex<State>,
    wake: Condvar,
    deadline: Duration,
}

#[derive(Default)]
struct State {
    clients: BTreeMap<u64, ClientState>,
    next_id: u64,
    shutdown: bool,
    cache: analysis::Cache,
}

#[derive(Default)]
struct ClientState {
    revision: u64,
    versions: Versions,
    submitted: Option<Instant>,
    active: Option<Arc<AtomicBool>>,
    queued: Option<Job>,
    completed: Option<Completion>,
}

type Completion = (u64, Result<CheckOutput, CheckError>);

struct Job {
    input: CheckInput,
    queued: Instant,
    cancelled: Arc<AtomicBool>,
}

impl CheckService {
    /// Starts one compiler worker with a retained local workspace authority.
    ///
    /// # Errors
    /// Rejects invalid workspace roots or failure to create the single worker.
    pub fn start(root: &Path) -> Result<Self, CheckError> {
        Self::start_with_deadline(root, CHECK_DEADLINE)
    }

    pub(super) fn start_with_deadline(root: &Path, deadline: Duration) -> Result<Self, CheckError> {
        let root = WorkspaceSourceRoot::capture(root).map_err(|_| CheckError::Unavailable)?;
        let shared = Arc::new(Shared {
            state: Mutex::new(State::default()),
            wake: Condvar::new(),
            deadline,
        });
        let worker_shared = Arc::clone(&shared);
        let worker = thread::Builder::new()
            .name("zryna-native-check".to_owned())
            .spawn(move || work(&root, &worker_shared))
            .map_err(|_| CheckError::Unavailable)?;
        Ok(Self { shared, worker: Some(worker) })
    }

    /// Allocates an independent connection with its own revisions and versions.
    ///
    /// # Errors
    /// Rejects resource exhaustion or a stopped service.
    pub fn connect(&self) -> Result<CheckClient, CheckError> {
        let mut state = lock(&self.shared);
        if state.shutdown || self.worker.as_ref().is_none_or(JoinHandle::is_finished) {
            return Err(CheckError::Unavailable);
        }
        if state.clients.len() == MAX_CLIENTS {
            return Err(CheckError::Busy);
        }
        state.next_id = state.next_id.checked_add(1).ok_or(CheckError::Busy)?;
        let id = state.next_id;
        state.clients.insert(id, ClientState::default());
        Ok(CheckClient { shared: Arc::clone(&self.shared), id })
    }
}

impl Drop for CheckService {
    fn drop(&mut self) {
        {
            let mut state = lock(&self.shared);
            state.shutdown = true;
            for (_, mut client) in std::mem::take(&mut state.clients) {
                client.cancel();
            }
            state.cache.clear();
            self.shared.wake.notify_all();
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

/// A private connection. Dropping it cancels work and releases its retained revisions.
pub struct CheckClient {
    shared: Arc<Shared>,
    id: u64,
}

impl CheckClient {
    /// Queues a complete revision, superseding any work or result for the prior revision.
    ///
    /// # Errors
    /// Rejects invalid, stale and unavailable submissions.
    pub fn submit(&mut self, request: CheckRequest) -> Result<(), CheckError> {
        let input = CheckInput::validate(request)?;
        let mut state = lock(&self.shared);
        let client = state.clients.get_mut(&self.id).ok_or(CheckError::Unavailable)?;
        if input.revision <= client.revision
            || input.versions.iter().any(|(path, (version, hash))| {
                client.versions.get(path).is_some_and(|(prior, prior_hash)| {
                    version < prior || (version == prior && hash != prior_hash)
                })
            })
        {
            return Err(CheckError::Stale);
        }
        client.cancel();
        client.revision = input.revision;
        client.versions.clone_from(&input.versions);
        let queued = Instant::now();
        client.submitted = Some(queued);
        client.queued = Some(Job { input, queued, cancelled: Arc::new(AtomicBool::new(false)) });
        self.shared.wake.notify_all();
        Ok(())
    }

    /// Cancels only the currently admitted check on this connection.
    pub fn cancel(&mut self) {
        if let Some(client) = lock(&self.shared).clients.get_mut(&self.id) {
            client.cancel();
        }
        self.shared.wake.notify_all();
    }

    /// Takes the terminal result for the latest revision if one is available.
    pub fn poll(&mut self) -> Option<(u64, Result<CheckOutput, CheckError>)> {
        let mut state = lock(&self.shared);
        let client = state.clients.get_mut(&self.id)?;
        if let Some(completed) = client.completed.take() {
            return Some(completed);
        }
        if client.submitted.is_some_and(|start| start.elapsed() >= self.shared.deadline) {
            client.cancel();
            return Some((client.revision, Err(CheckError::Timeout)));
        }
        None
    }

    /// Waits for this connection's latest check and takes its result.
    ///
    /// # Errors
    /// Returns an unavailable, timed-out or failed result.
    pub fn wait(&mut self) -> Result<CheckOutput, CheckError> {
        let state = lock(&self.shared);
        let remaining = state
            .clients
            .get(&self.id)
            .and_then(|client| client.submitted)
            .map_or(Duration::ZERO, |started| {
                self.shared.deadline.saturating_sub(started.elapsed())
            });
        let (mut state, _) = self
            .shared
            .wake
            .wait_timeout_while(state, remaining, |state| {
                state.clients.get(&self.id).is_some_and(|client| {
                    client.completed.is_none()
                        && (client.queued.is_some() || client.active.is_some())
                })
            })
            .map_err(|_| CheckError::Unavailable)?;
        let client = state.clients.get_mut(&self.id).ok_or(CheckError::Unavailable)?;
        if let Some((_, result)) = client.completed.take() {
            return result;
        }
        if client.active.is_some() || client.queued.is_some() {
            client.cancel();
            return Err(CheckError::Timeout);
        }
        Err(CheckError::Unavailable)
    }
}

impl Drop for CheckClient {
    fn drop(&mut self) {
        let mut state = lock(&self.shared);
        if let Some(mut client) = state.clients.remove(&self.id) {
            client.cancel();
        }
        state.cache.remove_owner(self.id);
        self.shared.wake.notify_all();
    }
}

impl ClientState {
    fn cancel(&mut self) {
        if let Some(active) = self.active.take() {
            active.store(true, Ordering::Release);
        }
        self.queued = None;
        self.completed = None;
        self.submitted = None;
    }
}

fn lock(shared: &Shared) -> MutexGuard<'_, State> {
    shared.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn take_job(shared: &Shared) -> Option<(u64, Job)> {
    let mut state = shared
        .wake
        .wait_while(lock(shared), |state| {
            !state.shutdown && state.clients.values().all(|client| client.queued.is_none())
        })
        .ok()?;
    let (&id, client) = state
        .clients
        .iter_mut()
        .filter(|(_, client)| client.queued.is_some())
        .min_by_key(|(_, client)| client.queued.as_ref().map(|job| job.queued))?;
    let job = client.queued.take()?;
    client.active = Some(Arc::clone(&job.cancelled));
    Some((id, job))
}

fn work(root: &WorkspaceSourceRoot, shared: &Shared) {
    while let Some((id, job)) = take_job(shared) {
        let guard = || {
            if job.cancelled.load(Ordering::Acquire) {
                Err(CheckError::Stale)
            } else if job.queued.elapsed() >= shared.deadline {
                Err(CheckError::Timeout)
            } else {
                Ok(())
            }
        };
        let result =
            analysis::check(root, &job.input, &guard, |key| lock(shared).cache.lookup(key));
        let mut state = lock(shared);
        let Some(client) = state.clients.get_mut(&id) else {
            continue;
        };
        if client.revision != job.input.revision || client.active.is_none() {
            continue;
        }
        let final_result = guard().and(result);
        client.active = None;
        client.submitted = None;
        client.completed = Some((
            job.input.revision,
            final_result.as_ref().map(|result| Arc::clone(&result.output)).map_err(|error| *error),
        ));
        if let Ok(result) = final_result
            && let Some(key) = result.cache_key
        {
            state.cache.insert(id, key, result.output);
        }
        shared.wake.notify_all();
    }
}

#[cfg(test)]
mod tests;
